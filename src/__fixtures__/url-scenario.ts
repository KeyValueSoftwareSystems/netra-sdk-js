/** Requests with and without secrets in the URL, incoming and outgoing (spec section 7). */
import http from "node:http";

import { exported, startReceiver, type App } from "./netra-app";

function request(options: http.RequestOptions | string): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = (res: http.IncomingMessage) => {
      res.resume();
      res.on("end", () => resolve());
    };
    (typeof options === "string" ? http.request(options, done) : http.request(options, done)).on("error", reject).end();
  });
}

const URL_KEYS = ["http.url", "http.target", "url.full", "url.query"];

/** The URL attributes of the client and server spans of one call, with the port replaced. */
export async function recordedUrls(call: (app: App) => Promise<unknown>) {
  const receiver = await startReceiver();
  exported.reset();
  try {
    await call(receiver);
  } finally {
    await receiver.close();
  }
  const pick = (kind: number) => {
    const spans = exported.all().filter((s) => s.kind === kind);
    if (spans.length !== 1) throw new Error(`expected one span of kind ${kind}, got ${spans.length}`);
    const entries = Object.entries(spans[0].attributes).filter(([key]) => URL_KEYS.includes(key));
    return Object.fromEntries(entries.map(([key, value]) => [key, String(value).split(`:${receiver.port}`).join(":PORT")]));
  };
  return { server: pick(1), client: pick(2), keys: exported.all().map((s) => Object.keys(s.attributes).sort()) };
}

export const viaHttp = (path: string, auth = "") => recordedUrls((app) => request(`http://${auth}127.0.0.1:${app.port}${path}`));

/** Absolute-form request line, as sent to a proxy. */
export const viaProxyForm = (target: string) =>
  recordedUrls((app) => request({ host: "127.0.0.1", port: app.port, path: target }));

export const viaFetch = (path: string) => recordedUrls(async (app) => (await fetch(app.url + path)).text());
