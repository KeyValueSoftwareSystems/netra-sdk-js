/** Fixture: what importing the built SDK does, and spans started before `Netra.init()` is done. The argument is the folder of the built SDK. */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { propagation } from "@opentelemetry/api";

import { startCollector } from "./collector";

const collector = await startCollector();
process.env.NETRA_OTLP_ENDPOINT = collector.url;

const { Netra } = (await import(pathToFileURL(`${process.argv[2]}/index.js`).href)) as typeof import("../index");
const loaded = Object.keys(createRequire(import.meta.url).cache);
const afterImport = {
  propagatorFields: propagation.fields(),
  traceloop: loaded.filter((file) => /@traceloop\/node-server-sdk|@opentelemetry\/sdk-node/.test(file)).length,
};

const ready = Netra.init({ registerShutdownHooks: false });
Netra.startSpan("early-span").end();
await ready;
await Netra.shutdown();
console.log(`RESULT ${JSON.stringify({ afterImport, spans: collector.spans("early-span") })}`);
process.exit(0);
