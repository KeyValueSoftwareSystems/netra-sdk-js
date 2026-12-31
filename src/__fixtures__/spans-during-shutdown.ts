/** Fixture: requests that finish while the server shuts down, with a slow but healthy endpoint. BATCH: "1" for the batching exporter. */
import { AddressInfo, connect, createServer } from "node:net";
import { Netra } from "../index";
import { startCollector } from "./collector";

const collector = await startCollector();
// Delays what the SDK sends, so an aborted upload never reaches the endpoint.
const slowNetwork = createServer((client) => {
  const upstream = connect(Number(new URL(collector.url).port), "127.0.0.1");
  client.on("error", () => {}).on("close", () => upstream.destroy());
  upstream.on("error", () => {}).on("data", (data) => client.write(data));
  client.on("data", (data) => setTimeout(() => !client.destroyed && upstream.write(data), 80));
});
await new Promise<void>((resolve) => slowNetwork.listen(0, "127.0.0.1", resolve));
process.env.NETRA_OTLP_ENDPOINT = `http://127.0.0.1:${(slowNetwork.address() as AddressInfo).port}/telemetry`;

await Netra.init({ registerShutdownHooks: false, disableBatch: process.env.BATCH !== "1" });
let ended = 0;
const requests = setInterval(() => {
  Netra.startSpan("request").end();
  ended++;
}, 10);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
await wait(200);
await Netra.shutdown();
clearInterval(requests);
// The process lives on, so what ended last is exported by the next batch, at most 5 s later.
for (let i = 0; i < 80 && collector.spans("request") < ended; i++) await wait(100);
console.log(`RESULT ${JSON.stringify({ ended, received: collector.spans("request") })}`);
process.exit(0);
