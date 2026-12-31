/** Roots that never end, such as a stream nobody reads, must not pile up (JS-MEM-005). */
import { ROOT_CONTEXT, Span, trace } from "@opentelemetry/api";
import { BasicTracerProvider } from "@opentelemetry/sdk-trace-base";
import { afterEach, describe, expect, it } from "vitest";

import { RootSpanProcessor } from "./root-span-processor";

const LIMIT = 10_000;

describe("RootSpanProcessor", () => {
  const processor = new RootSpanProcessor();
  const tracer = new BasicTracerProvider({ spanProcessors: [processor] }).getTracer("t");
  const remote = (traceId: string) =>
    trace.setSpanContext(ROOT_CONTEXT, { traceId, spanId: "b7ad6b7169203331", traceFlags: 1, isRemote: true });
  const id = (n: number) => (n + 1).toString(16).padStart(32, "0");
  /** The root found for a trace by its ids only, which is what the tracked roots are for. */
  const rootOf = (span: Span) =>
    RootSpanProcessor.getRootSpan(trace.wrapSpanContext({ ...span.spanContext(), spanId: "c7ad6b7169203331" }));

  afterEach(() => processor.shutdown());

  it("drops the oldest roots past the limit when they never end, also with a remote parent", () => {
    const spans = Array.from({ length: LIMIT + 2 }, (_, i) => tracer.startSpan("never-ended", {}, remote(id(i))));
    expect(spans.slice(0, 3).map((s) => rootOf(s) === s)).toEqual([false, false, true]);
    expect(rootOf(spans[LIMIT + 1])).toBe(spans[LIMIT + 1]);
    // A dropped root still finds itself, so its own annotations keep working.
    expect(RootSpanProcessor.getRootSpan(spans[0])).toBe(spans[0]);
  });

  // C-AC15
  it("tracks 10,000 of 10,001 open roots that the app still holds", () => {
    const spans = Array.from({ length: LIMIT + 1 }, (_, i) => tracer.startSpan("open", {}, remote(id(i))));
    expect(spans.filter((span) => rootOf(span) === span)).toHaveLength(LIMIT);
  });

  it("does not count roots that ended", () => {
    const open = tracer.startSpan("open", {}, remote(id(LIMIT * 2)));
    for (let i = 0; i < LIMIT + 2; i++) tracer.startSpan("ended", {}, remote(id(i))).end();
    expect(rootOf(open)).toBe(open);
  });

  it("limits roots that share one trace", () => {
    const parent = remote(id(1));
    const first = tracer.startSpan("first", {}, parent);
    const others = Array.from({ length: LIMIT }, () => tracer.startSpan("never-ended", {}, parent));
    // `first` was dropped; when all but one of the others end, the one left is the trace's only root.
    for (const span of others.slice(1)) span.end();
    expect(rootOf(first)).toBe(others[0]);
  });
});
