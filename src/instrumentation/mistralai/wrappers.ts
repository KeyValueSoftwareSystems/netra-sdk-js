/**
 * Wrapper functions for MistralAI instrumentation
 */

import {
  Span,
  SpanKind,
  SpanStatusCode,
  Tracer,
  context,
} from "@opentelemetry/api";
import { NetraLogger } from "../../netraLogger";
import { defineHidden, isDict, isPromise, isValidChoiceIndex, recordResponseEnd } from "../utils";
import { mergeToolCallDeltas } from "../message-builder";
import {
  isAsyncIterable,
  ResponseEnd,
  wrapResponse,
} from "../../utils/response-handler";
import {
  modelAsDict,
  setRequestAttributes,
  setResponseAttributes,
  shouldSuppressInstrumentation,
} from "./utils";

// Span names
const CHAT_SPAN_NAME = "mistralai.chat";
const EMBEDDING_SPAN_NAME = "mistralai.embedding";
const FIM_SPAN_NAME = "mistralai.fim";
const AGENTS_SPAN_NAME = "mistralai.agents";
// Align with OpenAI/Groq: streaming uses same span name
const CHAT_STREAM_SPAN_NAME = CHAT_SPAN_NAME;
const FIM_STREAM_SPAN_NAME = FIM_SPAN_NAME;
const AGENTS_STREAM_SPAN_NAME = AGENTS_SPAN_NAME;

type MistralRequestType = "chat" | "embedding" | "fim" | "agent";

/** A streamed delta's text; content chunks (Magistral) add only the text of their text chunks. */
function deltaText(content: unknown): string {
  if (!Array.isArray(content)) return String(content || "");
  return content
    .filter((chunk) => isDict(chunk) && chunk.type === "text" && typeof chunk.text === "string")
    .map((chunk) => chunk.text as string)
    .join("");
}

function recordSpanError(span: Span, error: unknown): void {
  NetraLogger.error("netra.instrumentation.mistralai:", error);
  span.setStatus({
    code: SpanStatusCode.ERROR,
    message: error instanceof Error ? error.message : String(error),
  });
  span.recordException(error as Error);
}

function mistralWrapper(
  tracer: Tracer,
  spanName: string,
  requestType: MistralRequestType
) {
  return function wrapper<F extends (...args: any[]) => any>(
    wrapped: F,
    instance: unknown,
    args: Parameters<F>,
    kwargs: Record<string, unknown>
  ): unknown {
    if (shouldSuppressInstrumentation()) {
      const result = wrapped.call(instance, ...args);
      return isPromise(result) ? result.then((value) => value) : result;
    }

    return tracer.startActiveSpan(
      spanName,
      {
        kind: SpanKind.CLIENT,
        attributes: { "llm.request.type": requestType },
      },
      (span: Span) => {
        try {
          setRequestAttributes(span, kwargs, requestType);
          const startTime = Date.now();
          const response = wrapped.call(instance, ...args);
          if (isPromise(response)) {
            return (async () => {
              try {
                const value = await response;
                const endTime = Date.now();
                setResponseAttributes(span, modelAsDict(value));
                span.setAttribute(
                  "llm.response.duration",
                  (endTime - startTime) / 1000
                );
                span.setStatus({ code: SpanStatusCode.OK });
                span.end();
                return value;
              } catch (error) {
                NetraLogger.error("netra.instrumentation.mistralai:", error);
                span.setStatus({
                  code: SpanStatusCode.ERROR,
                  message:
                    error instanceof Error ? error.message : String(error),
                });
                span.recordException(error as Error);
                span.end();
                throw error;
              }
            })();
          }

          const endTime = Date.now();
          setResponseAttributes(span, modelAsDict(response));
          span.setAttribute(
            "llm.response.duration",
            (endTime - startTime) / 1000
          );
          span.setStatus({ code: SpanStatusCode.OK });
          span.end();
          return response;
        } catch (error) {
          NetraLogger.error("netra.instrumentation.mistralai:", error);
          span.setStatus({
            code: SpanStatusCode.ERROR,
            message: error instanceof Error ? error.message : String(error),
          });
          span.recordException(error as Error);
          span.end();
          throw error;
        }
      }
    );
  };
}

/** The signal in Mistral's request options, `{ signal }` or `{ fetchOptions: { signal } }`. */
function requestSignal(args: unknown[]): AbortSignal | undefined {
  const options = args[1] as { signal?: AbortSignal; fetchOptions?: { signal?: AbortSignal } } | undefined;
  return options?.signal ?? options?.fetchOptions?.signal;
}

function mistralStreamWrapper(
  tracer: Tracer,
  spanName: string,
  requestType: MistralRequestType
) {
  return function wrapper<F extends (...args: any[]) => any>(
    wrapped: F,
    instance: unknown,
    args: Parameters<F>,
    kwargs: Record<string, unknown>
  ): unknown {
    if (shouldSuppressInstrumentation()) {
      const result = wrapped.call(instance, ...args);
      return isPromise(result) ? result.then((value) => value) : result;
    }

    // IMPORTANT: Pass the active context to inherit parent span
    const currentContext = context.active();
    const span = tracer.startSpan(
      spanName,
      {
        kind: SpanKind.CLIENT,
        attributes: {
          "llm.request.type": requestType,
          "llm.request.stream": true,
        },
      },
      currentContext
    );

    try {
      // Force stream=true for attribution
      setRequestAttributes(span, { ...kwargs, stream: true }, requestType);
      const startTime = Date.now();
      const response = wrapped.call(instance, ...args);
      if (isPromise(response) || isAsyncIterable(response)) {
        // Keep Mistral's own stream object (a ReadableStream); see wrapResponse.
        const collector = new AsyncStreamCollector(span, startTime, kwargs);
        return wrapResponse(response, {
          withContext: (fn) => fn(),
          onChunk: (chunk) => collector.processChunk(chunk),
          onError: (error) => recordSpanError(span, error),
          isComplete: () => collector.isComplete(),
          signal: requestSignal(args),
          finalize: (end) => collector.finish(end),
        });
      }
      return new StreamingWrapper(span, response, startTime, kwargs);
    } catch (error) {
      NetraLogger.error("netra.instrumentation.mistralai:", error);
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: error instanceof Error ? error.message : String(error),
      });
      span.recordException(error as Error);
      span.end();
      throw error;
    }
  };
}

/**
 * Wrapper factory for chat completions
 */
export const chatWrapper = (tracer: Tracer) =>
  mistralWrapper(tracer, CHAT_SPAN_NAME, "chat");

/**
 * Wrapper factory for chat stream
 */
export const chatStreamWrapper = (tracer: Tracer) =>
  mistralStreamWrapper(tracer, CHAT_STREAM_SPAN_NAME, "chat");

/**
 * Wrapper factory for embeddings
 */
export const embeddingsWrapper = (tracer: Tracer) =>
  mistralWrapper(tracer, EMBEDDING_SPAN_NAME, "embedding");

/**
 * Wrapper factory for FIM completions
 */
export const fimWrapper = (tracer: Tracer) =>
  mistralWrapper(tracer, FIM_SPAN_NAME, "fim");

/**
 * Wrapper factory for FIM stream
 */
export const fimStreamWrapper = (tracer: Tracer) =>
  mistralStreamWrapper(tracer, FIM_STREAM_SPAN_NAME, "fim");

/**
 * Wrapper factory for agents completions
 */
export const agentsWrapper = (tracer: Tracer) =>
  mistralWrapper(tracer, AGENTS_SPAN_NAME, "agent");

/**
 * Wrapper factory for agents stream
 */
export const agentsStreamWrapper = (tracer: Tracer) =>
  mistralStreamWrapper(tracer, AGENTS_STREAM_SPAN_NAME, "agent");

/**
 * Wrapper for streaming responses when the SDK returns a sync Iterable/Iterator.
 * (Matches the newer OpenAI/Groq wrapper behavior.)
 */
export class StreamingWrapper implements Iterable<unknown>, Iterator<unknown> {
  private iterator: Iterator<unknown> | null = null;
  private completeResponse: Record<string, unknown> = {
    choices: [],
    model: "",
  };
  // Assigned via defineHidden in constructor (non-enumerable to avoid circular JSON)
  private span!: Span;
  private response!: unknown;
  private startTime!: number;
  private requestKwargs!: Record<string, unknown>;

  constructor(span: Span, response: unknown, startTime: number, requestKwargs: Record<string, unknown>) {
    defineHidden(this, "span", span);
    defineHidden(this, "response", response);
    defineHidden(this, "startTime", startTime);
    defineHidden(this, "requestKwargs", requestKwargs);
  }

  toJSON() {
    return this.completeResponse;
  }

  private isChat(): boolean {
    return (
      typeof this.requestKwargs === "object" &&
      this.requestKwargs !== null &&
      "messages" in this.requestKwargs
    );
  }

  private ensureChoice(index: number): void {
    const choices = this.completeResponse.choices as Array<
      Record<string, unknown>
    >;
    while (choices.length <= index) {
      if (this.isChat()) {
        choices.push({ message: { role: "assistant", content: "" } });
      } else {
        choices.push({ text: "" });
      }
    }
  }

  [Symbol.iterator](): Iterator<unknown> {
    return this;
  }

  next(): IteratorResult<unknown> {
    try {
      if (!this.iterator) {
        const isObject = this.response && typeof this.response === "object";
        if (!isObject) throw new Error("Response is not an iterable");

        if (typeof (this.response as any)[Symbol.iterator] === "function") {
          this.iterator = (this.response as Iterable<unknown>)[
            Symbol.iterator
          ]();
        } else if (
          typeof (this.response as Iterator<unknown>).next === "function"
        ) {
          this.iterator = this.response as Iterator<unknown>;
        } else {
          throw new Error("Response is not an iterable");
        }
      }

      if (!this.iterator) throw new Error("Iterator not initialized");

      const result = this.iterator.next();
      if (result.done) {
        this.finalizeSpan();
        return result;
      }
      this.processChunk(result.value);
      return result;
    } catch (error) {
      this.finalizeSpan(error);
      throw error;
    }
  }

  private processChunk(chunk: unknown): void {
    const chunkDict = modelAsDict(chunk);
    const choices = this.completeResponse.choices as Array<
      Record<string, unknown>
    >;

    if (chunkDict.model) {
      this.completeResponse.model = chunkDict.model;
    }

    // Handle CompletionEvent structure from MistralAI
    const data = chunkDict.data as Record<string, unknown> | undefined;
    if (data) {
      if (data.model) {
        this.completeResponse.model = data.model;
      }

      const dataChoices = (data.choices || []) as Array<
        Record<string, unknown>
      >;
      if (Array.isArray(dataChoices)) {
        for (const choice of dataChoices) {
          const index = Number(choice.index || 0);
          if (!isValidChoiceIndex(index)) continue;
          this.ensureChoice(index);

          const delta = (choice.delta || {}) as Record<string, unknown>;
          const toolCalls = delta.toolCalls ?? delta.tool_calls;
          if (typeof delta === "object" && (delta.content || toolCalls)) {
            const contentPiece = deltaText(delta.content);
            const choiceEntry = choices[index];
            if (this.isChat()) {
              if (!choiceEntry.message) {
                choiceEntry.message = { role: "assistant", content: "" };
              }
              const message = choiceEntry.message as Record<string, unknown>;
              message.content = String(message.content || "") + contentPiece;
              mergeToolCallDeltas(message, toolCalls);
            } else {
              choiceEntry.text = String(choiceEntry.text || "") + contentPiece;
            }
          }

          if (choice.finishReason) {
            choices[index].finishReason = choice.finishReason;
          }
        }
      }

      if (data.usage && typeof data.usage === "object") {
        this.completeResponse.usage = data.usage;
      }
    }

    // Also handle direct choices (for backwards compatibility)
    const chunkChoices = (chunkDict.choices || []) as Array<
      Record<string, unknown>
    >;
    if (Array.isArray(chunkChoices) && chunkChoices.length > 0) {
      for (const choice of chunkChoices) {
        const index = Number(choice.index || 0);
        if (!isValidChoiceIndex(index)) continue;
        this.ensureChoice(index);

        const delta = (choice.delta || {}) as Record<string, unknown>;
        const toolCalls = delta.toolCalls ?? delta.tool_calls;
        if (typeof delta === "object" && (delta.content || toolCalls)) {
          const contentPiece = deltaText(delta.content);
          const choiceEntry = choices[index];
          if (this.isChat()) {
            if (!choiceEntry.message) {
              choiceEntry.message = { role: "assistant", content: "" };
            }
            const message = choiceEntry.message as Record<string, unknown>;
            message.content = String(message.content || "") + contentPiece;
            mergeToolCallDeltas(message, toolCalls);
          } else {
            choiceEntry.text = String(choiceEntry.text || "") + contentPiece;
          }
        }

        if (choice.finishReason) {
          choices[index].finishReason = choice.finishReason;
        }
      }
    }

    if (chunkDict.usage && typeof chunkDict.usage === "object") {
      this.completeResponse.usage = chunkDict.usage;
    }

    // Per-chunk events only in debug mode, as for Anthropic and google-genai:
    // past the event limit each one still allocates and shifts (JS-PERF-014).
    if (NetraLogger.isDebugMode()) {
      this.span.addEvent("llm.content.completion.chunk");
    }
  }

  private finalizeSpan(error?: unknown): void {
    const endTime = Date.now();
    const duration = (endTime - this.startTime) / 1000;
    setResponseAttributes(this.span, this.completeResponse);
    this.span.setAttribute("llm.response.duration", duration);
    if (error) {
      this.span.setStatus({
        code: SpanStatusCode.ERROR,
        message: error instanceof Error ? error.message : String(error),
      });
      try {
        this.span.recordException(error as Error);
      } catch {
        // Ignore
      }
    } else {
      this.span.setStatus({ code: SpanStatusCode.OK });
    }
    this.span.end();
  }
}

/**
 * Accumulates the chunks of an async stream. The stream itself is wrapped with
 * `wrapAsyncIterable`, so the caller keeps Mistral's own stream object (a
 * ReadableStream with getReader(), cancel(), tee()), and `break` ends the span.
 */
class AsyncStreamCollector {
  private completeResponse: Record<string, unknown> = {
    choices: [],
    model: "",
  };

  constructor(
    private span: Span,
    private startTime: number,
    private requestKwargs: Record<string, unknown>
  ) {}

  private isChat(): boolean {
    return (
      typeof this.requestKwargs === "object" &&
      this.requestKwargs !== null &&
      "messages" in this.requestKwargs
    );
  }

  private ensureChoice(index: number): void {
    const choices = this.completeResponse.choices as Array<
      Record<string, unknown>
    >;
    while (choices.length <= index) {
      if (this.isChat()) {
        choices.push({ message: { role: "assistant", content: "" } });
      } else {
        choices.push({ text: "" });
      }
    }
  }

  processChunk(chunk: unknown): void {
    const chunkDict = modelAsDict(chunk);
    const choices = this.completeResponse.choices as Array<
      Record<string, unknown>
    >;

    if (chunkDict.model) {
      this.completeResponse.model = chunkDict.model;
    }

    // Handle CompletionEvent structure from MistralAI
    const data = chunkDict.data as Record<string, unknown> | undefined;
    if (data) {
      if (data.model) {
        this.completeResponse.model = data.model;
      }

      const dataChoices = (data.choices || []) as Array<
        Record<string, unknown>
      >;
      if (Array.isArray(dataChoices)) {
        for (const choice of dataChoices) {
          const index = Number(choice.index || 0);
          if (!isValidChoiceIndex(index)) continue;
          this.ensureChoice(index);

          const delta = (choice.delta || {}) as Record<string, unknown>;
          const toolCalls = delta.toolCalls ?? delta.tool_calls;
          if (typeof delta === "object" && (delta.content || toolCalls)) {
            const contentPiece = deltaText(delta.content);
            const choiceEntry = choices[index];
            if (this.isChat()) {
              if (!choiceEntry.message) {
                choiceEntry.message = { role: "assistant", content: "" };
              }
              const message = choiceEntry.message as Record<string, unknown>;
              message.content = String(message.content || "") + contentPiece;
              mergeToolCallDeltas(message, toolCalls);
            } else {
              choiceEntry.text = String(choiceEntry.text || "") + contentPiece;
            }
          }

          if (choice.finishReason) {
            choices[index].finishReason = choice.finishReason;
          }
        }
      }

      if (data.usage && typeof data.usage === "object") {
        this.completeResponse.usage = data.usage;
      }
    }

    // Also handle direct choices (for backwards compatibility)
    const chunkChoices = (chunkDict.choices || []) as Array<
      Record<string, unknown>
    >;
    if (Array.isArray(chunkChoices) && chunkChoices.length > 0) {
      for (const choice of chunkChoices) {
        const index = Number(choice.index || 0);
        if (!isValidChoiceIndex(index)) continue;
        this.ensureChoice(index);

        const delta = (choice.delta || {}) as Record<string, unknown>;
        const toolCalls = delta.toolCalls ?? delta.tool_calls;
        if (typeof delta === "object" && (delta.content || toolCalls)) {
          const contentPiece = deltaText(delta.content);
          const choiceEntry = choices[index];
          if (this.isChat()) {
            if (!choiceEntry.message) {
              choiceEntry.message = { role: "assistant", content: "" };
            }
            const message = choiceEntry.message as Record<string, unknown>;
            message.content = String(message.content || "") + contentPiece;
            mergeToolCallDeltas(message, toolCalls);
          } else {
            choiceEntry.text = String(choiceEntry.text || "") + contentPiece;
          }
        }

        if (choice.finishReason) {
          choices[index].finishReason = choice.finishReason;
        }
      }
    }

    if (chunkDict.usage && typeof chunkDict.usage === "object") {
      this.completeResponse.usage = chunkDict.usage;
    }

    // Per-chunk events only in debug mode, as for Anthropic and google-genai:
    // past the event limit each one still allocates and shifts (JS-PERF-014).
    if (NetraLogger.isDebugMode()) {
      this.span.addEvent("llm.content.completion.chunk");
    }
  }

  isComplete(): boolean {
    return (this.completeResponse.choices as Array<Record<string, unknown>>).some((choice) => choice.finishReason);
  }

  finish(end: ResponseEnd): void {
    const endTime = Date.now();
    const duration = (endTime - this.startTime) / 1000;
    setResponseAttributes(this.span, this.completeResponse);
    this.span.setAttribute("llm.response.duration", duration);
    recordResponseEnd(this.span, end);
    this.span.end();
  }
}
