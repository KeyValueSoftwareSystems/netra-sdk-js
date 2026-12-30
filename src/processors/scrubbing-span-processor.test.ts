/**
 * Scrubbing wraps `setAttribute`: sensitive values are replaced before they
 * are recorded, and a value that cannot be scrubbed is never recorded as is.
 */
import { Context, Span } from "@opentelemetry/api";
import { describe, expect, it } from "vitest";

import { ScrubbingSpanProcessor } from "./scrubbing-span-processor";

function scrubbedSpan(): { span: Span; attributes: Record<string, unknown> } {
  const attributes: Record<string, unknown> = {};
  const span = {
    setAttribute(key: string, value: unknown) {
      attributes[key] = value;
      return span;
    },
  } as unknown as Span;
  new ScrubbingSpanProcessor().onStart(span, {} as Context);
  return { span, attributes };
}

describe("ScrubbingSpanProcessor", () => {
  it("scrubs sensitive patterns in recorded values", () => {
    const { span, attributes } = scrubbedSpan();
    span.setAttribute("input", "mail me at jane@example.com");

    expect(attributes["input"]).toBe("mail me at [SCRUBBED]");
  });

  it("records the replacement when a value cannot be scrubbed", () => {
    const { span, attributes } = scrubbedSpan();
    const unscrubbable = Object.assign(["jane@example.com"], {
      map() {
        throw new Error("boom");
      },
    });
    span.setAttribute("tags", unscrubbable);
    span.setAttribute("note", "jane@example.com");

    expect(attributes["tags"]).toBe("[SCRUBBED]");
    expect(attributes["note"]).toBe("[SCRUBBED]");
  });

  it("records the replacement when a start or event attribute cannot be scrubbed", () => {
    const unscrubbable = () =>
      Object.assign(["jane@example.com"], {
        map() {
          throw new Error("boom");
        },
      });
    const events: unknown[] = [];
    const attributes: Record<string, unknown> = { tags: unscrubbable(), note: "jane@example.com" };
    const span = {
      attributes,
      setAttribute(key: string, value: unknown) {
        attributes[key] = value;
        return span;
      },
      addEvent(_name: string, eventAttributes: unknown) {
        events.push(eventAttributes);
        return span;
      },
    } as unknown as Span;
    new ScrubbingSpanProcessor().onStart(span, {} as Context);
    span.addEvent("log", { tags: unscrubbable() as string[], note: "jane@example.com" });

    expect(attributes).toEqual({ tags: "[SCRUBBED]", note: "[SCRUBBED]" });
    expect(events).toEqual([{ tags: "[SCRUBBED]", note: "[SCRUBBED]" }]);
  });

  it("scrubs each message of a JSON list, so a secret at the end of one doesn't swallow the next", () => {
    const { span, attributes } = scrubbedSpan();
    span.setAttribute(
      "input",
      JSON.stringify([
        { role: "user", content: "Reset done, new password: hunter2" },
        { role: "assistant", content: "Noted" },
      ]),
    );

    expect(JSON.parse(attributes["input"] as string)).toEqual([
      { role: "user", content: "Reset done, new [SCRUBBED]" },
      { role: "assistant", content: "Noted" },
    ]);
  });

  it("scrubs sensitive keys inside tool-call arguments, which are JSON inside the content", () => {
    const { span, attributes } = scrubbedSpan();
    const content = JSON.stringify({ name: "login", arguments: JSON.stringify({ user: "jane", password: "hunter2" }) });
    span.setAttribute("output", JSON.stringify([{ role: "assistant", content, tool_call_id: "call_1" }]));

    const [entry] = JSON.parse(attributes["output"] as string);
    expect(entry.tool_call_id).toBe("call_1");
    expect(JSON.parse(JSON.parse(entry.content).arguments)).toEqual({ user: "jane", password: "[SCRUBBED]" });
  });

  it("matches credential keys inside JSON by whole word, keeping ordinary argument names", () => {
    const { span, attributes } = scrubbedSpan();
    const args = {
      dbPassword: "p1",
      "x-api-key": "k1",
      access_token: "t1",
      clientSecret: "s1",
      auth: "a1",
      author: "Tolkien",
      keyword: "rings",
      sort_key: "date",
      max_tokens: 100,
      timespan: "1d",
    };
    span.setAttribute("output", JSON.stringify([{ role: "tool", content: JSON.stringify(args) }]));

    const content = JSON.parse(JSON.parse(String(attributes["output"]))[0].content);
    expect(content).toEqual({
      dbPassword: "[SCRUBBED]",
      "x-api-key": "[SCRUBBED]",
      access_token: "[SCRUBBED]",
      clientSecret: "[SCRUBBED]",
      auth: "[SCRUBBED]",
      author: "Tolkien",
      keyword: "rings",
      sort_key: "date",
      max_tokens: 100,
      timespan: "1d",
    });
  });

  it("scrubs keys and keeps every value when scrubbed keys collide", () => {
    const { span, attributes } = scrubbedSpan();
    span.setAttribute("input", JSON.stringify({ "a@example.com": 1, "b@example.com": 2, "[SCRUBBED]": 3 }));

    expect(JSON.parse(attributes["input"] as string)).toEqual({
      "[SCRUBBED]_1": 1,
      "[SCRUBBED]_2": 2,
      "[SCRUBBED]": 3,
    });
  });

  it("scrubs card numbers stored as JSON numbers", () => {
    const { span, attributes } = scrubbedSpan();
    span.setAttribute("input", JSON.stringify({ card: 4111111111111111, count: 2 }));

    expect(JSON.parse(attributes["input"] as string)).toEqual({ card: "[SCRUBBED]", count: 2 });
  });

  it("keeps a JSON value byte for byte when nothing is scrubbed", () => {
    const { span, attributes } = scrubbedSpan();
    const value = '[ {"role": "user", "content": "caf\\u00e9"} ]';
    span.setAttribute("input", value);

    expect(attributes["input"]).toBe(value);
  });

  it("scrubs text that only looks like JSON as a plain string", () => {
    const { span, attributes } = scrubbedSpan();
    span.setAttribute("input", '[{"role":"user","content":"mail jane@example.com');

    expect(attributes["input"]).toBe('[{"role":"user","content":"mail [SCRUBBED]');
  });

  it("scrubs JSON nested too deep as a plain string", () => {
    const { span, attributes } = scrubbedSpan();
    const deep = "[".repeat(500) + '"jane@example.com"' + "]".repeat(500);
    span.setAttribute("input", deep);

    expect(attributes["input"]).toBe("[".repeat(500) + '"[SCRUBBED]"' + "]".repeat(500));
  });

  it("still scrubs a whole value by its attribute key", () => {
    const { span, attributes } = scrubbedSpan();
    span.setAttribute("http.request.header.authorization", '{"scheme":"Basic"}');

    expect(attributes["http.request.header.authorization"]).toBe("[SCRUBBED]");
  });
});
