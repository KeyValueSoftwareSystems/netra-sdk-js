import {
  Span,
  SpanKind,
  SpanStatusCode,
  Tracer,
  context,
} from "@opentelemetry/api";
import { NetraLogger } from "../../netraLogger";
import {
  isAsyncIterable,
  ResponseCallbacks,
  ResponseEnd,
  wrapAsyncIterable,
} from "../../utils/response-handler";
import {
  isPromise,
  modelAsDict,
  recordResponseEnd,
  shouldSuppressInstrumentation,
} from "../utils";
import { extractModelName, setRequestAttributes, setResponseAttributes } from "./utils";

type GoogleGenerativeAIRequestType = "chat" | "embedding";

const LOG_PREFIX = "netra.instrumentation.google_generative_ai";
const CHAT_SPAN_NAME = "google_generative_ai.chat";
const EMBEDDING_SPAN_NAME = "google_generative_ai.embedding";

/**
 * Build kwargs from the calling context (`this`).
 *
 * `this` is either a GenerativeModel (for generateContent/embedContent)
 * or a ChatSession (for sendMessage/sendMessageStream).
 *
 * GenerativeModel stores config directly: this.generationConfig, this.tools, ...
 * ChatSession stores config inside this.params: this.params.generationConfig, ...
 * Both have this.model.
 */
function buildKwargs(instance: Record<string, unknown>): Record<string, unknown> {
  const kwargs: Record<string, unknown> = {};
  const params = instance.params as Record<string, unknown> | undefined;

  const modelName = instance.model as string | undefined;
  if (modelName) {
    kwargs.model = extractModelName(modelName);
  }

  const systemInstruction = instance.systemInstruction ?? params?.systemInstruction;
  if (systemInstruction) kwargs.systemInstruction = systemInstruction;

  const history = (instance as any)._history ?? instance.history;
  if (history) kwargs.history = history;

  const generationConfig = instance.generationConfig ?? params?.generationConfig;
  if (generationConfig) kwargs.generationConfig = generationConfig;

  const safetySettings = instance.safetySettings ?? params?.safetySettings;
  if (safetySettings) kwargs.safetySettings = safetySettings;

  const tools = instance.tools ?? params?.tools;
  if (tools) kwargs.tools = tools;

  const toolConfig = instance.toolConfig ?? params?.toolConfig;
  if (toolConfig) kwargs.toolConfig = toolConfig;

  return kwargs;
}

function googleGenerativeAIWrapper(
  tracer: Tracer,
  spanName: string,
  requestType: GoogleGenerativeAIRequestType,
) {
  return function wrapper<F extends (...args: any[]) => any>(original: F): F {
    return function (this: unknown, ...args: Parameters<F>): any {
      if (shouldSuppressInstrumentation()) {
        return original.apply(this, args);
      }

      const modelInstance = this as Record<string, unknown>;
      const kwargs = buildKwargs(modelInstance);

      const currentContext = context.active();
      return tracer.startActiveSpan(
        spanName,
        {
          kind: SpanKind.CLIENT,
          attributes: { "llm.request.type": requestType },
        },
        currentContext,
        (span: Span) => {
          try {
            try {
              setRequestAttributes(span, kwargs, requestType, args[0]);
            } catch (e) {
              NetraLogger.error(`${LOG_PREFIX}:`, e);
            }
            const startTime = Date.now();
            const response = original.apply(this, args);

            if (isPromise(response)) {
              return (async () => {
                try {
                  const value = await response;
                  try {
                    const endTime = Date.now();
                    const responseDict = modelAsDict(value);
                    setResponseAttributes(span, responseDict);
                    const duration = (endTime - startTime) / 1000;
                    span.setAttribute("llm.response.duration", duration);
                    if (requestType !== "embedding") {
                      span.setAttribute(
                        "gen_ai.performance.time_to_first_token",
                        duration,
                      );
                    }
                  } catch (e) {
                    NetraLogger.error(`${LOG_PREFIX}:`, e);
                  }
                  span.setStatus({ code: SpanStatusCode.OK });
                  span.end();
                  return value;
                } catch (error) {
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
            } else {
              try {
                const endTime = Date.now();
                const responseDict = modelAsDict(response);
                setResponseAttributes(span, responseDict);
                span.setAttribute(
                  "llm.response.duration",
                  (endTime - startTime) / 1000,
                );
              } catch (e) {
                NetraLogger.error(`${LOG_PREFIX}:`, e);
              }
              span.setStatus({ code: SpanStatusCode.OK });
              span.end();
              return response;
            }
          } catch (error) {
            span.setStatus({
              code: SpanStatusCode.ERROR,
              message: error instanceof Error ? error.message : String(error),
            });
            span.recordException(error as Error);
            span.end();
            throw error;
          }
        },
      );
    } as unknown as F;
  };
}

interface StreamResult {
  stream: AsyncIterable<unknown>;
  /** The complete response. Resolves when the SDK has received all of it. */
  response?: Promise<unknown>;
}

function recordResponse(span: Span, response: unknown, startTime: number): void {
  try {
    setResponseAttributes(span, modelAsDict(response));
    span.setAttribute("llm.response.duration", (Date.now() - startTime) / 1000);
  } catch (e) {
    NetraLogger.error(`${LOG_PREFIX}:`, e);
  }
}

/**
 * The result with an observed `stream` and `response`. The app may read either
 * one, so the span ends with the first that is complete.
 */
function wrapStreamResult(
  span: Span,
  result: StreamResult,
  startTime: number,
  callbacks: ResponseCallbacks,
): StreamResult {
  // Joined chunks, for a stream that ends early and has no complete response.
  const received: { text: string; candidate: Record<string, unknown>; usageMetadata?: unknown } = { text: "", candidate: {} };
  let complete: unknown;
  let ended = false;
  const finish = (end: ResponseEnd) => {
    if (ended) return;
    ended = true;
    const { text, candidate, usageMetadata } = received;
    recordResponse(
      span,
      complete ?? { candidates: [{ ...candidate, content: { role: "model", parts: [{ text }] } }], usageMetadata },
      startTime,
    );
    recordResponseEnd(span, end);
    span.end();
  };

  // Waits for the complete response at the end, which has everything the chunks had.
  const source: AsyncIterable<unknown> = {
    [Symbol.asyncIterator]() {
      const iterator = result.stream[Symbol.asyncIterator]();
      return {
        async next() {
          const item = await iterator.next();
          if (item.done) complete = await Promise.resolve(result.response).catch(() => undefined);
          return item;
        },
        return: async (value) => (await iterator.return?.(value)) ?? { done: true, value },
      };
    },
  };

  const stream = wrapAsyncIterable(source, {
    ...callbacks,
    isComplete: () => received.candidate.finishReason !== undefined,
    onChunk: (chunk) => collectChunk(span, received, chunk, startTime),
    finalize: finish,
  });

  return withObservedResponse(
    result,
    stream,
    (value) => {
      complete = value;
      finish("ok");
    },
    (error) => {
      if (!ended) callbacks.onError(error);
      finish("error");
    },
  );
}

/**
 * Observes `response` once the app asks for it. In its own function: while the
 * app waits for the response, these closures keep `stream` from counting as
 * dropped, and the ones of the caller must not be able to reach it.
 */
function withObservedResponse(
  result: StreamResult,
  stream: AsyncIterable<unknown>,
  onComplete: (value: unknown) => void,
  onError: (error: unknown) => void,
): StreamResult {
  const observed: StreamResult = { ...result, stream };
  let response: Promise<unknown> | undefined;
  return Object.defineProperty(observed, "response", {
    enumerable: true,
    get() {
      // The app gets the promise that rejects again, so an error it ignores is still unhandled.
      response ??= result.response?.then(
        (value) => {
          if (observed.stream) onComplete(value);
          return value;
        },
        (error) => {
          if (observed.stream) onError(error);
          throw error;
        },
      );
      return response;
    },
  });
}

function collectChunk(
  span: Span,
  received: { text: string; candidate: Record<string, unknown>; usageMetadata?: unknown },
  chunk: any,
  startTime: number,
): void {
  if (chunk?.usageMetadata) received.usageMetadata = chunk.usageMetadata;
  const finishReason = chunk?.candidates?.[0]?.finishReason;
  if (finishReason) received.candidate.finishReason = finishReason;
  // text() throws for a blocked reply.
  const text = typeof chunk?.text === "function" ? chunk.text() : chunk?.text;
  if (typeof text !== "string" || !text) return;
  if (!received.text) {
    span.setAttribute("gen_ai.performance.time_to_first_token", (Date.now() - startTime) / 1000);
  }
  received.text += text;
}

function googleGenerativeAIStreamWrapper(
  tracer: Tracer,
  spanName: string,
  requestType: GoogleGenerativeAIRequestType,
) {
  return function wrapper<F extends (...args: any[]) => any>(original: F): F {
    return function (this: unknown, ...args: Parameters<F>): any {
      if (shouldSuppressInstrumentation()) {
        return original.apply(this, args);
      }

      const modelInstance = this as Record<string, unknown>;
      const kwargs = buildKwargs(modelInstance);

      const currentContext = context.active();

      return tracer.startActiveSpan(
        spanName,
        {
          kind: SpanKind.CLIENT,
          attributes: { "llm.request.type": requestType },
        },
        currentContext,
        (span: Span) => {
          const startTime = Date.now();

          try {
            try {
              setRequestAttributes(span, kwargs, requestType, args[0]);
            } catch (e) {
              NetraLogger.error(`${LOG_PREFIX}:`, e);
            }

            const response = original.apply(this, args);

            if (!isPromise(response)) {
              span.setStatus({ code: SpanStatusCode.OK });
              span.end();
              return response;
            }

            const callbacks: ResponseCallbacks = {
              withContext: (fn) => fn(),
              onError: (error) => {
                span.setStatus({
                  code: SpanStatusCode.ERROR,
                  message: error instanceof Error ? error.message : String(error),
                });
                span.recordException(error as Error);
              },
              signal: (args[1] as { signal?: AbortSignal } | undefined)?.signal,
              finalize: () => {},
            };
            return (response as Promise<any>).then(
              (result) => {
                if (!isAsyncIterable(result?.stream)) {
                  recordResponse(span, result, startTime);
                  recordResponseEnd(span, "ok");
                  span.end();
                  return result;
                }
                return wrapStreamResult(span, result, startTime, callbacks);
              },
              (error) => {
                callbacks.onError(error);
                span.end();
                throw error;
              },
            );
          } catch (error) {
            span.setStatus({
              code: SpanStatusCode.ERROR,
              message: error instanceof Error ? error.message : String(error),
            });
            span.recordException(error as Error);
            span.end();
            throw error;
          }
        },
      );
    } as unknown as F;
  };
}

export const chatWrapper = (tracer: Tracer) =>
  googleGenerativeAIWrapper(tracer, CHAT_SPAN_NAME, "chat");

export const embeddingsWrapper = (tracer: Tracer) =>
  googleGenerativeAIWrapper(tracer, EMBEDDING_SPAN_NAME, "embedding");

export const chatStreamWrapper = (tracer: Tracer) =>
  googleGenerativeAIStreamWrapper(tracer, CHAT_SPAN_NAME, "chat");
