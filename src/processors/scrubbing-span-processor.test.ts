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
});
