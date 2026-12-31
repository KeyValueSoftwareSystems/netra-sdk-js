import { Tracer, Span, SpanKind, SpanStatusCode, context } from "@opentelemetry/api";
import { NetraLogger } from "../../netraLogger";
import { mergeToolCallDeltas } from "../message-builder";
import { setRequestAttributes, setResponseAttributes } from "./utils";
import {
  defineHidden,
  modelAsDict,
  isPromise,
  recordResponseEnd,
  shouldSuppressInstrumentation,
  isValidChoiceIndex,
} from "../utils";
import {
  isAsyncIterable,
  ResponseEnd,
  wrapPromise,
  wrapResponse,
} from "../../utils/response-handler";

type GroqRequestType = "chat";

const CHAT_SPAN_NAME = "groq.chat";
const STREAM_ENABLED_REQUESTS: GroqRequestType[] = ["chat"];

function recordSpanError(span: Span, error: unknown): void {
  NetraLogger.error("netra.instrumentation.groq:", error);
  span.setStatus({
    code: SpanStatusCode.ERROR,
    message: error instanceof Error ? error.message : String(error),
  });
  span.recordException(error as Error);
}

function groqWrapper(
  tracer: Tracer,
  spanName: string,
  requestType: GroqRequestType
) {
  return function wrapper<F extends (...args: any[]) => any>(
    wrapped: F,
    instance: unknown,
    args: Parameters<F>,
    kwargs: Record<string, unknown> & { stream?: boolean }
  ): unknown {
    if (shouldSuppressInstrumentation()) {
      const result = wrapped.call(instance, ...args);
      return isPromise(result) ? result.then((value) => value) : result;
    }

    const isStreaming = kwargs.stream === true;
    if (isStreaming && STREAM_ENABLED_REQUESTS.includes(requestType)) {
      // IMPORTANT: Pass the active context to inherit parent span
      const currentContext = context.active();
      const span = tracer.startSpan(
        spanName,
        {
          kind: SpanKind.CLIENT,
          attributes: { "llm.request.type": requestType },
        },
        currentContext
      );

      try {
        setRequestAttributes(span, kwargs, requestType);
        const startTime = Date.now();
        const response = wrapped.call(instance, ...args);
        if (isPromise(response) || isAsyncIterable(response)) {
          // Keep Groq's own APIPromise and stream objects; see wrapResponse.
          const collector = new AsyncStreamCollector(span, startTime, kwargs);
          return wrapResponse(response, {
            withContext: (fn) => fn(),
            onChunk: (chunk) => collector.processChunk(chunk),
            onError: (error) => recordSpanError(span, error),
            isComplete: () => collector.isComplete(),
            finalize: (end) => collector.finish(end),
          }, { deriveAPIPromise: true });
        } else {
          return new StreamingWrapper(span, response, startTime, kwargs);
        }
      } catch (error) {
        NetraLogger.error("netra.instrumentation.groq:", error);
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: error instanceof Error ? error.message : String(error),
        });
        span.recordException(error as Error);
        span.end();
        throw error;
      }
    } else {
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
              // wrapPromise keeps Groq's APIPromise (and its .withResponse(),
              // .asResponse() and ._thenUnwrap()) instead of a plain Promise.
              return wrapPromise(response, {
                withContext: (fn) => fn(),
                onSuccess: (value) => {
                  setResponseAttributes(span, modelAsDict(value));
                  span.setAttribute(
                    "llm.response.duration",
                    (Date.now() - startTime) / 1000
                  );
                  span.setStatus({ code: SpanStatusCode.OK });
                },
                onError: (error) => recordSpanError(span, error),
                finalize: () => span.end(),
              }, { deriveAPIPromise: true });
            } else {
              const endTime = Date.now();
              const responseDict = modelAsDict(response);
              setResponseAttributes(span, responseDict);
              span.setAttribute(
                "llm.response.duration",
                (endTime - startTime) / 1000
              );
              span.setStatus({ code: SpanStatusCode.OK });
              span.end();
              return response;
            }
          } catch (error) {
            NetraLogger.error("netra.instrumentation.groq:", error);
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
    }
  };
}

export const chatWrapper = (tracer: Tracer) =>
  groqWrapper(tracer, CHAT_SPAN_NAME, "chat");

export class StreamingWrapper implements Iterable<unknown>, Iterator<unknown> {
  private iterator: Iterator<unknown> | null = null;
  private completeResponse: Record<string, any> = { choices: [], model: "" };
  // Assigned via defineHidden in constructor (non-enumerable to avoid circular JSON)
  private span!: Span;
  private response!: any;
  private startTime!: number;
  private requestKwargs!: Record<string, any>;

  constructor(span: Span, response: any, startTime: number, requestKwargs: Record<string, any>) {
    defineHidden(this, "span", span);
    defineHidden(this, "response", response);
    defineHidden(this, "startTime", startTime);
    defineHidden(this, "requestKwargs", requestKwargs);
  }

  toJSON() {
    return this.completeResponse;
  }

  [Symbol.iterator](): Iterator<unknown> {
    return this;
  }

  next(): IteratorResult<unknown> {
    try {
      const isObject = this.response && typeof this.response === "object";
      if (!isObject) {
        throw new Error("Response is not an iterable");
      }

      if (!this.iterator) {
        if (typeof this.response[Symbol.iterator] === "function") {
          this.iterator = this.response[Symbol.iterator]();
        } else if (
          typeof (this.response as Iterator<unknown>).next === "function"
        ) {
          this.iterator = this.response as Iterator<unknown>;
        } else {
          throw new Error("Response is not an iterable");
        }
      }

      if (!this.iterator) {
        throw new Error("Iterator not initialized");
      }

      const result = this.iterator.next();
      if (result.done) {
        this.finalizeSpan(SpanStatusCode.OK);
        return result;
      }

      this.processChunk(result.value);
      return result;
    } catch (error) {
      this.finalizeSpan(SpanStatusCode.ERROR);
      throw error;
    }
  }

  private processChunk(chunk: any): void {
    const chunkDict =
      typeof chunk?.toDict === "function" ? chunk.toDict() : chunk;
    const choices = this.completeResponse.choices as any[];

    if (chunkDict.model) this.completeResponse.model = chunkDict.model;

    const chunkChoices = chunkDict.choices || [];
    if (Array.isArray(chunkChoices)) {
      chunkChoices.forEach((choice: any) => {
        const index = Number(choice.index || 0);
        if (!isValidChoiceIndex(index)) return;
        this.ensureChoice(index);

        const delta = choice.delta || {};
        if (delta?.content || delta?.tool_calls) {
          if (!choices[index].message) {
            choices[index].message = { role: "assistant", content: "" };
          }
          if (delta.content) {
            choices[index].message.content += String(delta.content);
          }
          mergeToolCallDeltas(choices[index].message, delta.tool_calls);
        }

        if (choice.finish_reason) {
          choices[index].finish_reason = choice.finish_reason;
        }
      });
    }

    const usage = chunkDict.usage ?? chunkDict.x_groq?.usage;
    if (usage) this.completeResponse.usage = usage;

    if (chunkDict.response?.status === "completed") {
      const outputs = chunkDict.response.output || [];
      outputs.forEach((output: any) => {
        const content = output.content || [];
        content.forEach((item: any) => {
          choices.push({
            message: { role: "assistant", content: item.text || "" },
          });
        });
      });
      this.completeResponse.usage = chunkDict.response.usage || {};
    }

    // Per-chunk events only in debug mode, as for Anthropic and google-genai:
    // past the event limit each one still allocates and shifts (JS-PERF-014).
    if (NetraLogger.isDebugMode()) {
      this.span.addEvent("llm.content.completion.chunk");
    }
  }

  private ensureChoice(index: number): void {
    const choices = this.completeResponse.choices as any[];
    const isChat = !!this.requestKwargs?.messages;
    while (choices.length <= index) {
      choices.push(
        isChat ? { message: { role: "assistant", content: "" } } : { text: "" }
      );
    }
  }

  private finalizeSpan(code: SpanStatusCode): void {
    const duration = (Date.now() - this.startTime) / 1000;
    this.span.setAttribute("llm.response.duration", duration);
    this.span.setStatus({ code });
    this.span.end();
  }
}

/**
 * Accumulates the chunks of an async stream. The stream itself is wrapped with
 * `wrapAsyncIterable`, so the caller keeps Groq's own stream object
 * (`controller`, `tee()`, `toReadableStream()`), and `break` ends the span.
 */
class AsyncStreamCollector {
  private completeResponse: Record<string, unknown> = {
    choices: [],
    model: "",
  };

  constructor(
    private span: Span,
    private startTime: number,
    private requestKwargs: Record<string, any>
  ) {}

  processChunk(chunk: any): void {
    const chunkDict = modelAsDict(chunk);
    const choices = this.completeResponse.choices as Array<
      Record<string, unknown>
    >;
    if (chunkDict.model) {
      this.completeResponse.model = chunkDict.model;
    }

    const chunkChoices = (chunkDict.choices || []) as Array<
      Record<string, unknown>
    >;

    // Completion API
    if (Array.isArray(chunkChoices)) {
      chunkChoices.forEach((choice: any) => {
        const index = Number(choice.index || 0);
        if (!isValidChoiceIndex(index)) return;
        this.ensureChoice(index);
        const delta = (choice.delta || {}) as Record<string, unknown>;
        if (typeof delta === "object" && (delta.content || delta.tool_calls)) {
          const choiceEntry = choices[index];
          if (!choiceEntry.message) {
            choiceEntry.message = { role: "assistant", content: "" };
          }
          const message = choiceEntry.message as Record<string, unknown>;
          if (delta.content) {
            message.content = String(message.content || "") + String(delta.content);
          }
          mergeToolCallDeltas(message, delta.tool_calls);
        }

        if (choice.finish_reason) {
          choices[index].finish_reason = choice.finish_reason;
        }
      });
    }

    const usage = chunkDict.usage ?? (chunkDict.x_groq as { usage?: unknown } | undefined)?.usage;
    if (usage) this.completeResponse.usage = usage;

    // Response API
    if ((chunkDict.response as any)?.status === "completed") {
      const response = chunkDict.response as Record<string, unknown>;
      const responseOutput = (response.output || []) as Array<
        Record<string, unknown>
      >;
      responseOutput.forEach((output: any) => {
        const content = output.content as Array<Record<string, unknown>>;
        if (content) {
          for (const contentItem of content) {
            const assistantText = contentItem.text || "";
            // Append to choices array instead of replacing
            (
              this.completeResponse.choices as Array<Record<string, unknown>>
            ).push({
              message: { role: "assistant", content: assistantText },
            });
          }
        }
        const usage = response.usage || {};
        this.completeResponse.usage = usage;
      });
    }
    // Per-chunk events only in debug mode, as for Anthropic and google-genai:
    // past the event limit each one still allocates and shifts (JS-PERF-014).
    if (NetraLogger.isDebugMode()) {
      this.span.addEvent("llm.content.completion.chunk");
    }
  }

  private ensureChoice(index: number): void {
    const choices = this.completeResponse.choices as any[];
    const isChat = !!this.requestKwargs?.messages;
    while (choices.length <= index) {
      choices.push(
        isChat ? { message: { role: "assistant", content: "" } } : { text: "" }
      );
    }
  }

  isComplete(): boolean {
    return (this.completeResponse.choices as Array<Record<string, unknown>>).some((choice) => choice.finish_reason);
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
