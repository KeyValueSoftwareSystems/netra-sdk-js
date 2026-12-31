/**
 * Scrubbing Span Processor
 *
 * OpenTelemetry span processor that scrubs sensitive data from span attributes
 * at write time via setAttribute wrapping. This includes API keys, emails,
 * phone numbers, SSNs, credit cards, passwords, bearer tokens, and other
 * sensitive information.
 *
 * Handles both pre-serialized string values (the normal path when
 * SerializationSpanProcessor is active) and raw objects/arrays (defensive
 * fallback for custom pipelines that skip serialization). A string holding a
 * JSON object or array (e.g. the `input` / `output` message lists) is scrubbed
 * value by value, so it stays valid JSON.
 *
 * Wraps in onStart to avoid unreliable _attributes mutation in onEnd.
 * MUST be registered BEFORE SerializationSpanProcessor so it forms the
 * innermost layer (closest to OTel storage). Because serialization wraps
 * outside this layer, values are serialized to strings first, then this
 * processor scrubs sensitive patterns from the resulting string values.
 */

import { AttributeValue, Context, Span } from "@opentelemetry/api";
import { ReadableSpan, SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { NetraLogger } from "../netraLogger";
import { classifyName } from "../utils/secret-names";

// Sensitive patterns for data detection
const SENSITIVE_PATTERNS: Record<string, RegExp> = {
  // API keys - scrub "Token: <value>" or sk-... tokens
  api_key: new RegExp(
    "(?:Token:\\s*\\S{32,})" + // Token: <32+ chars>
      "|(?:sk-[A-Za-z0-9]{16,})", // sk-... tokens
    "g",
  ),
  // Email addresses. A match starts only at the start of a local-part run and the
  // domain is matched label by label, so neither "a.a.a.…" nor long base64 or hex
  // runs backtrack quadratically (JS-SEC-009).
  email: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})*\.[A-Za-z]{2,24}/g,
  // Phone numbers (US format)
  phone: /(?:\+?1[-.\s]?)?\(?[0-9]{3}\)?[-.\s]?[0-9]{3}[-.\s]?[0-9]{4}/g,
  // Credit cards (Visa, Mastercard, Amex, Discover)
  credit_card:
    /(?<!\d)(?:4\d{15}|5[1-5]\d{14}|3[47]\d{13}|6(?:011|5\d{2})\d{12})(?!\d)/g,
  // Social Security Numbers
  ssn: /\b\d{3}-?\d{2}-?\d{4}\b/g,
  // Password patterns
  password: /(?:password|passwd|pwd|secret|token)\s*[:=]\s*\S+/gi,
  // Bearer tokens
  bearer_token: /(?:authorization:\s*)?bearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
  // Authorization headers
  authorization: /authorization\s*:\s*\S+/gi,
};

// Generic pattern for long digit sequences (credit/debit cards)
const LONG_DIGIT_PATTERN = /(?<!\d)\d{13,19}(?!\d)/g;

const SCRUB_REPLACEMENT = "[SCRUBBED]";

// JSON nested deeper than this (counting JSON inside JSON strings) is scrubbed as plain text.
const MAX_JSON_DEPTH = 100;

const JSON_CONTAINER_START = /^\s*[[{]/;

// Numbers from here up are as long as a card number, so they are not taken for a token count.
const TOKEN_COUNT_LIMIT = 10 ** 12;

/** Usage and cost entries, and their fields whose numbers are kept: a long cost looks like a card or phone number. */
const USAGE_ATTRIBUTE = "netra.usage";
const USAGE_NUMBER_FIELDS = ["units_used", "cost_in_usd"];

class JsonTooDeepError extends Error {}

type SetAttributeFn = (key: string, value: AttributeValue) => Span;

function scrubStringValue(value: string): string {
  let scrubbed = value;

  // Early catch-all for contiguous 13-19 digit sequences (credit/debit cards)
  scrubbed = scrubbed.replace(LONG_DIGIT_PATTERN, SCRUB_REPLACEMENT);

  // Apply all sensitive patterns (one replace pass each; a separate test()
  // pass doubled the work)
  for (const pattern of Object.values(SENSITIVE_PATTERNS)) {
    pattern.lastIndex = 0;
    scrubbed = scrubbed.replace(pattern, SCRUB_REPLACEMENT);
  }

  return scrubbed;
}

function isTokenCount(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) < TOKEN_COUNT_LIMIT;
}

/**
 * Hide the value under a name that is not ordinary (JS-SEC-021). Each item of a
 * list is hidden, so the number of items stays visible. `null` is kept, and an
 * object is scrubbed by its own keys.
 */
function hideValue(value: unknown, kind: "secret" | "count", depth: number): unknown {
  if (depth > MAX_JSON_DEPTH) throw new JsonTooDeepError();
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((item) => hideValue(item, kind, depth + 1));
  if (typeof value === "object") return scrubJsonObject(value as Record<string, unknown>, depth);
  return kind === "count" && isTokenCount(value) ? value : SCRUB_REPLACEMENT;
}

/**
 * Scrub a string. One holding a JSON object or array is parsed and scrubbed value by value,
 * then re-serialised only if something changed, so it stays valid JSON; anything else, or
 * JSON nested too deep, is scrubbed as plain text.
 */
function scrubText(value: string, depth = 0): string {
  if (!JSON_CONTAINER_START.test(value)) return scrubStringValue(value);
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return scrubStringValue(value);
  }
  try {
    const scrubbed = scrubJsonValue(parsed, depth + 1);
    return scrubbed === parsed ? value : JSON.stringify(scrubbed);
  } catch (e) {
    if (e instanceof JsonTooDeepError || e instanceof RangeError) return scrubStringValue(value);
    throw e;
  }
}

/** Scrub a parsed JSON value; returns `value` itself when nothing changed. */
function scrubJsonValue(value: unknown, depth: number): unknown {
  if (depth > MAX_JSON_DEPTH) throw new JsonTooDeepError();
  if (typeof value === "string") return scrubText(value, depth);
  if (typeof value === "number") {
    // A number can still be a card or phone number.
    const text = String(value);
    return scrubStringValue(text) === text ? value : SCRUB_REPLACEMENT;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const items = value.map((item) => {
      const scrubbed = scrubJsonValue(item, depth + 1);
      changed ||= scrubbed !== item;
      return scrubbed;
    });
    return changed ? items : value;
  }
  if (typeof value === "object" && value !== null) {
    return scrubJsonObject(value as Record<string, unknown>, depth);
  }
  return value;
}

/**
 * Scrub a parsed JSON object: values are hidden by the name of their key, as for attributes,
 * and keys are scrubbed for patterns. A scrubbed key that clashes with another key gets a
 * numeric suffix, so no value is lost.
 */
function scrubJsonObject(obj: Record<string, unknown>, depth: number): Record<string, unknown> {
  const has = (target: object, key: string) => Object.prototype.hasOwnProperty.call(target, key);
  // No prototype, so a "__proto__" key stays a plain key.
  const result: Record<string, unknown> = Object.create(null);
  let changed = false;
  for (const [key, item] of Object.entries(obj)) {
    let newKey = scrubStringValue(key);
    if (newKey !== key) {
      const base = newKey;
      for (let suffix = 1; has(result, newKey) || has(obj, newKey); suffix++) {
        newKey = `${base}_${suffix}`;
      }
    }
    const kind = classifyName(key);
    const scrubbed = kind === "ordinary" ? scrubJsonValue(item, depth + 1) : hideValue(item, kind, depth + 1);
    changed ||= newKey !== key || scrubbed !== item;
    result[newKey] = scrubbed;
  }
  return changed ? result : obj;
}

/**
 * Scrub the value of an attribute that names a secret or a token count.
 *
 * A list that is not of one simple type arrives here as JSON, because the
 * serialization layer runs first. Anything else in a string is hidden whole.
 */
function hideAttribute(value: unknown, kind: "secret" | "count"): unknown {
  if (typeof value === "string" && value.trimStart().startsWith("[")) {
    let items: unknown;
    try {
      items = JSON.parse(value);
    } catch {
      return SCRUB_REPLACEMENT;
    }
    return JSON.stringify(hideValue(items, kind, 1));
  }
  const hidden = hideValue(value, kind, 1);
  // OpenTelemetry drops an array with more than one type.
  const isMixed = Array.isArray(hidden) && hidden.includes(SCRUB_REPLACEMENT) && hidden.some(isTokenCount);
  return isMixed ? hidden.map((item) => (typeof item === "number" ? String(item) : item)) : hidden;
}

/** Scrub `netra.usage`, keeping it a valid JSON list: core ignores every entry otherwise. */
function scrubUsage(value: string): string {
  let usage: unknown;
  try {
    usage = JSON.parse(value);
  } catch {
    return scrubStringValue(value);
  }
  let scrubbed: unknown;
  try {
    scrubbed = scrubJsonValue(usage, 1);
  } catch (e) {
    if (e instanceof JsonTooDeepError || e instanceof RangeError) return JSON.stringify(SCRUB_REPLACEMENT);
    throw e;
  }
  if (scrubbed === usage) return value;
  if (Array.isArray(usage) && Array.isArray(scrubbed)) {
    scrubbed = scrubbed.map((entry, i) => {
      const original = usage[i];
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return entry;
      const numbers = USAGE_NUMBER_FIELDS.filter((field) => Number.isFinite(original[field]));
      return { ...entry, ...Object.fromEntries(numbers.map((field) => [field, original[field]])) };
    });
  }
  return JSON.stringify(scrubbed);
}

function scrubAny(key: string, value: unknown): unknown {
  if (key === USAGE_ATTRIBUTE && typeof value === "string") return scrubUsage(value);
  const kind = classifyName(key);
  if (kind !== "ordinary") return hideAttribute(value, kind);
  if (typeof value === "string") return scrubText(value);
  if (Array.isArray(value)) return value.map((item) => (typeof item === "number" ? item : scrubJsonValue(item, 1)));
  if (typeof value === "object" && value !== null) return scrubJsonObject(value as Record<string, unknown>, 1);
  return value;
}

/** Fails closed: a value that can't be scrubbed is never recorded as it was. */
function scrubValue(key: string, value: AttributeValue): AttributeValue {
  try {
    return scrubAny(key, value) as AttributeValue;
  } catch (e) {
    NetraLogger.debug(`ScrubbingSpanProcessor: error scrubbing key=${key}`, e);
    return SCRUB_REPLACEMENT;
  }
}

/** Text that is not an attribute value: names and status messages. Fails closed as well. */
function scrubLabel(text: unknown): string {
  try {
    return scrubStringValue(String(text));
  } catch (e) {
    NetraLogger.debug("ScrubbingSpanProcessor: error scrubbing a name or status", e);
    return SCRUB_REPLACEMENT;
  }
}

/** `attrs` can also be the time of an event: a number, a Date or `[seconds, nanoseconds]`. */
function scrubAttributes(attrs: unknown): unknown {
  if (!attrs || typeof attrs !== "object" || Array.isArray(attrs) || attrs instanceof Date) return attrs;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(attrs as Record<string, unknown>)) {
    out[k] = v === undefined ? v : scrubValue(k, v as AttributeValue);
  }
  return out;
}

export class ScrubbingSpanProcessor implements SpanProcessor {
  onStart(span: Span, _parentContext: Context): void {
    try {
      this.wrapSetAttribute(span);
      this.wrapOtherWriters(span);
      this.scrubInitialState(span);
    } catch (e) {
      NetraLogger.error("ScrubbingSpanProcessor.onStart error:", e);
    }
  }

  /**
   * Attributes passed to startSpan() and the span name are set before
   * onStart, so the setAttribute wrapper never saw them (JS-SEC-021).
   */
  private scrubInitialState(span: Span): void {
    const attrs = (span as any).attributes;
    if (attrs && typeof attrs === "object") {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined) continue;
        const scrubbed = scrubValue(k, v as AttributeValue);
        if (scrubbed !== v) span.setAttribute(k, scrubbed);
      }
    }
    const name = (span as any).name;
    if (typeof name === "string") {
      const scrubbedName = scrubLabel(name);
      if (scrubbedName !== name) span.updateName(scrubbedName);
    }
  }

  /**
   * Events (including the exception event recordException adds), status
   * messages and renamed spans are scrubbed too (JS-SEC-021).
   */
  private wrapOtherWriters(span: Span): void {
    const s = span as any;
    const addEvent = s.addEvent?.bind(span);
    if (addEvent) {
      s.addEvent = (name: string, attributesOrTime?: unknown, time?: unknown) => {
        return addEvent(scrubLabel(name), scrubAttributes(attributesOrTime), time);
      };
    }
    const setStatus = s.setStatus?.bind(span);
    if (setStatus) {
      s.setStatus = (status: { code: number; message?: string }) =>
        setStatus(
          status && typeof status.message === "string"
            ? { ...status, message: scrubLabel(status.message) }
            : status,
        );
    }
    const updateName = s.updateName?.bind(span);
    if (updateName) {
      s.updateName = (name: string) => updateName(scrubLabel(name));
    }
  }

  onEnd(_span: ReadableSpan): void {}

  shutdown(): Promise<void> {
    return Promise.resolve();
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  private wrapSetAttribute(span: Span): void {
    const original: SetAttributeFn = span.setAttribute.bind(span);

    const patched = (key: string, value: AttributeValue): Span => {
      const scrubbed = scrubValue(key, value);
      try {
        return original(key, scrubbed);
      } catch {
        return span;
      }
    };

    (span as any).setAttribute = patched;
  }
}
