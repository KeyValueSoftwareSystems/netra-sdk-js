/**
 * Fixture: the app registered its own tracer provider and exporter before
 * `Netra.init()`. The first argument is the `traceContent` setting.
 */
import { trace } from "@opentelemetry/api";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";

import { Netra } from "../index";

const withExporter = process.argv[3] !== "no-exporter";
if (withExporter) {
  trace.setGlobalTracerProvider(
    new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(new InMemorySpanExporter())] }),
  );
}
const config = { traceContent: process.argv[2] === "true", registerShutdownHooks: false };
await Netra.init(config);
await Netra.shutdown();
await Netra.init(config);
process.exit(0);
