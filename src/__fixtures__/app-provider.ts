/**
 * Fixture: starts and stops Netra four times, traces one app span and one LLM
 * call, and prints how often each exporter got them.
 *
 * PROVIDER: "app" (the app registered its own before), "closed" (the app's can't
 * take span processors), "otel1" (the app's is of OpenTelemetry 1) or "netra" (none). BATCH: "1" for the batching exporter.
 */
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { context, trace, TracerProvider } from "@opentelemetry/api";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BasicTracerProvider, InMemorySpanExporter, ReadableSpan, SimpleSpanProcessor, SpanProcessor } from "@opentelemetry/sdk-trace-base";
import OpenAI from "openai";

import { startCollector } from "./collector";

const collector = await startCollector();
process.env.NETRA_OTLP_ENDPOINT = collector.url;

const memory = new InMemorySpanExporter();
const appProvider = new BasicTracerProvider({
  resource: resourceFromAttributes({ "service.name": "the-app" }),
  spanProcessors: [new SimpleSpanProcessor(memory)],
});
if (process.env.PROVIDER !== "netra") {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  const closed: TracerProvider = { getTracer: (name, version) => appProvider.getTracer(name, version) };
  const providers: Record<string, TracerProvider> = { app: appProvider, closed, otel1: otel1Provider() };
  trace.setGlobalTracerProvider(providers[process.env.PROVIDER ?? "app"]);
}

/** The fields of a version 1 span and provider that differ from version 2. */
function otel1Provider() {
  const processors: SpanProcessor[] = [new SimpleSpanProcessor(memory)];
  const asOtel1Span = (span: ReadableSpan): ReadableSpan =>
    Object.create(span, {
      instrumentationScope: { value: undefined },
      instrumentationLibrary: { value: span.instrumentationScope },
      parentSpanContext: { value: undefined },
      parentSpanId: { value: span.parentSpanContext?.spanId },
    });
  const provider = new BasicTracerProvider({
    spanProcessors: [
      {
        onStart: (span, parentContext) => processors.forEach((p) => p.onStart(span, parentContext)),
        onEnd: (span) => processors.forEach((p) => p.onEnd(asOtel1Span(span))),
        shutdown: async () => {},
        forceFlush: async () => void (await Promise.all(processors.map((p) => p.forceFlush()))),
      },
    ],
  });
  return {
    getTracer: provider.getTracer.bind(provider),
    forceFlush: provider.forceFlush.bind(provider),
    activeSpanProcessor: { _spanProcessors: processors },
    addSpanProcessor: (processor: SpanProcessor) => void processors.push(processor),
  };
}

const { Netra } = await import("../index");
const init = () =>
  Netra.init({
    appName: "netra-name",
    disableBatch: process.env.BATCH !== "1",
    enableScrubbing: true,
    registerShutdownHooks: false,
  });
for (let i = 0; i < 3; i++) {
  await init();
  await Netra.shutdown();
}
await init();

const openai = new OpenAI({
  apiKey: "k",
  baseURL: "http://openai.test/v1",
  fetch: async () =>
    new Response(
      JSON.stringify({
        id: "1",
        object: "chat.completion",
        model: "gpt-test",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hello" } }],
        usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
      }),
      { headers: { "Content-Type": "application/json" } },
    ),
});
trace.getTracer("app").startSpan("app-span", { attributes: { password: "hunter2-start" } }).setAttribute("db_password", "hunter2-later").end();
await openai.chat.completions.create({ model: "gpt-test", messages: [{ role: "user", content: "llm-prompt" }] });
await Netra.shutdown();

const inApp = (name: string) => memory.getFinishedSpans().filter((span) => span.name === name).length;
const result = {
  netra: { app: collector.spans("app-span"), llm: collector.spans("openai.chat"), password: collector.count("hunter2") },
  app: { app: inApp("app-span"), llm: inApp("openai.chat"), password: JSON.stringify(memory.getFinishedSpans().map((s) => s.attributes)).includes("hunter2") },
  serviceName: { app: collector.count("the-app") > 0, netra: collector.count("netra-name") > 0 },
  afterShutdown: false,
};
trace.getTracer("app").startSpan("after-shutdown").end();
result.afterShutdown = inApp("after-shutdown") === 1;
console.log(`RESULT ${JSON.stringify(result)}`);
process.exit(0);
