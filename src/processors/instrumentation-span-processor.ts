/**
 * Instrumentation Span Processor
 *
 * OpenTelemetry span processor that records the raw instrumentation scope
 * name for each span. This enables downstream processors and the dashboard
 * to identify which provider/framework produced a given span.
 *
 * It also drops the usage attributes of spans from cost-excluded
 * instrumentations (`costExcludedInstruments`), so the backend records no cost
 * for them and the call is priced only from the span the user reports it on.
 */

import { AttributeValue, Attributes, Context, Span } from "@opentelemetry/api";
import { ReadableSpan, SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { Config, NetraInstruments } from "../config";
import { NetraLogger } from "../netraLogger";
import { INSTRUMENTATION_PREFIXES, canonicalInstrumentName } from "./root-instrument-filter-processor";

type SetAttributeFn = (key: string, value: AttributeValue) => Span;

// Usage attributes the backend prices a span from. `netra.usage` is matched
// exactly, so `netra.usage.source` (not priced) is kept.
const CUSTOM_USAGE_ATTRIBUTE = `${Config.LIBRARY_NAME}.usage`;
const AUDIO_DURATION_ATTRIBUTE = "gen_ai.audio.duration";
// Prefixes rather than a key list: every instrumentation writes usage under
// different keys, and the backend reads both cache spellings and the per-TTL counts.
const USAGE_ATTRIBUTE_PREFIXES = ["gen_ai.usage.", "llm.usage."];

function isUsageAttribute(key: string): boolean {
  return (
    key === CUSTOM_USAGE_ATTRIBUTE ||
    key === AUDIO_DURATION_ATTRIBUTE ||
    USAGE_ATTRIBUTE_PREFIXES.some((prefix) => key.startsWith(prefix))
  );
}

const INSTRUMENT_NAMES: ReadonlySet<string> = new Set(
  Object.values(NetraInstruments)
    .filter((member) => member !== NetraInstruments.ALL)
    .map(canonicalInstrumentName),
);
const ALL_INSTRUMENTS_NAME = canonicalInstrumentName(NetraInstruments.ALL);

function describeForNotice(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  return value === null ? "null" : typeof value;
}

/**
 * Canonical names of the cost-excluded instrumentations. `ALL` expands to
 * every instrumentation, the same way `blockInstruments` treats it.
 *
 * Never throws, because this option must not break `Netra.init()`. The input is
 * `unknown` because JavaScript callers can pass anything: every iterable but a
 * string is accepted, and members that are not instruments are skipped. Both
 * mistakes are reported with one notice.
 */
export function resolveCostExcludedNames(costExcludedInstruments: unknown): ReadonlySet<string> {
  if (costExcludedInstruments === undefined || costExcludedInstruments === null) {
    return new Set();
  }

  let members: unknown[] | null = null;
  // A string is iterable, but only as single characters.
  if (typeof costExcludedInstruments !== "string") {
    try {
      members = [...(costExcludedInstruments as Iterable<unknown>)];
    } catch {
      // Not iterable: reported below.
    }
  }
  if (members === null) {
    NetraLogger.notice(
      "warn",
      `costExcludedInstruments must be a Set of NetraInstruments, got ${describeForNotice(costExcludedInstruments)}. ` +
        "No instrumentation is excluded from cost.",
    );
    return new Set();
  }

  const names = new Set<string>();
  const unknownMembers: unknown[] = [];
  for (const member of members) {
    const name = typeof member === "string" ? canonicalInstrumentName(member) : null;
    if (name === ALL_INSTRUMENTS_NAME) {
      INSTRUMENT_NAMES.forEach((instrument) => names.add(instrument));
    } else if (name !== null && INSTRUMENT_NAMES.has(name)) {
      names.add(name);
    } else {
      unknownMembers.push(member);
    }
  }
  if (unknownMembers.length > 0) {
    NetraLogger.notice(
      "warn",
      "costExcludedInstruments contains values that are not NetraInstruments members; ignoring them: " +
        `${unknownMembers.map(describeForNotice).join(", ")}.`,
    );
  }
  return names;
}

// Scope packages whose canonical name differs from their instrument's.
// Traceloop's Together instrumentation registers as `@traceloop/instrumentation-together-ai`.
const INSTRUMENT_BY_SCOPE_PACKAGE: Readonly<Record<string, NetraInstruments>> = {
  "together-ai": NetraInstruments.TOGETHER,
};

// `@anthropic-ai/sdk` >= 0.134.0 emits its own span per API call, usage included,
// next to the one from Netra's instrumentation. Its clients for other platforms
// append `.<platform>` to the scope.
const ANTHROPIC_SDK_SCOPE = "com.anthropic.sdk.typescript";

/**
 * Canonical name of the instrumentation that emitted a span with this scope,
 * or `null` when the scope is not an instrumentation library's. Decorators
 * name their tracer after the function and `Netra.startSpan` after the
 * caller's `moduleName`, so an unprefixed scope such as `"openai"` is a user
 * span, never the OpenAI instrumentation. The exception is a provider SDK that
 * emits its own spans: they count as that provider's instrumentation.
 */
function costInstrumentNameForScope(scopeName: string): string | null {
  if (scopeName === ANTHROPIC_SDK_SCOPE || scopeName.startsWith(`${ANTHROPIC_SDK_SCOPE}.`)) {
    return canonicalInstrumentName(NetraInstruments.ANTHROPIC);
  }
  const prefix = INSTRUMENTATION_PREFIXES.find((candidate) => scopeName.startsWith(candidate));
  if (prefix === undefined) {
    return null;
  }
  const scopePackage = scopeName.slice(prefix.length).split(".", 1)[0]?.trim();
  if (!scopePackage) {
    return null;
  }
  return canonicalInstrumentName(INSTRUMENT_BY_SCOPE_PACKAGE[scopePackage] ?? scopePackage);
}

function scopeNameOf(span: Span): string | null {
  // The SDK span exposes `instrumentationScope` (`instrumentationLibrary` on older SDKs);
  // neither is on the API `Span` type.
  const { instrumentationScope, instrumentationLibrary } = span as {
    instrumentationScope?: { name?: unknown };
    instrumentationLibrary?: { name?: unknown };
  };
  const name = (instrumentationLibrary ?? instrumentationScope)?.name;
  return typeof name === "string" && name ? name : null;
}

// Allowed instrumentation names that we recognize and tag
const ALLOWED_INSTRUMENTATION_NAMES = new Set([
  "openai",
  "openai_agents",
  "groq",
  "mistral_ai",
  "mistralai",
  "google_genai",
  "google_generative_ai",
  "langchain",
  "llama_index",
  "pinecone",
  "qdrant",
  "chromadb",
  "together",
  "vertexai",
  "cohere_ai",
  "litellm",
  "dspy",
  "pydantic_ai",
  "weaviate_db",
  "fastapi",
  "adk",
  "httpx",
  "aiohttp",
  "undici",
  "fetch",
  "cerebras",
  "deepgram",
  "cartesia",
  "elevenlabs",
]);

export class InstrumentationSpanProcessor implements SpanProcessor {
  /**
   * @param costExcludedNames Names from `resolveCostExcludedNames` whose spans
   *   are exported without usage attributes. Read on every span start, so the
   *   owner of the set can change it later. Omitted or empty excludes nothing.
   */
  constructor(private readonly costExcludedNames: ReadonlySet<string> = new Set()) {}

  private detectRawInstrumentationName(span: Span): string | null {
    try {
      const spanAny = span as any;
      const scope =
        spanAny.instrumentationLibrary || spanAny.instrumentationScope;

      if (scope) {
        const name = scope.name;
        if (typeof name === "string" && name) {
          // Extract the base name from fully qualified names
          if (
            name.startsWith("opentelemetry.instrumentation.") ||
            name.startsWith("netra.instrumentation.") ||
            name.startsWith("@opentelemetry/instrumentation-") ||
            name.startsWith("@traceloop/instrumentation-")
          ) {
            try {
              // Get the last segment
              const segments = name.split(/[./\-]/);
              const base = segments[segments.length - 1]?.trim();
              if (base) {
                return base;
              }
            } catch {
              NetraLogger.debug("InstrumentationSpanProcessor: Error extracting base name:", name);
            }
          }
          return name;
        }
      }
    } catch {
      NetraLogger.debug("InstrumentationSpanProcessor: Error detecting instrumentation name");
    }
    return null;
  }

  onStart(span: Span, _parentContext: Context): void {
    try {
      if (this.costExcludedNames.size > 0) {
        const scopeName = scopeNameOf(span);
        const costName = scopeName === null ? null : costInstrumentNameForScope(scopeName);
        if (costName !== null && this.costExcludedNames.has(costName)) {
          this.dropUsageAttributes(span);
        }
      }
      const name = this.detectRawInstrumentationName(span);
      if (name && ALLOWED_INSTRUMENTATION_NAMES.has(name.toLowerCase())) {
        span.setAttribute(`${Config.LIBRARY_NAME}.instrumentation.name`, name);
      }
    } catch (e) {
      NetraLogger.error(
        "InstrumentationSpanProcessor: Error on span start:",
        e,
      );
    }
  }

  /**
   * Removes usage attributes already on the span and drops any written later.
   *
   * This runs at write time, not in `onEnd`: Traceloop registers the exporting
   * processor before Netra's, so its `onEnd` runs first, and with
   * `disableBatch` `SimpleSpanProcessor` starts the export there. This
   * processor is registered after the setAttribute wrappers, so this wrapper is
   * the outermost one and usage keys never reach SpanIOProcessor's aliasing.
   * OTel's `setAttributes` loops over `setAttribute`, so it is covered too.
   */
  private dropUsageAttributes(span: Span): void {
    // Installed before the deletes below: if a later OTel makes `attributes`
    // read-only, those throw, and usage written from here on must still be dropped.
    const original: SetAttributeFn = span.setAttribute.bind(span);
    const dropping = (key: string, value: AttributeValue): Span =>
      isUsageAttribute(key) ? span : original(key, value);
    (span as { setAttribute: SetAttributeFn }).setAttribute = dropping;

    // Attributes passed to startSpan are written in the Span constructor,
    // before onStart; the SDK span keeps them on a mutable `attributes` object.
    const existing = (span as Partial<Pick<ReadableSpan, "attributes">>).attributes;
    if (existing) {
      const mutable = existing as Attributes;
      for (const key of Object.keys(mutable).filter(isUsageAttribute)) {
        delete mutable[key];
      }
    }
  }

  onEnd(_span: ReadableSpan): void {}

  shutdown(): Promise<void> {
    return Promise.resolve();
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }
}
