/**
 * Fixture: a CommonJS dependency loads `netra-sdk` first, then the app imports
 * the ES module copy and initializes only that one. The argument is the folder
 * of the built SDK. Prints one JSON line with what was recorded and sent.
 */
import http from "node:http";
import { createRequire } from "node:module";
import { AddressInfo, connect } from "node:net";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const built = process.argv[2];
require(`${built}/index.cjs`);
const { Netra, NetraInstruments } = (await import(
  pathToFileURL(`${built}/index.js`).href
)) as typeof import("../index");
await Netra.init({ registerShutdownHooks: false, instruments: new Set([NetraInstruments.HTTP]) });
require("http");

const listen = (listener: http.RequestListener) =>
  new Promise<number>((resolve) => {
    const server = http.createServer(listener).listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });

const sent: unknown[] = [];
const receiver = await listen((req, res) => {
  sent.push(req.headers.baggage ?? null);
  res.end();
});
const recorded: unknown[] = [];
const app = await listen((_req, res) => {
  const span = Netra.startSpan("work");
  const { attributes } = span.getCurrentSpan() as unknown as { attributes: Record<string, unknown> };
  recorded.push(attributes["netra.user_id"] ?? null);
  span.end();
  Netra.setTenantId("acme");
  http.get({ host: "localhost", port: receiver, agent: false }, (out) => out.resume().on("end", () => res.end()));
});

for (let i = 0; i < 2; i++) {
  await new Promise<void>((resolve, reject) => {
    // A plain socket, so the request is not traced by this process.
    const socket = connect(app, "127.0.0.1", () =>
      socket.write("GET / HTTP/1.1\r\nHost: app\r\nConnection: close\r\nbaggage: user_id=bob\r\n\r\n"),
    );
    socket.on("error", reject).on("close", () => resolve()).resume();
  });
}
console.log(`RESULT ${JSON.stringify({ recorded, sent })}`);
process.exit(0);
