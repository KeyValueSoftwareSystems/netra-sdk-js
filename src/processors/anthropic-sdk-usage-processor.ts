/**
 * Anthropic SDK Usage Processor
 *
 * `@anthropic-ai/sdk` >= 0.134.0 emits its own span per API call, with token
 * usage, as a child of the span from Netra's instrumentation. The backend adds
 * up the usage of every span, so the call would be counted twice. This
 * processor leaves the usage on one of the two. The SDK's span itself is kept,
 * because the HTTP spans of the call are its children.
 *
 * Netra's span carries the usage, unless it may not be exported or doesn't see
 * the call's usage. Then the SDK's span does.
 */

import { AttributeValue, Context, Span, TimeInput, trace } from "@opentelemetry/api";
import { ReadableSpan, SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { ANTHROPIC_INSTRUMENTATION_NAME, SPAN_NAMES } from "../instrumentation/anthropic/types";
import { NetraLogger } from "../netraLogger";
import { isRootBlockCandidate } from "./root-instrument-filter-processor";

// The SDK's clients for other platforms append `.<platform>` to the scope.
const ANTHROPIC_SDK_SCOPE = "com.anthropic.sdk.typescript";
const USAGE_ATTRIBUTE_PREFIX = "gen_ai.usage.";
// The SDK's name for cache-write tokens, and the one the backend reads.
const SDK_CACHE_WRITE_TOKENS = "gen_ai.usage.cache_write.input_tokens";
const CACHE_CREATION_TOKENS = "gen_ai.usage.cache_creation.input_tokens";

const CREATE_SPAN_NAMES: ReadonlySet<string> = new Set([SPAN_NAMES.CHAT, SPAN_NAMES.BETA]);
// Netra's spans for one Messages API call. A tool runner's span is not one: it
// covers several calls and carries no usage.
const CALL_SPAN_NAMES: ReadonlySet<string> = new Set([
  ...CREATE_SPAN_NAMES,
  SPAN_NAMES.STREAM,
  SPAN_NAMES.BETA_STREAM,
]);

/** A span as the OTel SDK creates it: the API's `Span` plus its readable fields. */
type SdkSpan = Span & ReadableSpan;

interface HeldUsage {
  readonly attributes: ReadonlyMap<string, AttributeValue>;
  /** Writes the held attributes to the span they were meant for. */
  release(): void;
}

const readStreamSpans = new WeakSet<Span>();
const handledSpans = new WeakSet<Span>();

/**
 * Records that the app reads the stream of a `create({ stream: true })` call
 * through Netra's wrapper. Streams taken with `.withResponse()`, or by the
 * SDK's own helpers, bypass it, and then Netra's span never ends.
 */
export function markStreamRead(netraSpan: Span): void {
  readStreamSpans.add(netraSpan);
}

function isAnthropicSdkSpan(span: SdkSpan): boolean {
  const scope = span.instrumentationScope?.name ?? "";
  return scope === ANTHROPIC_SDK_SCOPE || scope.startsWith(`${ANTHROPIC_SDK_SCOPE}.`);
}

function isNetraCallSpan(span: SdkSpan | undefined): span is SdkSpan {
  return (
    span?.instrumentationScope?.name === ANTHROPIC_INSTRUMENTATION_NAME &&
    CALL_SPAN_NAMES.has(span.name)
  );
}

function hasUsage(span: SdkSpan): boolean {
  return Object.keys(span.attributes).some((key) => key.startsWith(USAGE_ATTRIBUTE_PREFIX));
}

/** Keeps the usage written to `span` from now on off it, until it is released. */
function holdUsage(span: Span): HeldUsage {
  const attributes = new Map<string, AttributeValue>();
  const original = span.setAttribute.bind(span);
  span.setAttribute = (key: string, value: AttributeValue): Span => {
    if (!key.startsWith(USAGE_ATTRIBUTE_PREFIX)) return original(key, value);
    attributes.set(key, value);
    return span;
  };
  return {
    attributes,
    release: () => attributes.forEach((value, key) => original(key, value)),
  };
}

/** Also writes the cache-write tokens of the SDK's span under the backend's name. */
function addCacheCreationTokens(sdkSpan: Span): void {
  const original = sdkSpan.setAttribute.bind(sdkSpan);
  sdkSpan.setAttribute = (key: string, value: AttributeValue): Span => {
    if (key === SDK_CACHE_WRITE_TOKENS) original(CACHE_CREATION_TOKENS, value);
    return original(key, value);
  };
}

/** Whether `netraSpan` has the call's usage, or can still be given it. */
function carriesUsage(netraSpan: SdkSpan): boolean {
  if (!netraSpan.isRecording()) return hasUsage(netraSpan);
  const isCreateStream =
    CREATE_SPAN_NAMES.has(netraSpan.name) && netraSpan.attributes["llm.streaming"] === true;
  return !isCreateStream || readStreamSpans.has(netraSpan);
}

/** Leaves the call's usage on `netraSpan`, or on `sdkSpan` if `netraSpan` can't carry it. */
function countOnNetraSpan(sdkSpan: SdkSpan, netraSpan: SdkSpan): void {
  const usage = holdUsage(sdkSpan);
  onBeforeEnd(sdkSpan, () => {
    if (usage.attributes.size === 0) return;
    if (!carriesUsage(netraSpan)) {
      usage.release();
      return;
    }
    if (!netraSpan.isRecording()) return;
    // Some ways to read a stream, such as `finalText()`, never give Netra's
    // wrapper the usage.
    onBeforeEnd(netraSpan, () => {
      if (hasUsage(netraSpan)) return;
      usage.attributes.forEach((value, key) => netraSpan.setAttribute(key, value));
    });
  });
}

/** Leaves the call's usage on `sdkSpan`, or on `netraSpan` if `sdkSpan` ended without any. */
function countOnSdkSpan(sdkSpan: SdkSpan, netraSpan: SdkSpan): void {
  const usage = holdUsage(netraSpan);
  onBeforeEnd(netraSpan, () => {
    if (!sdkSpan.isRecording() && !hasUsage(sdkSpan)) usage.release();
  });
}

/** Runs `beforeEnd` when `span` ends, while attributes can still be written. */
function onBeforeEnd(span: Span, beforeEnd: () => void): void {
  const originalEnd = span.end.bind(span);
  span.end = (endTime?: TimeInput): void => {
    try {
      beforeEnd();
    } catch (e) {
      NetraLogger.debug("AnthropicSdkUsageProcessor: error settling usage:", e);
    } finally {
      originalEnd(endTime);
    }
  };
}

export class AnthropicSdkUsageProcessor implements SpanProcessor {
  /**
   * @param isBlockedByName Whether `blockedSpans` or `withBlockedSpansLocal`
   *   drops a span, so that it can't carry the call's usage.
   */
  constructor(private readonly isBlockedByName: (span: ReadableSpan) => boolean = () => false) {}

  onStart(span: Span, parentContext: Context): void {
    try {
      const sdkSpan = span as SdkSpan;
      if (!isAnthropicSdkSpan(sdkSpan)) return;
      // Processors of earlier inits stay on the provider, as does its exporter,
      // so the first processor is the one whose `isBlockedByName` applies.
      if (handledSpans.has(span)) return;
      handledSpans.add(span);

      const netraSpan = trace.getSpan(parentContext) as SdkSpan | undefined;
      if (isNetraCallSpan(netraSpan)) {
        if (this.mayBeDropped(netraSpan) && !this.isBlockedByName(sdkSpan)) {
          countOnSdkSpan(sdkSpan, netraSpan);
        } else {
          countOnNetraSpan(sdkSpan, netraSpan);
        }
      }
      // Last, so that usage held for Netra's span has the backend's name too.
      addCacheCreationTokens(sdkSpan);
    } catch (e) {
      NetraLogger.error("AnthropicSdkUsageProcessor: Error on span start:", e);
    }
  }

  /**
   * Whether `netraSpan` could be missing from the export. For an instrumentation
   * left out of `rootInstruments` that depends on which spans share its batch,
   * which isn't known yet, and the SDK's span may be exported before it.
   */
  private mayBeDropped(netraSpan: SdkSpan): boolean {
    return isRootBlockCandidate(netraSpan) || this.isBlockedByName(netraSpan);
  }

  onEnd(_span: ReadableSpan): void {}

  shutdown(): Promise<void> {
    return Promise.resolve();
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }
}
