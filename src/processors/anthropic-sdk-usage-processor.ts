/**
 * Anthropic SDK Usage Processor
 *
 * `@anthropic-ai/sdk` >= 0.134.0 emits its own span per API call, with token
 * usage, as a child of the span from Netra's instrumentation. The backend adds
 * up the usage of every span, so the call would be counted twice. This
 * processor leaves the usage on Netra's span only. The SDK's span itself is
 * kept, because the HTTP spans of the call are its children.
 *
 * The SDK's span keeps its usage when Netra's span won't be there to carry it.
 */

import { AttributeValue, Context, Span, TimeInput, trace } from "@opentelemetry/api";
import { ReadableSpan, SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { ANTHROPIC_INSTRUMENTATION_NAME, SPAN_NAMES } from "../instrumentation/anthropic/types";
import { NetraLogger } from "../netraLogger";

// The SDK's clients for other platforms append `.<platform>` to the scope.
const ANTHROPIC_SDK_SCOPE = "com.anthropic.sdk.typescript";
const USAGE_ATTRIBUTE_PREFIX = "gen_ai.usage.";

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
type Usage = Map<string, AttributeValue>;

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
   * @param isDropped Whether a span is dropped at export (`blockedSpans`,
   *   `rootInstruments`), so that it can't carry the call's usage.
   */
  constructor(private readonly isDropped: (span: ReadableSpan) => boolean = () => false) {}

  onStart(span: Span, parentContext: Context): void {
    try {
      const sdkSpan = span as SdkSpan;
      if (!isAnthropicSdkSpan(sdkSpan)) return;
      const netraSpan = trace.getSpan(parentContext) as SdkSpan | undefined;
      if (!isNetraCallSpan(netraSpan)) return;
      // Processors of earlier inits stay on the provider, as does its exporter,
      // so the first processor is the one whose `isDropped` applies.
      if (handledSpans.has(span)) return;
      handledSpans.add(span);
      this.withholdUsage(sdkSpan, netraSpan);
    } catch (e) {
      NetraLogger.error("AnthropicSdkUsageProcessor: Error on span start:", e);
    }
  }

  /** Keeps usage off `sdkSpan` until it ends, when it is known which span carries it. */
  private withholdUsage(sdkSpan: SdkSpan, netraSpan: SdkSpan): void {
    const usage: Usage = new Map();
    const original = sdkSpan.setAttribute.bind(sdkSpan);
    (sdkSpan as Span).setAttribute = (key: string, value: AttributeValue): Span => {
      if (!key.startsWith(USAGE_ATTRIBUTE_PREFIX)) return original(key, value);
      usage.set(key, value);
      return sdkSpan;
    };

    onBeforeEnd(sdkSpan, () => {
      if (usage.size === 0) return;
      if (!this.carriesUsage(netraSpan)) {
        usage.forEach((value, key) => original(key, value));
        return;
      }
      if (!netraSpan.isRecording()) return;
      // Some ways to read a stream, such as `finalText()`, never give Netra's
      // wrapper the usage.
      onBeforeEnd(netraSpan, () => {
        if (hasUsage(netraSpan)) return;
        usage.forEach((value, key) => netraSpan.setAttribute(key, value));
      });
    });
  }

  /** Whether `netraSpan` is exported with the call's usage, or can still be given it. */
  private carriesUsage(netraSpan: SdkSpan): boolean {
    if (this.isDropped(netraSpan)) return false;
    if (!netraSpan.isRecording()) return hasUsage(netraSpan);
    const isCreateStream =
      CREATE_SPAN_NAMES.has(netraSpan.name) && netraSpan.attributes["llm.streaming"] === true;
    return !isCreateStream || readStreamSpans.has(netraSpan);
  }

  onEnd(_span: ReadableSpan): void {}

  shutdown(): Promise<void> {
    return Promise.resolve();
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }
}
