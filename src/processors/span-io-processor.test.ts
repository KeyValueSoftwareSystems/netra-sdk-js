/**
 * SpanIOProcessor: indexed gen_ai.prompt.N.* / gen_ai.completion.N.* keys from
 * third-party instrumentations are folded into the `input` / `output` lists and
 * never written to the span.
 */
import { Attributes, ROOT_CONTEXT, Span } from "@opentelemetry/api";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  ReadableSpan,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SpanIOProcessor } from "./span-io-processor";

const INDEXED_MESSAGE_KEY = /^gen_ai\.(prompts?|completions?)\.\d+\./;

let exporter: InMemorySpanExporter;
let provider: BasicTracerProvider;

beforeEach(() => {
  exporter = new InMemorySpanExporter();
  provider = new BasicTracerProvider({
    spanProcessors: [new SpanIOProcessor(true), new SimpleSpanProcessor(exporter)],
  });
});

afterEach(async () => {
  await provider.shutdown();
});

/** Start a span, write `attributes` in order, end it and return the exported span. */
function recordSpan(
  attributes: Array<[string, string]>,
  creationAttributes?: Attributes,
): ReadableSpan {
  const span = provider.getTracer("test").startSpan("llm", { attributes: creationAttributes });
  for (const [key, value] of attributes) span.setAttribute(key, value);
  span.end();
  return exporter.getFinishedSpans()[0];
}

function messages(span: ReadableSpan, side: "input" | "output"): unknown[] {
  return JSON.parse(span.attributes[side] as string);
}

function indexedKeys(span: ReadableSpan): string[] {
  return Object.keys(span.attributes).filter((key) => INDEXED_MESSAGE_KEY.test(key));
}

describe("SpanIOProcessor indexed gen_ai keys", () => {
  it("folds indexed prompts and completions into input/output and drops the keys", () => {
    const span = recordSpan([
      ["gen_ai.prompt.0.role", "system"],
      ["gen_ai.prompt.0.content", "Be brief."],
      ["gen_ai.prompt.1.role", "user"],
      ["gen_ai.prompt.1.content", "Hi"],
      ["gen_ai.completion.0.role", "assistant"],
      ["gen_ai.completion.0.content", "Hello!"],
      ["gen_ai.completion.0.finish_reason", "stop"],
    ]);

    expect(messages(span, "input")).toEqual([
      { role: "system", content: "Be brief." },
      { role: "user", content: "Hi" },
    ]);
    expect(messages(span, "output")).toEqual([
      { role: "assistant", content: "Hello!", finish_reason: "stop" },
    ]);
    expect(indexedKeys(span)).toEqual([]);
  });

  it("orders messages by index, not by write order", () => {
    const span = recordSpan([
      ["gen_ai.prompts.1.content", "second"],
      ["gen_ai.prompts.0.content", "first"],
      ["gen_ai.prompts.1.role", "user"],
      ["gen_ai.prompts.0.role", "system"],
    ]);

    expect(messages(span, "input")).toEqual([
      { content: "first", role: "system" },
      { content: "second", role: "user" },
    ]);
  });

  it("keeps tool_call_id and turns tool_calls.J.* fields into tool-call entries", () => {
    const span = recordSpan([
      ["gen_ai.prompt.0.role", "tool"],
      ["gen_ai.prompt.0.content", "sunny"],
      ["gen_ai.prompt.0.tool_call_id", "call_0"],
      ["gen_ai.completion.0.role", "assistant"],
      ["gen_ai.completion.0.tool_calls.0.id", "call_1"],
      ["gen_ai.completion.0.tool_calls.0.name", "weather"],
      ["gen_ai.completion.0.tool_calls.0.arguments", '{"city":"Paris"}'],
    ]);

    expect(messages(span, "input")).toEqual([
      { role: "tool", content: "sunny", tool_call_id: "call_0" },
    ]);
    expect(messages(span, "output")).toEqual([
      {
        role: "assistant",
        content: JSON.stringify({ name: "weather", arguments: '{"city":"Paris"}' }),
        tool_call_id: "call_1",
      },
    ]);
    expect(indexedKeys(span)).toEqual([]);
  });

  it("folds indexed keys passed at span creation", () => {
    const span = recordSpan([], {
      "gen_ai.prompt.0.role": "user",
      "gen_ai.prompt.0.content": "Hi",
    });

    expect(messages(span, "input")).toEqual([{ role: "user", content: "Hi" }]);
    expect(indexedKeys(span)).toEqual([]);
  });

  it("does not replace an input that was already set", () => {
    const span = recordSpan([
      ["input", "explicit"],
      ["gen_ai.prompt.0.role", "user"],
      ["gen_ai.prompt.0.content", "Hi"],
    ]);

    expect(span.attributes.input).toBe("explicit");
    expect(indexedKeys(span)).toEqual([]);
  });

  it("lets an explicit input written later win over folded messages", () => {
    const span = recordSpan([
      ["gen_ai.prompt.0.role", "user"],
      ["gen_ai.prompt.0.content", "Hi"],
      ["input", "explicit"],
    ]);

    expect(span.attributes.input).toBe("explicit");
  });

  it("keeps the user message when a huge system prompt is folded", () => {
    const span = recordSpan([
      ["gen_ai.prompt.0.role", "system"],
      ["gen_ai.prompt.0.content", "x".repeat(100_000)],
      ["gen_ai.prompt.1.role", "user"],
      ["gen_ai.prompt.1.content", "the actual question"],
    ]);

    const [system, user] = messages(span, "input") as any[];
    expect(system.__truncated__).toBe(true);
    expect(user).toEqual({ role: "user", content: "the actual question" });
  });

  it("does not let traceloop.entity.input replace folded messages", () => {
    const span = recordSpan([
      ["gen_ai.prompt.0.role", "user"],
      ["gen_ai.prompt.0.content", "Hi"],
      ["traceloop.entity.input", JSON.stringify({ inputs: { q: "Hi" } })],
    ]);

    expect(messages(span, "input")).toEqual([{ role: "user", content: "Hi" }]);
  });

  it("releases the folded messages when the span ends, so a second end() writes nothing", () => {
    const writes: string[] = [];
    let ends = 0;
    const span = {
      attributes: {} as Record<string, unknown>,
      setAttribute(key: string, value: unknown) {
        writes.push(key);
        this.attributes[key] = value;
        return this;
      },
      end() {
        ends++;
      },
    };
    new SpanIOProcessor(true).onStart(span as unknown as Span, ROOT_CONTEXT);
    span.setAttribute("gen_ai.prompt.0.role", "user");
    span.setAttribute("gen_ai.prompt.0.content", "Hi");
    span.setAttribute("gen_ai.completion.0.role", "assistant");
    span.setAttribute("gen_ai.completion.0.content", "Hello!");

    writes.length = 0;
    span.end();
    expect(writes).toEqual(["input", "output"]);
    expect(JSON.parse(span.attributes.input as string)).toEqual([{ role: "user", content: "Hi" }]);

    writes.length = 0;
    span.end();
    expect(writes).toEqual([]);
    expect(ends).toBe(2);
  });
});

describe("SpanIOProcessor setInput / setRootInput on an LLM span", () => {
  // Python parity (`netra.user.input` is promoted over `input` in on_end): a
  // user-set value replaces the message list.
  it("replaces folded messages with the value set through setInput", () => {
    const span = recordSpan([
      ["gen_ai.prompt.0.role", "user"],
      ["gen_ai.prompt.0.content", "Hi"],
      ["netra.user.input", "user value"],
    ]);

    expect(span.attributes.input).toBe("user value");
    expect(indexedKeys(span)).toEqual([]);
  });

  it("replaces an instrumentation's input list with the value set through setRootInput", () => {
    const span = recordSpan([
      ["input", JSON.stringify([{ role: "user", content: "Hi" }])],
      ["netra.root.input", "root value"],
      ["input", JSON.stringify([{ role: "user", content: "later" }])],
    ]);

    expect(span.attributes.input).toBe("root value");
  });
});
