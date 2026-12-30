/**
 * @google/genai request capture: function call and function response parts
 * are recorded as tool call and tool result entries.
 */
import { Span } from "@opentelemetry/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { toolCallEntry, toolResultEntry } from "../message-builder";
import { setRequestAttributes } from "./utils";

function captureInput(params: Record<string, unknown>): unknown {
  const attributes: Record<string, unknown> = {};
  const span = {
    isRecording: () => true,
    setAttribute(key: string, value: unknown) {
      attributes[key] = value;
      return span;
    },
  } as unknown as Span;
  setRequestAttributes(span, { model: "gemini-test", ...params }, "chat");
  return JSON.parse(attributes.input as string);
}

const CALL = { id: "call_1", name: "get_weather", args: { city: "Paris" } };
const RESULT = { id: "call_1", name: "get_weather", response: { output: "sunny" } };

describe("google-genai input", () => {
  beforeEach(() => {
    vi.stubEnv("TRACELOOP_TRACE_CONTENT", "true");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("records text contents as before", () => {
    expect(
      captureInput({
        contents: [
          { role: "user", parts: [{ text: "Hi " }, { text: "there" }] },
          { role: "model", parts: [{ text: "Hello" }] },
          "Bye",
          { text: "Part" },
        ],
      }),
    ).toEqual([
      { role: "user", content: "Hi there" },
      { role: "assistant", content: "Hello" },
      { role: "user", content: "Bye" },
      { role: "user", content: "Part" },
    ]);
  });

  it("records function calls and responses in contents as tool entries", () => {
    expect(
      captureInput({
        contents: [
          { role: "user", parts: [{ text: "Weather in Paris?" }] },
          { role: "model", parts: [{ text: "Let me check." }, { functionCall: CALL }] },
          { role: "user", parts: [{ functionResponse: RESULT }] },
        ],
      }),
    ).toEqual([
      { role: "user", content: "Weather in Paris?" },
      { role: "assistant", content: "Let me check." },
      toolCallEntry("get_weather", { city: "Paris" }, "call_1"),
      toolResultEntry({ output: "sunny" }, "call_1"),
    ]);
  });

  it("records function calls and responses in chat history and a sent function response", () => {
    expect(
      captureInput({
        _history: [
          { role: "user", parts: [{ text: "Weather in Paris?" }] },
          { role: "model", parts: [{ functionCall: CALL }] },
        ],
        message: [{ functionResponse: RESULT }],
      }),
    ).toEqual([
      { role: "user", content: "Weather in Paris?" },
      toolCallEntry("get_weather", { city: "Paris" }, "call_1"),
      toolResultEntry({ output: "sunny" }, "call_1"),
    ]);
  });

  it("records a single sent function response part", () => {
    expect(captureInput({ message: { functionResponse: RESULT } })).toEqual([
      toolResultEntry({ output: "sunny" }, "call_1"),
    ]);
  });
});
