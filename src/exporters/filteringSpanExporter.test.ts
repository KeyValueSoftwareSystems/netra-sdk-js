/** The export-time content filter must fail closed, one span at a time (spec rule CT-7). */
import { SpanStatusCode } from "@opentelemetry/api";
import { BasicTracerProvider, InMemorySpanExporter, ReadableSpan, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FilteringSpanExporter } from "./filteringSpanExporter";

function finishedSpan(name: string): ReadableSpan {
  const memory = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(memory)] });
  const span = provider.getTracer("t").startSpan(name, { attributes: { "gen_ai.request.model": "m", note: "WORD" } });
  span.addEvent("step", { note: "WORD" });
  span.setStatus({ code: SpanStatusCode.ERROR, message: "failed" });
  span.end();
  return memory.getFinishedSpans()[0];
}

/** Attributes that can be read by key but not listed, so only the content filter fails on them. */
function unlistable(attributes: object): object {
  return new Proxy(attributes, {
    ownKeys: () => {
      throw new Error("forced");
    },
  });
}

describe("FilteringSpanExporter", () => {
  afterEach(() => vi.unstubAllEnvs());

  // AC-19
  it("exports a span it cannot filter without attributes and events, and the others unchanged", async () => {
    vi.stubEnv("TRACELOOP_TRACE_CONTENT", "false");
    const inner = new InMemorySpanExporter();
    const broken = finishedSpan("broken");
    Object.defineProperty(broken, "attributes", { value: unlistable(broken.attributes) });
    const batch = [finishedSpan("before"), broken, finishedSpan("after")];
    const done = vi.fn();

    expect(() => new FilteringSpanExporter(inner, []).export(batch, done)).not.toThrow();
    await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));

    const [before, exported, after] = inner.getFinishedSpans();
    expect(exported.name).toBe("broken");
    expect(exported.attributes).toEqual({});
    expect(exported.events).toEqual([]);
    expect(exported.status).toEqual({ code: SpanStatusCode.ERROR, message: "failed" });
    expect(exported.spanContext()).toEqual(broken.spanContext());
    for (const span of [before, after]) {
      expect(span.attributes).toEqual({ "gen_ai.request.model": "m", note: "WORD" });
      expect(span.events.map((e) => [e.name, e.attributes])).toEqual([["step", { note: "WORD" }]]);
    }
  });

  // CT-1
  it("removes content from events written without addEvent, and keeps the original span as it was", () => {
    vi.stubEnv("TRACELOOP_TRACE_CONTENT", "false");
    const inner = new InMemorySpanExporter();
    const span = finishedSpan("events");
    span.events.push(
      { name: "gen_ai.content.prompt", time: [0, 0], attributes: { "gen_ai.prompt": "WORD-P", kept: 1 } },
      { name: "pinecone.query.result.0.metadata", time: [0, 0], attributes: { diagnosis: "WORD-M" } },
    );
    new FilteringSpanExporter(inner, []).export([span], () => {});
    const [exported] = inner.getFinishedSpans();
    expect(exported.events.slice(1).map((e) => [e.name, e.attributes])).toEqual([
      ["gen_ai.content.prompt", { kept: 1 }],
      ["pinecone.query.result.0.metadata", {}],
    ]);
    expect(span.events[1].attributes).toEqual({ "gen_ai.prompt": "WORD-P", kept: 1 });
  });
});
