/**
 * JS-PERF-002 / JS-MEM-006: a long chat history must not be rebuilt once per
 * message, and stored message fields are capped at the attribute size limit.
 */
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { writePromptAttributes } from "../instrumentation/utils";
import { SerializationSpanProcessor } from "./serialization-span-processor";
import { SpanIOProcessor } from "./span-io-processor";

describe("SpanIOProcessor with long histories", () => {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new SerializationSpanProcessor(), new SpanIOProcessor(true), new SimpleSpanProcessor(exporter)],
  });
  const tracer = provider.getTracer("t");
  afterAll(() => provider.shutdown());
  beforeEach(() => {
    exporter.reset();
    vi.stubEnv("TRACELOOP_TRACE_CONTENT", "true");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const history = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `message ${i} `.repeat(20) }));

  it("PERF-002: records a 1,000-message prompt without rebuilding it per message", () => {
    const messages = history(1000);
    const historySize = JSON.stringify(messages).length;
    const stringify = vi.spyOn(JSON, "stringify");
    const span = tracer.startSpan("llm");
    const t0 = performance.now();
    writePromptAttributes(span, messages);
    span.end();
    const elapsed = performance.now() - t0;
    const charsWritten = stringify.mock.results.reduce((sum, r) => sum + String(r.value ?? "").length, 0);
    stringify.mockRestore();

    // A few passes over the history (measuring and shortening it to fit the
    // attribute limit), not one rebuild of the whole history per message.
    expect(charsWritten).toBeLessThan(historySize * 10);
    expect(elapsed).toBeLessThan(1500);
    // Over the attribute limit the oldest messages are dropped and the JSON stays valid.
    const recorded = JSON.parse(String(exporter.getFinishedSpans()[0].attributes.input));
    expect(recorded.at(-1).content).toContain("message 999");
  });

  it("PERF-002: folds 1,000 indexed prompt messages without rebuilding the list per message", () => {
    const stringify = vi.spyOn(JSON, "stringify");
    const span = tracer.startSpan("traceloop-history");
    history(1000).forEach((message, i) => {
      span.setAttribute(`gen_ai.prompt.${i}.role`, message.role);
      span.setAttribute(`gen_ai.prompt.${i}.content`, message.content);
    });
    const callsBeforeEnd = stringify.mock.calls.length;
    span.end();
    stringify.mockRestore();

    expect(callsBeforeEnd).toBeLessThan(50);
    expect(JSON.parse(String(exporter.getFinishedSpans()[0].attributes.input)).at(-1).content).toContain("message 999");
  });

  it("builds input from prompt keys alone, even when the span ends synchronously", () => {
    const span = tracer.startSpan("traceloop-style");
    span.setAttribute("gen_ai.prompt.0.role", "user");
    span.setAttribute("gen_ai.prompt.0.content", "hello");
    span.setAttribute("gen_ai.completion.0.role", "assistant");
    span.setAttribute("gen_ai.completion.0.content", "hi");
    span.end();
    const attrs = exporter.getFinishedSpans()[0].attributes;
    expect(JSON.parse(String(attrs.input))).toEqual([{ role: "user", content: "hello" }]);
    expect(JSON.parse(String(attrs.output))).toEqual([{ role: "assistant", content: "hi" }]);
  });

  it("builds input from prompt keys when a long-lived span ends", async () => {
    const span = tracer.startSpan("async");
    span.setAttribute("gen_ai.prompt.0.role", "user");
    span.setAttribute("gen_ai.prompt.0.content", "later");
    await Promise.resolve();
    span.end();
    expect(JSON.parse(String(exporter.getFinishedSpans()[0].attributes.input))).toEqual([
      { role: "user", content: "later" },
    ]);
  });

  it("MEM-006: an oversized message is cut to the attribute limit", () => {
    const span = tracer.startSpan("big");
    span.setAttribute("gen_ai.prompt.0.role", "user");
    span.setAttribute("gen_ai.prompt.0.content", "x".repeat(200_000));
    span.end();
    expect(String(exporter.getFinishedSpans()[0].attributes.input).length).toBeLessThanOrEqual(30_100);
  });
});
