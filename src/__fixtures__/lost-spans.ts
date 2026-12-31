/** Fixture: many spans for an endpoint that is down, then a shutdown. SPANS: how many, BATCH: "1" for the batching exporter. */
import { Netra } from "../index";

await Netra.init({ registerShutdownHooks: false, disableBatch: process.env.BATCH !== "1" });
for (let i = 0; i < Number(process.env.SPANS); i++) Netra.startSpan("work").end();
await Netra.shutdown();
process.exit(0);
