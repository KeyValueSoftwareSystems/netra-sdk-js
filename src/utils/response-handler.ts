/// <reference lib="es2021.weakref" />
import { errorMonitor, EventEmitter } from "node:events";
import { NetraLogger } from "../netraLogger";

/**
 * How a response ended. `cancelled`: the app stopped reading a stream, aborted
 * it or dropped it before the reply was complete. `unknown`: the app read it in
 * a way Netra can't see, so nothing is claimed.
 */
export type ResponseEnd = "ok" | "error" | "cancelled" | "unknown";

export interface ResponseCallbacks<TChunk = unknown> {
  withContext<T>(fn: () => T): T;
  onChunk?(chunk: TChunk): void;
  onError(error: unknown): void;
  onSuccess?(value: unknown): void;
  /** Whether a finish reason has arrived, so stopping now still leaves a complete reply. */
  isComplete?(): boolean;
  /** The signal the app passed with the call, if any. */
  signal?: AbortSignal;
  /** Called once. */
  finalize(status: ResponseEnd): void;
}

export function isAsyncIterable(
  value: unknown,
): value is AsyncIterable<unknown> {
  return (
    value != null && typeof (value as any)[Symbol.asyncIterator] === "function"
  );
}

/**
 * An iterable that is read once, as opposed to a page of a list call, which the
 * OpenAI, Anthropic and Groq SDKs also let the app iterate.
 */
function isStream(value: unknown): value is AsyncIterable<unknown> {
  return isAsyncIterable(value) && typeof (value as { getPaginatedItems?: unknown }).getPaginatedItems !== "function";
}

export function isPromise<T = unknown>(value: unknown): value is Promise<T> {
  return value != null && typeof (value as any).then === "function";
}

/**
 * A real Promise (including subclasses such as the provider SDKs' APIPromise,
 * and promises from another realm), as opposed to any object with a `then`
 * method. Query builders (Knex, Prisma, Mongoose, ...) are lazy thenables:
 * calling `then` runs the query (JS-SEC-010).
 */
export function isNativePromise<T = unknown>(value: unknown): value is Promise<T> {
  if (value == null || typeof (value as any).then !== "function") return false;
  return value instanceof Promise || Object.prototype.toString.call(value) === "[object Promise]";
}

/**
 * The promise of another library, such as Bluebird or Q. Its work is already
 * running, unlike that of a query builder, which has no such methods.
 */
function isRunningThenable(value: unknown): value is PromiseLike<unknown> {
  const candidate = value as { isPending?: unknown; isRejected?: unknown };
  return isPromise(value) && typeof candidate.isPending === "function" && typeof candidate.isRejected === "function";
}

/** The error of an aborted request, as `fetch`, Node and the Stainless SDKs throw it. */
export function isAbortError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const { name, code, message } = error as { name?: unknown; code?: unknown; message?: unknown };
  return name === "AbortError" || code === "ABORT_ERR" || message === "Request was aborted.";
}

/**
 * The `APIPromise` returned by Stainless-generated SDKs (OpenAI, Anthropic,
 * Groq): a Promise subclass whose extra methods (`.withResponse()`,
 * `.asResponse()`, `._thenUnwrap()`) the SDKs' own helpers such as
 * `.parse()` and `.stream()` depend on.
 */
export interface APIPromiseLike<T = unknown> extends Promise<T> {
  responsePromise: Promise<unknown>;
  _thenUnwrap<U>(transform: (value: T) => U): APIPromiseLike<U>;
}

export interface WrapOptions {
  /** Return the SDK's own object, routing only then/catch/finally through Netra. */
  preserveOriginal?: object;
  /** With `preserveOriginal`: a rejection nobody handles is still reported as unhandled, as without Netra. */
  reportsUnhandled?: boolean;
  /** Hand an `APIPromise` back to the app as an `APIPromise`; see `wrapPromise`. */
  deriveAPIPromise?: boolean;
}

export function isAPIPromise(value: unknown): value is APIPromiseLike {
  return (
    isPromise(value) &&
    typeof (value as any)._thenUnwrap === "function" &&
    isPromise((value as any).responsePromise)
  );
}

/**
 * The `APIPromise` returned by the TypeSafe SDK (`@typesafe-ai/sdk`): a
 * Promise subclass that parses the body only once it is awaited, with
 * `.asResponse()` for the raw `Response` and `.map()` to derive a new
 * `APIPromise` sharing that response and its single body parse.
 */
export interface MappableAPIPromiseLike<T = unknown> extends Promise<T> {
  asResponse(): Promise<unknown>;
  map<U>(fn: (value: T) => U): MappableAPIPromiseLike<U>;
}

export function isMappableAPIPromise(value: unknown): value is MappableAPIPromiseLike {
  return (
    isPromise(value) &&
    typeof (value as any).asResponse === "function" &&
    typeof (value as any).map === "function"
  );
}

/**
 * Runs the held callback once its object is garbage-collected. A stream the app
 * dropped without reading to the end or cancelling can't be read any more, so
 * its span is ended then. Without this the span was never ended or exported and
 * stayed in memory (JS-MEM-003). The callback must not reach the object.
 */
const dropped = new FinalizationRegistry<() => void>((onDropped) => {
  try {
    onDropped();
  } catch (e) {
    NetraLogger.debug("netra: finalizing an abandoned stream failed", e);
  }
});

/** Calls `onDropped` when nothing can use `object` any more. */
export function onceDropped(object: object, onDropped: () => void): void {
  dropped.register(object, onDropped);
}

const owners = new WeakMap<object, object>();

/**
 * Makes `owner` live as long as `holder`, without changing `holder`, and returns
 * `holder`. A pending promise lives as long as the work that will settle it.
 */
export function keepAlive<T extends object>(holder: T, owner: object): T {
  owners.set(holder, owner);
  return holder;
}

/** Methods of streams and stream helpers whose promise settles once everything was read. */
const READS_EVERYTHING = new Set([
  "done", "finalMessage", "finalText", "finalContent", "finalChatCompletion", "runUntilDone", "toArray", "forEach", "reduce",
]);

interface StreamEnding {
  /** The stream ended by itself. The streams of the OpenAI SDK also do that when they are aborted. */
  ended(): void;
  /** The app stopped before the end of the stream. */
  stopped(): void;
  failed(error: unknown): void;
  /** The app read the stream in a way Netra can't see, and no event told how it ended. */
  unknown(): void;
  finalize(status: ResponseEnd): void;
}

/**
 * One stream, one finalize, however it is consumed. In its own function: these
 * closures are held until the stream is garbage-collected, so they must not
 * reach it.
 */
function createStreamEnding(callbacks: ResponseCallbacks, streamSignal?: AbortSignal): StreamEnding {
  let settled = false;
  const finalize = (status: ResponseEnd) => {
    if (settled) return;
    settled = true;
    try {
      callbacks.finalize(status);
    } catch (e) {
      NetraLogger.error("netra: finalize callback error", e);
    }
  };
  const stopped = () => finalize(callbacks.isComplete?.() ? "ok" : "cancelled");
  return {
    finalize,
    stopped,
    unknown: () => finalize("unknown"),
    ended() {
      if (callbacks.signal?.aborted || streamSignal?.aborted) stopped();
      else finalize("ok");
    },
    failed(error) {
      if (callbacks.signal?.aborted || isAbortError(error)) return stopped();
      // Reading on after an error must not record it on an ended span.
      if (!settled) {
        try {
          callbacks.onError(error);
        } catch {
          NetraLogger.error("netra: onError callback error", error);
        }
      }
      finalize("error");
    },
  };
}

/**
 * Ends the span with the events of the stream, for an app that reads it with
 * `pipe()`, listeners or a helper method. None of these listeners starts the
 * stream or counts as handling its errors.
 */
function observeEvents(source: object, ending: StreamEnding, isIterated: () => boolean): void {
  const stream = source as Partial<EventEmitter> & {
    readableEnded?: unknown; destroyed?: unknown; ended?: unknown; errored?: unknown; aborted?: unknown;
  };
  if (typeof stream.on !== "function") return;

  if (typeof stream.readableEnded === "boolean") {
    const onClose = () => (stream.readableEnded ? ending.ended() : ending.stopped());
    if (stream.destroyed) return onClose();
    stream.on(errorMonitor, ending.failed);
    stream.on("end", ending.ended);
    stream.on("close", onClose);
    return;
  }

  // The stream helpers of the OpenAI and Anthropic SDKs, which read by themselves.
  if (typeof stream.ended === "boolean" && typeof stream.errored === "boolean") {
    const end = () => {
      if (isIterated()) return;
      if (stream.aborted) ending.stopped();
      else if (stream.errored) ending.failed(new Error("The stream failed"));
      else ending.ended();
    };
    // Later, so that the span of the LLM call ends first, and a method the app
    // is waiting for reports the error itself.
    const onEnd = () => void setTimeout(end, 0);
    if (stream.ended) onEnd();
    else stream.on("end", onEnd);
  }
}

/**
 * Wrap an async iterable with lifecycle callbacks.
 * Returns a Proxy that preserves the original object's full interface
 * while intercepting iteration methods.
 *
 * When `onChunk` is provided, each yielded value is passed to it
 * (enabling LLM response accumulation). When omitted, chunks pass through
 * untouched (lifecycle-only mode).
 */
export function wrapAsyncIterable<T>(
  source: AsyncIterable<T>,
  callbacks: ResponseCallbacks<T>,
): any {
  const ending = createStreamEnding(callbacks, (source as { controller?: { signal?: AbortSignal } }).controller?.signal);
  const { ended, stopped, failed } = ending;
  const unregisterToken = {};
  let isIterated = false;
  const received = (chunk: T) => {
    try {
      callbacks.onChunk?.(chunk);
    } catch (e) {
      NetraLogger.error("netra: onChunk callback error", e);
    }
  };

  /**
   * `owner` is the wrapped stream the iterator came from. The iterator and its
   * pending reads keep it alive: `for await (const c of await create(...))`
   * holds only the iterator, and without this the stream could be
   * garbage-collected mid-loop, ending its span after the first chunk.
   *
   * With `staysOpen`, leaving the loop does not end the stream, so the app can
   * read on later.
   */
  function observeIterator(iterator: AsyncIterator<T>, owner: object, staysOpen = false): AsyncIterator<T> {
    isIterated = true;
    async function next(value?: any) {
      try {
        const result = await callbacks.withContext(() => iterator.next(value));
        if (result.done) ended();
        else received(result.value);
        return result;
      } catch (e) {
        failed(e);
        throw e;
      }
    }
    async function doReturn(value?: any) {
      try {
        const result = await callbacks.withContext(
          () => iterator.return?.(value) ?? { done: true as const, value },
        );
        if (!staysOpen) stopped();
        return result;
      } catch (e) {
        failed(e);
        throw e;
      }
    }
    async function doThrow(e?: any) {
      try {
        const result = await callbacks.withContext(() => {
          if (iterator.throw) return iterator.throw(e);
          throw e;
        });
        if (result.done) stopped();
        return result;
      } catch (err) {
        failed(err);
        throw err;
      }
    }
    return keepAlive(
      {
        next: (value?: any) => keepAlive(next(value), owner),
        return: (value?: any) => keepAlive(doReturn(value), owner),
        throw: (e?: any) => keepAlive(doThrow(e), owner),
        // As built-in async iterators do.
        [Symbol.asyncIterator]() {
          return this;
        },
      } as AsyncIterableIterator<T>,
      owner,
    );
  }

  /** The same stream as a new ReadableStream, whose chunks pass through an observed iterator. */
  function createObservedStream(owner: object): ReadableStream<T> {
    const iterator = observeIterator(source[Symbol.asyncIterator](), owner);
    return new ReadableStream<T>(
      {
        async pull(controller) {
          const { done, value } = await iterator.next();
          if (done) controller.close();
          else controller.enqueue(value);
        },
        async cancel(reason) {
          await iterator.return?.(reason);
        },
      },
      { highWaterMark: 0 },
    );
  }

  /** The app reads the raw stream from now on. Its events may end the span, and dropping it says nothing. */
  function handOver(): void {
    dropped.unregister(unregisterToken);
    dropped.register(source, ending.unknown, unregisterToken);
  }

  let directIterator: AsyncIterator<T> | null = null;

  /**
   * ReadableStream-style streams (LangGraph's IterableReadableStream) can be
   * read with getReader() or cancelled without ever iterating; observe those
   * paths too so the span still ends (JS-MEM-003).
   */
  const wrapReader = (reader: any, owner: object): any => {
    if (!reader || typeof reader.read !== "function") return reader;
    // The handler holds the stream it came from, so an app that keeps only
    // the reader does not let the stream (and its span) be finalized early.
    return new Proxy(reader, {
      owner,
      get(r, prop) {
        const value = r[prop];
        if (prop === "read" && typeof value === "function") {
          const read = async (...args: any[]) => {
            try {
              const result = await callbacks.withContext(() => value.apply(r, args));
              if (result?.done) ended();
              else received(result?.value);
              return result;
            } catch (e) {
              failed(e);
              throw e;
            }
          };
          return (...args: any[]) => keepAlive(read(...args), owner);
        }
        if (prop === "cancel" && typeof value === "function") {
          return async (...args: any[]) => {
            try {
              return await value.apply(r, args);
            } finally {
              stopped();
            }
          };
        }
        return typeof value === "function" ? value.bind(r) : value;
      },
    } as ProxyHandler<any> & { owner: object });
  };

  const proxy: object = new Proxy(source, {
    get(target, prop, receiver) {
      const value = (target as any)[prop];
      // Node itself takes the raw web stream this way, for example in Readable.fromWeb().
      if (typeof prop === "symbol" && prop.description === "kState") handOver();
      if (typeof value !== "function" || prop === "constructor") return value;
      const call = (...args: any[]) => value.apply(target, args);
      switch (prop) {
        case "values":
          if (typeof (target as any).getReader !== "function") break;
        // falls through: a ReadableStream's values() is its iterator
        case Symbol.asyncIterator:
          return (...args: any[]) => observeIterator(call(...args), receiver, args[0]?.preventCancel === true);
        case "getReader":
          return (...args: any[]) => wrapReader(call(...args), receiver);
        case "cancel":
          return async (...args: any[]) => {
            try {
              return await call(...args);
            } finally {
              stopped();
            }
          };
        case "tee":
          return () => {
            const branches = call() as AsyncIterable<T>[];
            // From now on the branches end the span.
            dropped.unregister(unregisterToken);
            return wrapBranches(branches, { ...callbacks, finalize: ending.finalize });
          };
        case "pipeTo":
        case "pipeThrough":
          return (...args: any[]) => {
            // With this option the app can read on after a failed pipe, so nothing may stand in between.
            if (!args[1]?.preventCancel) return (createObservedStream(receiver) as any)[prop](...args);
            handOver();
            const result = call(...args);
            if (prop === "pipeThrough") return result;
            return keepAlive(result.then((done: unknown) => (ended(), done)), receiver);
          };
        case "next":
        case "return":
        case "throw":
          directIterator ??= observeIterator(source[Symbol.asyncIterator](), receiver);
          return keepAlive((directIterator as any)[prop].bind(directIterator), receiver);
        case "toReadableStream":
          // SDK streams build their ReadableStream from `this[Symbol.asyncIterator]()`;
          // calling it on the proxy keeps reads going through the wrapped iterator,
          // so `new Response(stream.toReadableStream())` still ends the span.
          return value.bind(receiver);
      }
      return (...args: any[]) => {
        handOver();
        const result = call(...args);
        if (result === target) return receiver;
        if (isNativePromise(result) && READS_EVERYTHING.has(String(prop))) {
          return keepAlive(
            result.then(
              (done) => (ended(), done),
              (error) => {
                failed(error);
                throw error;
              },
            ),
            receiver,
          );
        }
        const isPending = isNativePromise(result) || typeof result?.next === "function";
        return isPending ? keepAlive(result, receiver) : result;
      };
    },
  });
  dropped.register(proxy, stopped, unregisterToken);
  observeEvents(source, ending, () => isIterated);
  return proxy;
}

/**
 * The two streams of `tee()`. Each chunk is recorded once, by the branch that
 * reads it first. The span ends when one branch reaches the end, or when the
 * app has stopped reading both.
 */
function wrapBranches<T>(branches: AsyncIterable<T>[], callbacks: ResponseCallbacks<T>): any[] {
  let recorded = 0;
  let reading = branches.length;
  let isUnknown = false;
  return branches.map((branch) => {
    let read = 0;
    return wrapAsyncIterable(branch, {
      ...callbacks,
      onChunk: (chunk) => {
        if (++read <= recorded) return;
        recorded = read;
        callbacks.onChunk?.(chunk);
      },
      // The other branch may still bring the rest, such as the token counts.
      isComplete: () => false,
      finalize: (status) => {
        if (status === "ok" || status === "error") return callbacks.finalize(status);
        isUnknown ||= status === "unknown";
        if (--reading > 0) return;
        if (callbacks.isComplete?.()) callbacks.finalize("ok");
        else callbacks.finalize(isUnknown ? "unknown" : "cancelled");
      },
    });
  });
}

// Built outside wrapPromise so the stream finalizer's closure cannot reach the wrapped stream.
function onceFinalizer(callbacks: ResponseCallbacks) {
  const state = { done: false };
  const finalize = (status: ResponseEnd) => {
    if (state.done) return;
    state.done = true;
    try {
      callbacks.finalize(status);
    } catch (e) {
      NetraLogger.error("netra: finalize callback error", e);
    }
  };
  return { state, finalize };
}

/**
 * The transform for `_thenUnwrap`. The promise holds it until the body is
 * parsed, so once it is garbage-collected nobody has read the response. Built
 * outside wrapPromise so that `onDropped` cannot reach it.
 */
function droppableTransform(onValue: (value: unknown) => unknown, onDropped: () => void) {
  const transform = (value: unknown) => onValue(value);
  onceDropped(transform, onDropped);
  return transform;
}

/**
 * Calls `onRaw` when the app takes the raw response with `.asResponse()`.
 * `.withResponse()` calls that method as well, but also parses the body.
 */
function observeRawResponse(promise: APIPromiseLike, onRaw: () => void): void {
  const { asResponse, withResponse } = promise as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  if (typeof asResponse !== "function" || typeof withResponse !== "function") return;
  let parsing = false;
  const define = (name: string, value: unknown) =>
    Object.defineProperty(promise, name, { value, configurable: true, writable: true });
  define("withResponse", (...args: unknown[]) => {
    parsing = true;
    try {
      return withResponse.apply(promise, args);
    } finally {
      parsing = false;
    }
  });
  define("asResponse", (...args: unknown[]) => {
    const response = asResponse.apply(promise, args);
    if (!parsing) response.then(onRaw, () => {});
    return response;
  });
}

/**
 * Wrap a promise with lifecycle callbacks.
 * If the resolved value is async-iterable, wraps it with `wrapAsyncIterable`.
 *
 * With `deriveAPIPromise`, an `APIPromise` is never replaced: the result is
 * derived from it with `_thenUnwrap` (Stainless SDKs) or `map` (TypeSafe SDK),
 * so every SDK method keeps working and
 * the caller's body is parsed only when the caller consumes it. Provider
 * wrappers that return the SDK's promise to the app opt in to this.
 *
 * Otherwise the promise is awaited as soon as it is wrapped, so anything it
 * wraps (an instrumented LLM call, the Anthropic SDK's own span) ends before
 * this span does, and Netra still marks the trace root as an LLM call. With
 * `preserveOriginal`, a Proxy routes then/catch/finally to the instrumented
 * promise and other properties to the original object.
 */
export function wrapPromise<T>(
  promise: Promise<T>,
  callbacks: ResponseCallbacks,
  options?: WrapOptions,
): any {
  const { state: finalizeState, finalize: safeFinalize } = onceFinalizer(callbacks);
  function safeOnSuccess(value: unknown) {
    try {
      callbacks.onSuccess?.(value);
    } catch (e) {
      NetraLogger.error("netra: onSuccess callback error", e);
    }
  }
  function safeOnError(error: unknown) {
    try {
      callbacks.onError(error);
    } catch {
      NetraLogger.error("netra: onError callback error", error);
    }
  }

  // For a promise derived with `_thenUnwrap`: what is known about a response nobody has read.
  let isRead = false;
  let isDropped = false;
  let isStreaming = false;
  function endUnread() {
    if (isStreaming && isDropped && !isRead) safeFinalize("cancelled");
  }

  function onDerivedValue(value: unknown): unknown {
    isRead = true;
    if (isStream(value)) {
      return wrapAsyncIterable(value, { ...callbacks, finalize: safeFinalize });
    }
    if (!finalizeState.done) {
      safeOnSuccess(value);
      safeFinalize("ok");
    }
    return value;
  }

  function onResponseError(error: unknown): void {
    safeOnError(error);
    safeFinalize("error");
  }

  if (options?.deriveAPIPromise && isAPIPromise(promise)) {
    // Failures are seen on the raw response promise, which never reads the body.
    promise.responsePromise.then((props: any) => {
      isStreaming = !observeJSONBody(props?.response);
      endUnread();
    }, onResponseError);
    const derived = promise._thenUnwrap(
      droppableTransform(onDerivedValue, () => {
        isDropped = true;
        endUnread();
      }),
    );
    // The app reads the raw bytes itself and nothing more can be observed.
    observeRawResponse(derived, () => {
      if (isStreaming) safeFinalize("ok");
    });
    return derived;
  }

  if (options?.deriveAPIPromise && isMappableAPIPromise(promise)) {
    // asResponse() hands back the raw response promise without starting a body parse.
    promise.asResponse().then(observeJSONBody, onResponseError);
    return promise.map(onDerivedValue);
  }

  // Read a copy of a JSON body so the span ends when the response arrives,
  // even if the caller reads the result late or never. The caller's own body
  // is left unread. This runs before any caller handler on the response
  // promise, so the body is still unused when it is cloned. Returns whether it
  // is a JSON body.
  function observeJSONBody(response: any): boolean {
    const contentType = String(response?.headers?.get?.("content-type") ?? "");
    if (typeof response?.clone !== "function" || !contentType.includes("json")) {
      return false;
    }
    try {
      response
        .clone()
        .json()
        .then(
          (body: unknown) => {
            if (finalizeState.done) return;
            safeOnSuccess(body);
            safeFinalize("ok");
          },
          // A malformed or truncated body: the caller's own read of the same
          // bytes fails too, and _thenUnwrap never runs, so end the span here.
          (error: unknown) => {
            if (finalizeState.done) return;
            safeOnError(error);
            safeFinalize("error");
          },
        );
    } catch (e) {
      NetraLogger.debug("netra: could not read a copy of the response body", e);
    }
    return true;
  }

  // The stream the promise resolved to, and its wrapper, for `.withResponse()`.
  let rawStream: unknown;
  let wrappedStream: unknown;
  const instrumentedPromise = (async () => {
    try {
      const value = await promise;
      if (isStream(value)) {
        rawStream = value;
        wrappedStream = wrapAsyncIterable(value as any, { ...callbacks, finalize: safeFinalize });
        return wrappedStream;
      }
      safeOnSuccess(value);
      safeFinalize("ok");
      return value;
    } catch (error) {
      safeOnError(error);
      safeFinalize("error");
      throw error;
    }
  })();

  if (!options?.preserveOriginal) {
    return instrumentedPromise;
  }

  // The caller may consume the original through an SDK method and never
  // touch this promise; mark it handled so a rejection can't crash the process.
  // The caller still sees the error through its own then/catch.
  const markHandled = () => void instrumentedPromise.catch(() => {});
  if (!options.reportsUnhandled) markHandled();

  const original = options.preserveOriginal as any;
  return new Proxy(instrumentedPromise, {
    get(target, prop, receiver) {
      if (prop === "then" || prop === "catch" || prop === "finally") {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value === "function") return value.bind(target);
        return value;
      }
      // `.withResponse()` resolves to the SDK's own stream, which Netra never
      // sees being read, so the span never ended (JS-MEM-003). Hand back the
      // same result with a wrapped stream.
      if (prop === "withResponse" && typeof original.withResponse === "function") {
        return async (...args: any[]) => {
          markHandled();
          const result = await original.withResponse(...args);
          if (result && isAsyncIterable(result.data)) {
            // The SDK caches its parsed result, so `data` is the stream this
            // promise already wrapped. Hand back that one wrapper: a second
            // wrapper would leave the first unreferenced, and its
            // garbage-collection finalizer would end the span mid-read.
            await instrumentedPromise.catch(() => {});
            if (result.data === rawStream && wrappedStream) {
              return { ...result, data: wrappedStream };
            }
            const data = wrapAsyncIterable(result.data, { ...callbacks, finalize: safeFinalize });
            // A different stream object: keep the unused first wrapper alive as
            // long as this one, so its finalizer cannot end the span early.
            if (wrappedStream && typeof wrappedStream === "object") keepAlive(data, wrappedStream);
            return { ...result, data };
          }
          return result;
        };
      }
      // `.asResponse()` on a stream: the app reads the raw bytes itself and
      // nothing more can be observed, so end the span once the call returns.
      if (prop === "asResponse" && typeof original.asResponse === "function") {
        return async (...args: any[]) => {
          markHandled();
          const response = await original.asResponse(...args);
          instrumentedPromise.then(
            (value) => {
              if (isStream(value)) safeFinalize("ok");
            },
            () => {},
          );
          return response;
        };
      }
      const originalValue = (original as any)[prop];
      if (originalValue !== undefined) {
        if (typeof originalValue !== "function" || prop === "constructor") return originalValue;
        return (...args: any[]) => {
          const result = originalValue.apply(original, args);
          // The app sees the rejection through this promise or iterator instead.
          if (isPromise(result) || typeof result?.next === "function") markHandled();
          return result;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      if (typeof value === "function") return value.bind(target);
      return value;
    },
  });
}

/**
 * Unified response dispatcher. Detects response type and delegates:
 * - Promise -> wrapPromise (which handles Promise<AsyncIterable> internally).
 *   First, because a promise can be iterable too, such as OpenAI's page promise
 * - AsyncIterable -> wrapAsyncIterable
 * - Sync value -> onSuccess + finalize immediately
 */
export function wrapResponse<T>(
  response: T,
  callbacks: ResponseCallbacks,
  options?: WrapOptions,
): T {
  if (isNativePromise(response)) {
    // A subclass keeps its own methods.
    const isPlain = Object.getPrototypeOf(response) === Promise.prototype;
    return wrapPromise(response as any, callbacks, options ?? (isPlain ? undefined : { preserveOriginal: response, reportsUnhandled: true })) as T;
  }

  if (isRunningThenable(response)) {
    return wrapRunningThenable(response, callbacks) as T;
  }

  if (isPromise(response)) {
    // A lazy thenable: awaiting it would run it early, outside the caller's
    // control (for example outside a database transaction). Hand it back
    // untouched; the span ends now, without an output (JS-SEC-010).
    settle(callbacks, "ok");
    return response;
  }

  if (isStream(response)) {
    return wrapAsyncIterable(response, callbacks) as T;
  }

  settle(callbacks, "ok", { value: response });
  return response;
}

/** Record a result, if there is one, and end the span. */
function settle(callbacks: ResponseCallbacks, status: ResponseEnd, result?: { value: unknown }): void {
  try {
    if (result) callbacks.onSuccess?.(result.value);
  } catch (e) {
    NetraLogger.error("netra: onSuccess callback error", e);
  }
  try {
    callbacks.finalize(status);
  } catch (e) {
    NetraLogger.error("netra: finalize callback error", e);
  }
}

/** The app gets the promise that `then` returns, so it is one of the same library, which also reports it when unhandled. */
function wrapRunningThenable(promise: PromiseLike<unknown>, callbacks: ResponseCallbacks): PromiseLike<unknown> {
  return promise.then(
    (value) => {
      if (isStream(value)) return wrapAsyncIterable(value, callbacks);
      settle(callbacks, "ok", { value });
      return value;
    },
    (error) => {
      try {
        callbacks.onError(error);
      } catch {
        NetraLogger.error("netra: onError callback error", error);
      }
      settle(callbacks, "error");
      throw error;
    },
  );
}
