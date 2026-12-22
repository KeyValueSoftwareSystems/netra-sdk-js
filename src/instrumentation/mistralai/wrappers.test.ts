/**
 * Mistral stream capture: tool calls in the stream's deltas are recorded in `output`.
 */
import { trace } from "@opentelemetry/api";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { setupTracing } from "../../__fixtures__/llm-test-utils";
import { toolCallEntry } from "../message-builder";
import { StreamingWrapper } from "./wrappers";

function event(delta: Record<string, unknown>, finishReason: string | null = null) {
  return { data: { model: "mistral-test", choices: [{ index: 0, delta, finishReason }] } };
}

describe("Mistral streaming", () => {
  let tracing: ReturnType<typeof setupTracing>;

  beforeAll(() => {
    vi.stubEnv("TRACELOOP_TRACE_CONTENT", "true");
    tracing = setupTracing();
  });

  afterAll(async () => {
    await tracing.teardown();
    vi.unstubAllEnvs();
  });

  it("records the whole tool calls Mistral streams, even when they share an index", () => {
    const span = tracing.provider.getTracer("test").startSpan("mistralai.chat");
    const events = [
      event({ role: "assistant", content: "" }),
      event(
        {
          toolCalls: [
            { id: "a", function: { name: "get_weather", arguments: { city: "Paris" } }, index: 0 },
            { id: "b", function: { name: "get_time", arguments: "{}" }, index: 0 },
          ],
        },
        "tool_calls",
      ),
    ];
    const requestKwargs = { model: "mistral-test", messages: [{ role: "user", content: "Weather?" }] };

    const chunks = [...new StreamingWrapper(span, events, Date.now(), requestKwargs)];

    expect(chunks).toHaveLength(2);
    const [finished] = tracing.spans("mistralai.chat");
    expect(JSON.parse(finished.attributes["output"] as string)).toEqual([
      toolCallEntry("get_weather", '{"city":"Paris"}', "a"),
      { ...toolCallEntry("get_time", "{}", "b"), finish_reason: "tool_calls" },
    ]);
    expect(trace.getActiveSpan()).toBeUndefined();
  });
});
