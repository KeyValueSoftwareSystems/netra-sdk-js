/**
 * @google/generative-ai request capture: function call and function response
 * parts are recorded as tool call and tool result entries.
 */
import { Span } from "@opentelemetry/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { toolCallEntry, toolResultEntry } from "../message-builder";
import { setRequestAttributes } from "./utils";

function captureInput(kwargs: Record<string, unknown>, args: unknown): unknown {
  const attributes: Record<string, unknown> = {};
  const span = {
    isRecording: () => true,
    setAttribute(key: string, value: unknown) {
      attributes[key] = value;
      return span;
    },
  } as unknown as Span;
  setRequestAttributes(span, kwargs, "chat", args as Record<string, unknown>);
  return JSON.parse(attributes.input as string);
}

const CALL = { name: "get_weather", args: { city: "Paris" } };
const RESULT = { name: "get_weather", response: { output: "sunny" } };

describe("google-generative-ai input", () => {
  beforeEach(() => {
    vi.stubEnv("TRACELOOP_TRACE_CONTENT", "true");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("records text prompts as before", () => {
    expect(captureInput({}, ["Hi", { text: "there" }])).toEqual([{ role: "user", content: "Hi there" }]);
    expect(
      captureInput({}, {
        contents: [
          { role: "user", parts: [{ text: "Look: " }, { inlineData: { mimeType: "image/png", data: "AAAA" } }] },
          { role: "model", parts: [{ text: "A cat." }] },
        ],
      }),
    ).toEqual([
      { role: "user", content: "Look: ", inline_data_count: 1 },
      { role: "assistant", content: "A cat." },
    ]);
  });

  it("records function calls and responses in contents as tool entries", () => {
    expect(
      captureInput({}, {
        contents: [
          { role: "user", parts: [{ text: "Weather in Paris?" }] },
          { role: "model", parts: [{ text: "Let me check." }, { functionCall: CALL }] },
          { role: "function", parts: [{ functionResponse: RESULT }] },
        ],
      }),
    ).toEqual([
      { role: "user", content: "Weather in Paris?" },
      { role: "assistant", content: "Let me check." },
      toolCallEntry("get_weather", { city: "Paris" }),
      toolResultEntry({ output: "sunny" }),
    ]);
  });

  it("records function calls in chat history and a sent function response", () => {
    const history = [
      { role: "user", parts: [{ text: "Weather in Paris?" }] },
      { role: "model", parts: [{ functionCall: CALL }] },
    ];

    expect(captureInput({ history }, [{ functionResponse: RESULT }])).toEqual([
      { role: "user", content: "Weather in Paris?" },
      toolCallEntry("get_weather", { city: "Paris" }),
      toolResultEntry({ output: "sunny" }),
    ]);
  });
});
