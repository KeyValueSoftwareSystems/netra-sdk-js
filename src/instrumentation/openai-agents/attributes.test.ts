/**
 * OpenAI Agents spans record their messages only as the `input` / `output`
 * lists; tool calls carry their call id as `tool_call_id`. With content tracing
 * off, no messages or tool data are recorded.
 */
import { Span } from "@opentelemetry/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  beforeEach(() => {
    vi.stubEnv("TRACELOOP_TRACE_CONTENT", "true");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("records a response span's instructions, input and function calls as lists", () => {
    // `_input` holds Agents SDK protocol items (camelCase `callId`);
    // `_response` is the raw Responses API object (snake_case `call_id`).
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
        { type: "function_call", name: "weather", arguments: "{}", callId: "call_0", status: "completed" },
        {
          type: "function_call_result",
          name: "weather",
          callId: "call_0",
          status: "completed",
          output: { type: "text", text: "sunny" },
        },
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

  it("reads snake_case call_id on input items and camelCase callId on output items", () => {
    const attributes = capture({
      type: "response",
      _response: {
        output: [{ type: "function_call", name: "weather", arguments: "{}", callId: "call_1" }],
      },
      _input: [
        { type: "function_call", name: "weather", arguments: "{}", call_id: "call_0" },
        { type: "function_call_output", output: "sunny", call_id: "call_0" },
      ],
    });

    expect(JSON.parse(attributes.input as string)).toEqual([
      { role: "assistant", content: JSON.stringify({ name: "weather", arguments: "{}" }), tool_call_id: "call_0" },
      { role: "tool", content: "sunny", tool_call_id: "call_0" },
    ]);
    expect(JSON.parse(attributes.output as string)).toEqual([
      { role: "assistant", content: JSON.stringify({ name: "weather", arguments: "{}" }), tool_call_id: "call_1" },
    ]);
  });
});

describe("OpenAI Agents with content tracing off", () => {
  beforeEach(() => {
    vi.stubEnv("TRACELOOP_TRACE_CONTENT", "false");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("records no messages on response spans but keeps model and usage", () => {
    const attributes = capture({
      type: "response",
      response_id: "resp_1",
      _response: {
        model: "gpt-test",
        instructions: "Be brief.",
        usage: { input_tokens: 3, output_tokens: 2 },
        output: [
          { type: "message", content: [{ type: "output_text", text: "Checking." }] },
          { type: "function_call", name: "weather", arguments: '{"city":"Paris"}', call_id: "call_1" },
        ],
      },
      _input: [{ role: "user", content: "Weather?" }],
    });

    expect(attributes.input).toBeUndefined();
    expect(attributes.output).toBeUndefined();
    expect(attributes["gen_ai.request.model"]).toBe("gpt-test");
    expect(attributes["gen_ai.usage.prompt_tokens"]).toBe(3);
    expect(attributes["gen_ai.response.id"]).toBe("resp_1");
  });

  it("records no messages on generation spans", () => {
    const attributes = capture({
      type: "generation",
      model: "gpt-test",
      input: [{ role: "user", content: "Weather?" }],
      output: [{ choices: [{ message: { role: "assistant", content: "Sunny." } }], usage: { prompt_tokens: 3 } }],
    });

    expect(attributes.input).toBeUndefined();
    expect(attributes.output).toBeUndefined();
    expect(attributes["gen_ai.request.model"]).toBe("gpt-test");
    expect(attributes["gen_ai.usage.prompt_tokens"]).toBe(3);
  });

  it("records no tool arguments or results on function spans but keeps the tool name", () => {
    const attributes = capture({ type: "function", name: "weather", input: '{"city":"Paris"}', output: "sunny" });

    expect(attributes.input).toBeUndefined();
    expect(attributes.output).toBeUndefined();
    expect(attributes["gen_ai.tool.name"]).toBe("weather");
  });
});
