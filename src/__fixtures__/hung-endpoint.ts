/** Fixture: exports to an endpoint that never answers. The process has to end by itself after `Netra.shutdown()`. */
import { Netra } from "../index";

await Netra.init({ registerShutdownHooks: false, disableBatch: process.env.BATCH !== "1" });
// More than are sent at once, so some are still waiting.
for (let i = 0; i < 40; i++) Netra.startSpan("work").end();
const start = Date.now();
process.on("exit", () => console.log(`RESULT ${Date.now() - start}`));
await Netra.shutdown();
