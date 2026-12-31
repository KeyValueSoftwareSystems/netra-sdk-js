/**
 * Fixture: records every request made while the SDK starts, traces calls and
 * shuts down. Nothing leaves the machine: only a server in this process, used as
 * the Netra endpoint when ENDPOINT_PREFIX is set, is really contacted.
 *
 * Prints one JSON line starting with RESULT.
 */
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import net, { AddressInfo } from "node:net";

const requests: Array<{ url: string; authorization?: string | null }> = [];
const rejections: string[] = [];
process.on("unhandledRejection", (reason) => rejections.push(String(reason)));

const received: string[] = [];
const netra = http.createServer((req, res) => {
  received.push(`${req.method} ${req.url}`);
  req.resume().on("end", () => res.end("{}"));
});
await new Promise<void>((resolve) => netra.listen(0, "127.0.0.1", resolve));
const netraHost = `127.0.0.1:${(netra.address() as AddressInfo).port}`;

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  requests.push({ url: request.url, authorization: request.headers.get("authorization") });
  return new URL(request.url).host === netraHost ? realFetch(input, init) : new Response("{}", { status: 401 });
};
for (const [module, protocol] of [[http, "http:"], [https, "https:"]] as const) {
  for (const method of ["request", "get"] as const) {
    const real = module[method] as (...args: any[]) => http.ClientRequest;
    (module as any)[method] = (...args: any[]) => {
      const options = typeof args[0] === "string" || args[0] instanceof URL ? new URL(args[0]) : args[0];
      const host = options.host?.includes(":") ? options.host : `${options.hostname ?? options.host}:${options.port}`;
      requests.push({
        url: `${options.protocol ?? protocol}//${host}${options.path ?? options.pathname ?? ""}`,
        authorization: options.headers?.authorization ?? options.headers?.Authorization,
      });
      if (host !== netraHost) throw new Error(`blocked request to ${host}`);
      return real.apply(module, args);
    };
  }
}
// Catches whatever bypasses the wrappers above.
const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: any[]) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (`${options.host}:${options.port}` !== netraHost) {
    requests.push({ url: `socket ${options.host}:${options.port}` });
    throw new Error("blocked connection");
  }
  return (realConnect as any).apply(this, args);
} as typeof realConnect;
syncBuiltinESMExports();

if (process.env.ENDPOINT_PREFIX) {
  process.env.NETRA_OTLP_ENDPOINT = `${process.env.ENDPOINT_PREFIX}${netraHost}/telemetry`;
}

const { Netra, NetraInstruments } = await import("../index");
await Netra.init({
  appName: "init-requests",
  disableBatch: true,
  instruments: process.env.ALL_INSTRUMENTS ? new Set([NetraInstruments.ALL]) : undefined,
});

// Traceloop's OpenAI instrumentation uploads generated images to its own API when it is active.
const { default: OpenAI } = await import("openai");
const appRequests: string[] = [];
const openai = new OpenAI({
  apiKey: "openai-key",
  baseURL: "http://openai.test/v1",
  fetch: async (url: unknown) => {
    appRequests.push(String(url));
    return new Response(JSON.stringify({ created: 1, data: [{ b64_json: "aGVsbG8=" }] }), {
      headers: { "Content-Type": "application/json" },
    });
  },
});
await openai.images.generate({ model: "dall-e-3", prompt: "a cat", response_format: "b64_json" });

const span = Netra.startSpan("work");
span.end();
await new Promise((resolve) => setTimeout(resolve, 500));
await Netra.shutdown();

console.log(`RESULT ${JSON.stringify({ netraHost, requests, rejections, received, appRequests })}`);
netra.closeAllConnections();
netra.close();
