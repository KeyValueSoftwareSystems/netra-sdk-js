/**
 * OpenAI Agents spans record their messages only as the `input` / `output`
 * lists; tool calls carry their call id as `tool_call_id`.
 */
import { Span } from "@opentelemetry/api";
import { describe, expect, it } from "vitest";

import { setSpanDataAttributes } from "./attributes";
import { AgentSpan, SpanData } from "./types";

function capture(spanData: Record<string, unknown>): Record<string, unknown> {
  const attributes: Record<string, unknown> = {};
  const span = {
    setAttribute(key: string, value: unknown) {
      attributes[key] = value;
      return span;
    },
  } as unknown as Span;
  const agentSpan: AgentSpan = { spanId: "s", traceId: "t", spanData: spanData as unknown as SpanData };
  setSpanDataAttributes(span, agentSpan);
  return attributes;
}

function indexedKeys(attributes: Record<string, unknown>): string[] {
  return Object.keys(attributes).filter((key) => /^gen_ai\.(prompt|completion)\.\d+\./.test(key));
}

describe("OpenAI Agents message capture", () => {
  it("records a response span's instructions, input and function calls as lists", () => {
    const attributes = capture({
      type: "response",
      _response: {
        instructions: "Be brief.",
        output: [
          { type: "message", content: [{ type: "output_text", text: "Checking." }] },
          { type: "function_call", name: "weather", arguments: "{}", call_id: "call_1" },
        ],
      },
      _input: [
        { role: "user", content: "Weather?" },
        { type: "function_call", name: "weather", arguments: "{}", call_id: "call_0" },
        { type: "function_call_output", output: "sunny", call_id: "call_0" },
      ],
    });

    expect(JSON.parse(attributes.input as string)).toEqual([
      { role: "system", content: "Be brief." },
      { role: "user", content: "Weather?" },
      { role: "assistant", content: JSON.stringify({ name: "weather", arguments: "{}" }), tool_call_id: "call_0" },
      { role: "tool", content: "sunny", tool_call_id: "call_0" },
    ]);
    expect(JSON.parse(attributes.output as string)).toEqual([
      { role: "assistant", content: "Checking." },
      { role: "assistant", content: JSON.stringify({ name: "weather", arguments: "{}" }), tool_call_id: "call_1" },
    ]);
    expect(indexedKeys(attributes)).toEqual([]);
  });

  it("records a generation span's chat messages, tool calls and finish_reason", () => {
    const attributes = capture({
      type: "generation",
      input: [
        { role: "user", content: "Weather?" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_0", function: { name: "weather", arguments: "{}" } }] },
        { role: "tool", content: "sunny", tool_call_id: "call_0" },
      ],
      output: [
        {
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: "It is sunny." } }],
        },
      ],
    });

    expect(JSON.parse(attributes.input as string)).toEqual([
      { role: "user", content: "Weather?" },
      { role: "assistant", content: JSON.stringify({ name: "weather", arguments: "{}" }), tool_call_id: "call_0" },
      { role: "tool", content: "sunny", tool_call_id: "call_0" },
    ]);
    expect(JSON.parse(attributes.output as string)).toEqual([
      { role: "assistant", content: "It is sunny.", finish_reason: "stop" },
    ]);
    expect(indexedKeys(attributes)).toEqual([]);
  });
});
