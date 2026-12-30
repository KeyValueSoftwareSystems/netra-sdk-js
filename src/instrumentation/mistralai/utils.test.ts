/**
 * Mistral request capture: base64 images and documents inside message chunks
 * are recorded as `[image]` / `[file]` placeholders.
 */
import { Span } from "@opentelemetry/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setRequestAttributes } from "./utils";

function captureRequest(kwargs: Record<string, unknown>): Record<string, unknown> {
  const attributes: Record<string, unknown> = {};
  const span = {
    isRecording: () => true,
    setAttribute(key: string, value: unknown) {
      attributes[key] = value;
      return span;
    },
  } as unknown as Span;
  setRequestAttributes(span, { model: "mistral-test", ...kwargs }, "chat");
  return attributes;
}

describe("Mistral request capture", () => {
  beforeEach(() => {
    vi.stubEnv("TRACELOOP_TRACE_CONTENT", "true");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("replaces inline data URLs in message chunks with placeholders", () => {
    const messages = [
      {
        role: "user",
        content: [
          { type: "text", text: "Describe these" },
          { type: "image_url", imageUrl: "data:image/png;base64,iVBORw0KGgo" },
          { type: "document_url", documentUrl: "data:application/pdf;base64,JVBERi0x" },
          { type: "image_url", imageUrl: "https://example.com/cat.png" },
        ],
      },
    ];
    const attributes = captureRequest({ messages });

    const input = String(attributes["input"]);
    expect(input).toContain("[image]");
    expect(input).toContain("[file]");
    expect(input).toContain("https://example.com/cat.png");
    expect(input).not.toContain("base64");
    expect(messages[0].content[1]).toEqual({
      type: "image_url",
      imageUrl: "data:image/png;base64,iVBORw0KGgo",
    });
  });
});
