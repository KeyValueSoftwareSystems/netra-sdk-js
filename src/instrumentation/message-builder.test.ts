/**
 * `input` / `output` message lists: tool entry shapes and fitting the list to
 * the attribute size limit as valid JSON.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { Config } from "../config";
import {
  buildMessages,
  mergeToolCallDeltas,
  toolCallEntries,
  toolCallEntry,
  toolResultEntry,
} from "./message-builder";

function setAttributeMaxSize(size: number): void {
  vi.spyOn(Config, "SPAN_ATTRIBUTE_MAX_SIZE", "get").mockReturnValue(size);
}

describe("tool entries", () => {
  it("records a tool call as an assistant entry carrying its call id", () => {
    expect(toolCallEntry("get_weather", '{"city":"Paris"}', "call_1")).toEqual({
      role: "assistant",
      content: JSON.stringify({ name: "get_weather", arguments: '{"city":"Paris"}' }),
      tool_call_id: "call_1",
    });
  });

  it("leaves tool_call_id out when the call has no id", () => {
    expect(toolCallEntry("get_weather", {})).not.toHaveProperty("tool_call_id");
  });

  it("records a call without args with empty arguments, so it still reads as a tool call", () => {
    expect(toolCallEntry("get_time", undefined)).toEqual({
      role: "assistant",
      content: JSON.stringify({ name: "get_time", arguments: {} }),
    });
  });

  it("records a tool result as a tool entry, encoding non-text results as JSON", () => {
    expect(toolResultEntry("sunny", "call_1")).toEqual({
      role: "tool",
      content: "sunny",
      tool_call_id: "call_1",
    });
    expect(toolResultEntry({ temp: 21 }).content).toBe('{"temp":21}');
  });

  it("builds one entry per OpenAI-style tool call and skips malformed ones", () => {
    const entries = toolCallEntries([
      { id: "call_1", function: { name: "a", arguments: "{}" } },
      { id: "call_2" },
      { id: "call_3", function: { name: "b", arguments: "{}" } },
    ]);
    expect(entries.map((entry) => entry.tool_call_id)).toEqual(["call_1", "call_3"]);
  });
});

describe("mergeToolCallDeltas", () => {
  it("joins fragments of a call by index, taking the id from the fragment that carries it", () => {
    const message: Record<string, unknown> = {};
    mergeToolCallDeltas(message, [{ index: 0, id: "c1", function: { name: "get_", arguments: "" } }]);
    mergeToolCallDeltas(message, [{ index: 0, function: { name: "weather", arguments: '{"city":' } }]);
    mergeToolCallDeltas(message, [{ index: 0, function: { arguments: '"Paris"}' } }]);

    expect(message.tool_calls).toEqual([
      { id: "c1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } },
    ]);
  });

  it("keeps whole calls that repeat an index apart, encoding object arguments as JSON", () => {
    const message: Record<string, unknown> = {};
    mergeToolCallDeltas(message, [
      { index: 0, id: "a", function: { name: "f", arguments: { x: 1 } } },
      { index: 0, id: "b", function: { name: "g", arguments: "{}" } },
    ]);

    expect(toolCallEntries(message.tool_calls)).toEqual([
      toolCallEntry("f", '{"x":1}', "a"),
      toolCallEntry("g", "{}", "b"),
    ]);
  });

  it("ignores a missing or malformed delta list", () => {
    const message: Record<string, unknown> = { content: "hi" };
    mergeToolCallDeltas(message, undefined);
    mergeToolCallDeltas(message, [null, "x"]);

    expect(toolCallEntries(message.tool_calls)).toEqual([]);
  });
});

describe("buildMessages", () => {
  afterEach(() => vi.restoreAllMocks());

  it("serialises entries unchanged when they fit", () => {
    const entries = [{ role: "user", content: "hi" }];
    expect(buildMessages(entries)).toBe(JSON.stringify(entries));
  });

  it("shortens a huge system prompt instead of dropping the user message", () => {
    setAttributeMaxSize(1000);
    const json = buildMessages([
      { role: "system", content: "s".repeat(50_000) },
      { role: "user", content: "What is the capital of France?" },
    ]);

    expect(json.length).toBeLessThanOrEqual(1000);
    const [system, user] = JSON.parse(json);
    expect(system.role).toBe("system");
    expect(system.__truncated__).toBe(true);
    expect(system.content.endsWith("...")).toBe(true);
    expect(user).toEqual({ role: "user", content: "What is the capital of France?" });
  });

  it("shares the budget between several long contents, keeping every entry", () => {
    setAttributeMaxSize(2000);
    const json = buildMessages([
      { role: "user", content: "a".repeat(5000) },
      { role: "assistant", content: "b".repeat(5000), tool_call_id: "call_1" },
    ]);

    expect(json.length).toBeLessThanOrEqual(2000);
    const entries = JSON.parse(json);
    expect(entries.map((entry: any) => entry.role)).toEqual(["user", "assistant"]);
    expect(entries[1].tool_call_id).toBe("call_1");
    expect(entries[0].content.length).toBeGreaterThan(500);
    expect(entries[1].content.length).toBeGreaterThan(500);
  });

  it("stays valid JSON when contents need escaping", () => {
    setAttributeMaxSize(500);
    const json = buildMessages([
      { role: "system", content: '"\\\n'.repeat(1000) },
      { role: "user", content: "hello" },
    ]);

    expect(json.length).toBeLessThanOrEqual(500);
    expect(JSON.parse(json)[1]).toEqual({ role: "user", content: "hello" });
  });

  it("drops the oldest entries when even empty contents do not fit", () => {
    setAttributeMaxSize(400);
    const entries = Array.from({ length: 50 }, (_, i) => ({ role: "user", content: `message ${i}` }));
    const json = buildMessages(entries);

    expect(json.length).toBeLessThanOrEqual(400);
    const kept = JSON.parse(json);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(50);
    expect(kept[kept.length - 1].content).toBe("message 49");
  });

  it("shortens content with escaped characters instead of blanking it", () => {
    setAttributeMaxSize(30_000);
    const json = buildMessages([
      { role: "system", content: "You are helpful." },
      { role: "user", content: "\u0001".repeat(4_000) + "a".repeat(20_000) },
    ]);

    expect(json.length).toBeLessThanOrEqual(30_000);
    const [system, user] = JSON.parse(json);
    expect(system.content).toBe("You are helpful.");
    expect(user.__truncated__).toBe(true);
    expect(user.content.length).toBeGreaterThan(0);
  });
});
