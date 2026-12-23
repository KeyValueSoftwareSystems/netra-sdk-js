/**
 * Shared request/response capture: LLM messages are recorded only as the
 * `input` / `output` lists, never as indexed `gen_ai.prompt.N.*` /
 * `gen_ai.completion.N.*` attributes.
 */
import { Span } from "@opentelemetry/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Config } from "../config";
import { setRequestAttributes, setResponseAttributes } from "./utils";

const INDEXED_MESSAGE_KEY = /^gen_ai\.(response\.)?(prompts?|completions?)\.\d+\./;

function recordingSpan(): { span: Span; attributes: Record<string, unknown> } {
  const attributes: Record<string, unknown> = {};
  const span = {
    isRecording: () => true,
    setAttribute(key: string, value: unknown) {
      attributes[key] = value;
      return span;
    },
  } as unknown as Span;
  return { span, attributes };
}

function captureRequest(kwargs: Record<string, unknown>, requestType = "chat") {
  const { span, attributes } = recordingSpan();
  setRequestAttributes(span, { model: "gpt-test", ...kwargs }, requestType, "openai");
  return attributes;
}

function captureResponse(response: Record<string, unknown>) {
  const { span, attributes } = recordingSpan();
  setResponseAttributes(span, { model: "gpt-test", ...response });
  return attributes;
}

function indexedKeys(attributes: Record<string, unknown>): string[] {
  return Object.keys(attributes).filter((key) => INDEXED_MESSAGE_KEY.test(key));
}

describe("instrumentation message capture", () => {
  beforeEach(() => {
    vi.stubEnv("TRACELOOP_TRACE_CONTENT", "true");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  describe("Chat Completions input", () => {
    it("records the messages as an input list without indexed keys", () => {
      const attributes = captureRequest({
        messages: [
          { role: "system", content: "Be brief." },
          { role: "user", content: "Hi" },
        ],
      });

      expect(JSON.parse(attributes.input as string)).toEqual([
        { role: "system", content: "Be brief." },
        { role: "user", content: "Hi" },
      ]);
      expect(indexedKeys(attributes)).toEqual([]);
      expect(attributes["gen_ai.request.model"]).toBe("gpt-test");
    });

    it("records assistant tool calls and tool results with their tool_call_id", () => {
      const attributes = captureRequest({
        messages: [
          { role: "user", content: "Weather in Paris?" },
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call_1", type: "function", function: { name: "weather", arguments: '{"city":"Paris"}' } }],
          },
          { role: "tool", tool_call_id: "call_1", content: "sunny" },
        ],
      });

      expect(JSON.parse(attributes.input as string)).toEqual([
        { role: "user", content: "Weather in Paris?" },
        {
          role: "assistant",
          content: JSON.stringify({ name: "weather", arguments: '{"city":"Paris"}' }),
          tool_call_id: "call_1",
        },
        { role: "tool", content: "sunny", tool_call_id: "call_1" },
      ]);
    });

    it("records multimodal content as a JSON string", () => {
      const parts = [{ type: "text", text: "What is this?" }, { type: "image_url", image_url: { url: "https://x/y.png" } }];
      const attributes = captureRequest({ messages: [{ role: "user", content: parts }] });

      expect(JSON.parse(attributes.input as string)).toEqual([{ role: "user", content: JSON.stringify(parts) }]);
    });

    it("records Anthropic tool_use and tool_result blocks as tool entries", () => {
      const attributes = captureRequest({
        system: "You are helpful.",
        messages: [
          { role: "user", content: "Weather?" },
          {
            role: "assistant",
            content: [
              { type: "text", text: "Checking." },
              { type: "tool_use", id: "toolu_1", name: "weather", input: { city: "Paris" } },
            ],
          },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "sunny" }] },
        ],
      });

      expect(JSON.parse(attributes.input as string)).toEqual([
        { role: "system", content: "You are helpful." },
        { role: "user", content: "Weather?" },
        { role: "assistant", content: JSON.stringify([{ type: "text", text: "Checking." }]) },
        {
          role: "assistant",
          content: JSON.stringify({ name: "weather", arguments: { city: "Paris" } }),
          tool_call_id: "toolu_1",
        },
        { role: "tool", content: "sunny", tool_call_id: "toolu_1" },
      ]);
    });

    it("keeps the user message when a huge system prompt exceeds the attribute size", () => {
      vi.spyOn(Config, "SPAN_ATTRIBUTE_MAX_SIZE", "get").mockReturnValue(2000);
      const attributes = captureRequest({
        messages: [
          { role: "system", content: "x".repeat(100_000) },
          { role: "user", content: "the actual question" },
        ],
      });

      const input = attributes.input as string;
      expect(input.length).toBeLessThanOrEqual(2000);
      const entries = JSON.parse(input);
      expect(entries[0].__truncated__).toBe(true);
      expect(entries[1]).toEqual({ role: "user", content: "the actual question" });
    });

    it("records nothing when content tracing is off", () => {
      vi.stubEnv("TRACELOOP_TRACE_CONTENT", "false");
      const attributes = captureRequest({ messages: [{ role: "user", content: "Hi" }] });

      expect(attributes).not.toHaveProperty("input");
    });
  });

  describe("Responses API input", () => {
    it("records instructions, function calls and their outputs with tool_call_id", () => {
      const attributes = captureRequest(
        {
          instructions: "Be brief.",
          input: [
            { role: "user", content: "Weather?" },
            { type: "function_call", name: "weather", arguments: "{}", call_id: "call_1" },
            { type: "function_call_output", output: "sunny", call_id: "call_1" },
            { type: "reasoning", summary: [] },
          ],
        },
        "response",
      );

      expect(JSON.parse(attributes.input as string)).toEqual([
        { role: "system", content: "Be brief." },
        { role: "user", content: "Weather?" },
        {
          role: "assistant",
          content: JSON.stringify({ name: "weather", arguments: "{}" }),
          tool_call_id: "call_1",
        },
        { role: "tool", content: "sunny", tool_call_id: "call_1" },
      ]);
    });

    it("records custom tool calls and their outputs like function calls", () => {
      const attributes = captureRequest(
        {
          input: [
            { type: "custom_tool_call", name: "run_sql", input: "SELECT 1", call_id: "call_1" },
            { type: "custom_tool_call_output", output: "1", call_id: "call_1" },
          ],
        },
        "response",
      );

      expect(JSON.parse(attributes.input as string)).toEqual([
        {
          role: "assistant",
          content: JSON.stringify({ name: "run_sql", arguments: "SELECT 1" }),
          tool_call_id: "call_1",
        },
        { role: "tool", content: "1", tool_call_id: "call_1" },
      ]);
    });
  });

  describe("output", () => {
    it("records a Chat Completions reply with its finish_reason and no indexed keys", () => {
      const attributes = captureResponse({
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Paris." } }],
      });

      expect(JSON.parse(attributes.output as string)).toEqual([
        { role: "assistant", content: "Paris.", finish_reason: "stop" },
      ]);
      expect(indexedKeys(attributes)).toEqual([]);
      expect(attributes["gen_ai.response.finish_reason"]).toBe("stop");
    });

    it("records Chat Completions tool calls as assistant entries with tool_call_id", () => {
      const attributes = captureResponse({
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [{ id: "call_1", function: { name: "weather", arguments: "{}" } }],
            },
          },
        ],
      });

      expect(JSON.parse(attributes.output as string)).toEqual([
        {
          role: "assistant",
          content: JSON.stringify({ name: "weather", arguments: "{}" }),
          tool_call_id: "call_1",
          finish_reason: "tool_calls",
        },
      ]);
    });

    it("records camelCase (Mistral) tool calls", () => {
      const attributes = captureResponse({
        choices: [
          {
            finishReason: "tool_calls",
            message: { role: "assistant", content: "", toolCalls: [{ id: "c1", function: { name: "f", arguments: "{}" } }] },
          },
        ],
      });

      const [entry] = JSON.parse(attributes.output as string);
      expect(entry).toMatchObject({ role: "assistant", tool_call_id: "c1", finish_reason: "tool_calls" });
    });

    it("records Responses API text and function calls", () => {
      const attributes = captureResponse({
        output: [
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "Let me check." }] },
          { type: "function_call", name: "weather", arguments: "{}", call_id: "call_1" },
        ],
      });

      expect(JSON.parse(attributes.output as string)).toEqual([
        { role: "assistant", content: "Let me check." },
        {
          role: "assistant",
          content: JSON.stringify({ name: "weather", arguments: "{}" }),
          tool_call_id: "call_1",
        },
      ]);
    });

    it("records Anthropic text and tool_use blocks", () => {
      const attributes = captureResponse({
        content: [
          { type: "text", text: "Checking." },
          { type: "tool_use", id: "toolu_1", name: "weather", input: { city: "Paris" } },
        ],
        stop_reason: "tool_use",
      });

      expect(JSON.parse(attributes.output as string)).toEqual([
        { role: "assistant", content: "Checking." },
        {
          role: "assistant",
          content: JSON.stringify({ name: "weather", arguments: { city: "Paris" } }),
          tool_call_id: "toolu_1",
        },
      ]);
      expect(indexedKeys(attributes)).toEqual([]);
    });

    it("records a Chat Completions refusal when there is no content", () => {
      const attributes = captureResponse({
        choices: [
          { finish_reason: "stop", message: { role: "assistant", content: null, refusal: "I can't help with that." } },
        ],
      });

      expect(JSON.parse(attributes.output as string)).toEqual([
        { role: "assistant", content: "I can't help with that.", finish_reason: "stop" },
      ]);
    });

    it("records the text of Mistral content chunks", () => {
      const attributes = captureResponse({
        choices: [
          {
            finishReason: "stop",
            message: {
              role: "assistant",
              content: [
                { type: "thinking", thinking: [{ type: "text", text: "Hmm." }] },
                { type: "text", text: "Paris." },
              ],
            },
          },
        ],
      });

      expect(JSON.parse(attributes.output as string)).toEqual([
        { role: "assistant", content: "Paris.", finish_reason: "stop" },
      ]);
    });

    it("records content chunks as JSON when none of them is text", () => {
      const content = [{ type: "thinking", thinking: [{ type: "text", text: "Hmm." }] }];
      const attributes = captureResponse({ choices: [{ message: { role: "assistant", content } }] });

      expect(JSON.parse(attributes.output as string)).toEqual([
        { role: "assistant", content: JSON.stringify(content) },
      ]);
    });

    it("records Responses API refusals and custom tool calls", () => {
      const attributes = captureResponse({
        output: [
          { type: "message", role: "assistant", content: [{ type: "refusal", refusal: "I can't help with that." }] },
          { type: "custom_tool_call", name: "run_sql", input: "SELECT 1", call_id: "call_1" },
        ],
      });

      expect(JSON.parse(attributes.output as string)).toEqual([
        { role: "assistant", content: "I can't help with that." },
        {
          role: "assistant",
          content: JSON.stringify({ name: "run_sql", arguments: "SELECT 1" }),
          tool_call_id: "call_1",
        },
      ]);
    });

    it("records an incomplete Responses API reply's reason as the finish reason", () => {
      const attributes = captureResponse({
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        output: [],
      });

      expect(attributes["gen_ai.response.finish_reason"]).toBe("max_output_tokens");
      expect(attributes["llm.response.finish_reason"]).toBe("max_output_tokens");
    });

    it("records no finish reason for a completed Responses API reply", () => {
      const attributes = captureResponse({
        status: "completed",
        incomplete_details: null,
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Hi" }] }],
      });

      expect(attributes["gen_ai.response.finish_reason"]).toBeUndefined();
    });

    it("records camelCase (Mistral) token usage", () => {
      const attributes = captureResponse({
        choices: [{ message: { role: "assistant", content: "Hi" } }],
        usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 },
      });

      expect(attributes["gen_ai.usage.prompt_tokens"]).toBe(5);
      expect(attributes["gen_ai.usage.completion_tokens"]).toBe(2);
      expect(attributes["llm.usage.total_tokens"]).toBe(7);
    });
  });
});
