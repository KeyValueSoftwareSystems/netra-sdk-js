/** An error's `data` can hold user content, so it follows the content setting (spec rule CT-6). */
import { SpanStatusCode } from "@opentelemetry/api";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setupTracing } from "../../__fixtures__/llm-test-utils";
import { NetraAgentsTracingProcessor } from "./processor";
import type { AgentSpan } from "./types";

let tracing: ReturnType<typeof setupTracing>;
beforeEach(() => {
  tracing = setupTracing();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await tracing.teardown();
});

function recordFailedSpan() {
  const processor = new NetraAgentsTracingProcessor(tracing.provider.getTracer("agents"));
  const span = {
    type: "trace.span",
    traceId: "trace_1",
    spanId: "span_1",
    startedAt: "2026-01-01T00:00:00Z",
    endedAt: "2026-01-01T00:00:01Z",
    spanData: { type: "function", name: "lookup", input: "", output: "" },
    error: { message: "Tool failed", data: { patient: "WORD" } },
  } as unknown as AgentSpan;
  processor.onSpanStart(span);
  processor.onSpanEnd(span);
  return tracing.exporter.getFinishedSpans()[0];
}

// AC-18
it("keeps error.data out of the status when content tracing is off", () => {
  vi.stubEnv("TRACELOOP_TRACE_CONTENT", "false");
  const span = recordFailedSpan();
  expect(span.status).toEqual({ code: SpanStatusCode.ERROR, message: "Tool failed" });
  expect(JSON.stringify([span.attributes, span.events])).not.toContain("WORD");
});

// AC-18
it("records error.data in the status when content tracing is on", () => {
  vi.stubEnv("TRACELOOP_TRACE_CONTENT", "true");
  const { status } = recordFailedSpan();
  expect(status.message).toContain("Tool failed");
  expect(status.message).toContain("WORD");
});
