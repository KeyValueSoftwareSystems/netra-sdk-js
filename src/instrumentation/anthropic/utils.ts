import { Span, SpanStatusCode } from "@opentelemetry/api";
import { NetraLogger } from "../../netraLogger";
import {
  isDict,
  setRequestAttributes as setBaseRequestAttributes,
  setResponseAttributes as setBaseResponseAttributes,
} from "../utils";

/**
 * Accumulate a single Anthropic SSE chunk into `completeResponse`.
 * Safe against malformed events — all field access is guarded.
 */
export function processStreamChunk(
  completeResponse: Record<string, any>,
  chunk: any,
  span: Span,
): void {
  try {
    switch (chunk.type) {
      case "message_start": {
        if (chunk.message?.model) {
          completeResponse.model = chunk.message.model;
        }
        if (chunk.message?.usage) {
          completeResponse.usage = chunk.message.usage;
        }
        break;
      }

      case "content_block_start": {
        if (!completeResponse.content) {
          completeResponse.content = [];
        }
        const block = chunk.content_block;
        if (!block) break;
        if (block.type === "tool_use") {
          completeResponse.content.push({
            type: "tool_use",
            id: block.id,
            name: block.name,
            input: "",
          });
        } else {
          completeResponse.content.push({
            type: block.type,
            text: "",
          });
        }
        break;
      }

      case "content_block_delta": {
        if (
          !completeResponse.content ||
          completeResponse.content.length === 0
        ) {
          completeResponse.content = [{ type: "text", text: "" }];
        }
        const targetIndex =
          chunk.index ?? completeResponse.content.length - 1;
        const targetBlock = completeResponse.content[targetIndex];
        if (!targetBlock) break;

        if (
          chunk.delta?.type === "input_json_delta" &&
          targetBlock.type === "tool_use"
        ) {
          targetBlock.input += chunk.delta.partial_json ?? "";
        } else if (chunk.delta?.text) {
          targetBlock.text += chunk.delta.text;
        }
        break;
      }

      case "content_block_stop": {
        const blocks = completeResponse.content;
        if (blocks && blocks.length > 0) {
          const finishedBlock = blocks[blocks.length - 1];
          if (
            finishedBlock?.type === "tool_use" &&
            typeof finishedBlock.input === "string"
          ) {
            try {
              finishedBlock.input = JSON.parse(finishedBlock.input);
            } catch {
              NetraLogger.warn(
                "netra.instrumentation.anthropic: Failed to parse tool use input",
              );
            }
          }
        }
        break;
      }

      case "message_delta": {
        if (chunk.delta?.stop_reason) {
          completeResponse.stop_reason = chunk.delta.stop_reason;
        }
        const usageData = chunk.usage ?? chunk.delta?.usage;
        if (usageData) {
          // A null counter means "not reported here", so message_start's stays.
          const reported = Object.entries(usageData).filter(
            ([, count]) => count !== null,
          );
          completeResponse.usage = {
            ...(completeResponse.usage ?? {}),
            ...Object.fromEntries(reported),
          };
        }
        break;
      }

      case "message_stop": {
        if (chunk.usage) {
          completeResponse.usage = {
            ...(completeResponse.usage ?? {}),
            ...chunk.usage,
          };
        }
        break;
      }
    }

    if (NetraLogger.isDebugMode()) {
      span.addEvent("llm.content.completion.chunk", {
        "chunk.type": chunk.type,
      });
    }
  } catch (e) {
    NetraLogger.error(
      "netra.instrumentation.anthropic: processStreamChunk error",
      e,
    );
  }
}

/**
 * Close out a streaming span: set response attributes, record duration, and end.
 */
export function finalizeStreamSpan(
  span: Span,
  completeResponse: Record<string, any>,
  startTime: number,
  code: SpanStatusCode,
): void {
  try {
    const endTime = Date.now();

    setResponseAttributes(span, {
      model: completeResponse.model,
      content: completeResponse.content,
      usage: completeResponse.usage,
      stop_reason: completeResponse.stop_reason,
    });

    span.setAttribute("llm.response.duration", (endTime - startTime) / 1000);
    span.setStatus({ code });
  } catch (e) {
    NetraLogger.error(
      "netra.instrumentation.anthropic: finalizeStreamSpan error",
      e,
    );
  } finally {
    span.end();
  }
}

export function setRequestAttributes(
  span: Span,
  kwargs: Record<string, unknown>,
  requestType: string,
): void {
  try {
    if (!span.isRecording()) {
      NetraLogger.log("Span is not recording");
      return;
    }
    setBaseRequestAttributes(span, kwargs, requestType, "anthropic");
  } catch (e) {
    NetraLogger.error(
      "netra.instrumentation.anthropic: setRequestAttributes error",
      e,
    );
  }
}

/**
 * Anthropic's `input_tokens` leaves out cached tokens, while
 * `gen_ai.usage.prompt_tokens` includes them: the backend subtracts the cache
 * counts from it. Returns a copy of `usage` with them added to `input_tokens`.
 */
function includeCachedInputTokens(usage: unknown): unknown {
  if (!isDict(usage) || typeof usage.input_tokens !== "number") return usage;
  return {
    ...usage,
    input_tokens:
      usage.input_tokens +
      (Number(usage.cache_read_input_tokens) || 0) +
      (Number(usage.cache_creation_input_tokens) || 0),
  };
}

export function setResponseAttributes(
  span: Span,
  response: Record<string, unknown>,
): void {
  try {
    if (!span.isRecording()) {
      NetraLogger.log("Span is not recording");
      return;
    }
    if (response?.type === "message_batch") {
      span.setAttribute("status", response?.processing_status as string);
    }
    setBaseResponseAttributes(span, {
      ...response,
      usage: includeCachedInputTokens(response?.usage),
    });
  } catch (e) {
    NetraLogger.error(
      "netra.instrumentation.anthropic: setResponseAttributes error",
      e,
    );
  }
}
