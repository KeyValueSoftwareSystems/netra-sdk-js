/**
 * Fixture: another OpenTelemetry SDK registered its propagator before Netra is
 * loaded. Prints one JSON line with what each service recorded and received.
 */
import http from "node:http";
import { createRequire } from "node:module";
import { AddressInfo, connect } from "node:net";
import { context, createContextKey, propagation, TextMapPropagator } from "@opentelemetry/api";
import { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator } from "@opentelemetry/core";

const APP_TRACE = createContextKey("app-trace");
const appFormat: TextMapPropagator = {
  inject: (ctx, carrier, setter) => setter.set(carrier, "x-app-trace", String(ctx.getValue(APP_TRACE) ?? "new")),
  extract: (ctx, carrier, getter) => ctx.setValue(APP_TRACE, getter.get(carrier, "x-app-trace")),
  fields: () => ["x-app-trace"],
};
propagation.setGlobalPropagator(
  new CompositePropagator({ propagators: [appFormat, new W3CTraceContextPropagator(), new W3CBaggagePropagator()] }),
);

const listen = (listener: http.RequestListener) =>
  new Promise<{ port: number; server: http.Server }>((resolve) => {
    const server = http.createServer(listener).listen(0, "127.0.0.1", () =>
      resolve({ server, port: (server.address() as AddressInfo).port }),
    );
  });
const call = (host: string, port: number, headers = {}) =>
  new Promise<void>((resolve, reject) => {
    http.get({ host, port, headers, agent: false }, (res) => res.resume().on("end", () => resolve())).on("error", reject);
  });

process.env.NETRA_PROPAGATE_BAGGAGE_HOSTS = "localhost";
const { Netra, NetraInstruments } = await import("../index");
await Netra.init({
  registerShutdownHooks: false,
  instruments: new Set([NetraInstruments.HTTP]),
});
createRequire(import.meta.url)("http");

const received: http.IncomingHttpHeaders[] = [];
const receiver = await listen((req, res) => {
  received.push(req.headers);
  res.end();
});

const recorded: Record<string, unknown>[] = [];
const mark = (name: string) => {
  const span = Netra.startSpan(name);
  const attributes = (span.getCurrentSpan() as unknown as { attributes: Record<string, unknown> }).attributes;
  recorded.push({ name, ...Object.fromEntries(Object.entries(attributes).filter(([k]) => /netra\.(user_id|tenant_id|custom|local)/.test(k))) });
  span.end();
};
const app = await listen(async (_req, res) => {
  mark("start");
  await (async () => {
    await new Promise((resolve) => setTimeout(resolve, 2));
    Netra.setUserId("alice");
  })();
  mark("after-helper");
  recorded.push({ appTrace: context.active().getValue(APP_TRACE) });
  await call("localhost", receiver.port);
  await call("127.0.0.1", receiver.port);
  res.end();
});

await new Promise<void>((resolve, reject) => {
  // A plain socket, so the request is not traced by this process.
  const body = "GET / HTTP/1.1\r\nHost: app\r\nConnection: close\r\nx-app-trace: from-caller\r\n" +
    "baggage: user_id=forged,tenant_id=forged,custom_keys=plan,custom.plan=forged,netra.local_blocked_spans=*,region=eu\r\n\r\n";
  const socket = connect(app.port, "127.0.0.1", () => socket.write(body));
  socket.on("error", reject).on("close", () => resolve()).resume();
});

console.log(
  "RESULT " +
    JSON.stringify({
      recorded,
      received: received.map((h) => ({ baggage: h.baggage, "x-app-trace": h["x-app-trace"], traceparent: typeof h.traceparent })),
    }),
);
receiver.server.close();
app.server.close();
process.exit(0);
