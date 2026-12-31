/** Fixture: a script that ends without `Netra.shutdown()` while its endpoint is down. */
import { Netra } from "../index";

await Netra.init({ disableBatch: true });
for (let i = 0; i < 100; i++) Netra.startSpan("work").end();
