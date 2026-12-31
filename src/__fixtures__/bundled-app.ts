/** Fixture: an app that is bundled with the SDK into one file and traces one span. */
import { Netra } from "../index";
import { startCollector } from "./collector";

const collector = await startCollector();
process.env.NETRA_OTLP_ENDPOINT = collector.url;
await Netra.init({ registerShutdownHooks: false });
Netra.startSpan("bundled-span").end();
await Netra.shutdown();
console.log(`RESULT ${JSON.stringify({ spans: collector.spans("bundled-span") })}`);
process.exit(0);
