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

// Attribute names are split into parts on separators and camelCase, so `netra.span.type`
// and `max_tokens` are kept while `dbPassword` and `openaiApiKey` are scrubbed (JS-SEC-021).
const SENSITIVE_KEY_PARTS = new Set(["pwd", "auth", "authorization", "bearer", "cookie", "cookies"]);
// A part containing one of these is sensitive (`passwordHash`, `jwtsecret`, `x-apikey`).
const SENSITIVE_KEY_STEMS = /password|passwd|passphrase|secret|credential|apikey|privatekey|accesstoken|refreshtoken|authtoken/;
// `key` and `token` are sensitive only after one of these (`signing_key`, not `cache.key`).
const SECRET_QUALIFIERS = new Set([
  "api",
  "private",
  "secret",
  "encryption",
  "signing",
  "access",
  "auth",
  "refresh",
  "session",
  "id",
  "client",
  "license",
  "subscription",
  "master",
  "csrf",
  "jwt",
  "oauth",
  "bearer",
]);

const SCRUB_REPLACEMENT = "[SCRUBBED]";

// JSON nested deeper than this (counting JSON inside JSON strings) is scrubbed as plain text.
const MAX_JSON_DEPTH = 100;

const JSON_CONTAINER_START = /^\s*[[{]/;

class JsonTooDeepError extends Error {}

type SetAttributeFn = (key: string, value: AttributeValue) => Span;

function keyParts(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function isSensitiveKey(key: string): boolean {
  const parts = keyParts(key);
  return parts.some(
    (part, i) =>
      SENSITIVE_KEY_PARTS.has(part) ||
      SENSITIVE_KEY_STEMS.test(part) ||
      ((part === "key" || part === "token") && i > 0 && SECRET_QUALIFIERS.has(parts[i - 1])),
  );
}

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

// Words that make a key inside JSON (tool arguments, message lists) sensitive.
const SENSITIVE_JSON_KEY_WORDS = new Set([
  "password",
  "passwd",
  "pwd",
  "secret",
  "secrets",
  "credential",
  "credentials",
  "cookie",
  "authorization",
  "bearer",
]);
// Keys sensitive only as a whole, so that e.g. `author` or `max_tokens` are kept.
const SENSITIVE_JSON_KEYS = new Set(["auth", "apikey", "token"]);
// `<qualifier>_key` / `<qualifier>_token`, e.g. `api_key`, `accessToken`, but not `keyword` or `sort_key`.
const SENSITIVE_KEY_QUALIFIERS = new Set([
  "api",
  "private",
  "secret",
  "access",
  "refresh",
  "session",
  "id",
  "auth",
  "client",
  "encryption",
  "signing",
]);

/**
 * Whether a key inside JSON holds a credential. Matched by whole words of the key (`dbPassword`,
 * `x-api-key`, `access_token`), so ordinary
 * argument names such as `author`, `keyword` or `timespan` keep their values.
 */
function isSensitiveJsonKey(key: string): boolean {
  const normalized = key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (SENSITIVE_JSON_KEYS.has(normalized)) return true;
  const words = normalized.split("_");
  if (words.some((word) => SENSITIVE_JSON_KEY_WORDS.has(word))) return true;
  const last = words[words.length - 1];
  return (
    (last === "key" || last === "token") &&
    words.length > 1 &&
    SENSITIVE_KEY_QUALIFIERS.has(words[words.length - 2])
  );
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
 * Scrub a parsed JSON object: a sensitive key's value is replaced, as for attribute keys,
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
    const scrubbed = isSensitiveJsonKey(key) && typeof item !== "object"
      ? SCRUB_REPLACEMENT
      : scrubJsonValue(item, depth + 1);
    changed ||= newKey !== key || scrubbed !== item;
    result[newKey] = scrubbed;
  }
  return changed ? result : obj;
}

function scrubDict(obj: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    result[k] = scrubAny(k, v);
  }
  return result;
}

function scrubList(arr: unknown[]): unknown[] {
  return arr.map((item) => {
    if (typeof item === "string") return scrubText(item);
    if (Array.isArray(item)) return scrubList(item);
    if (typeof item === "object" && item !== null) {
      return scrubDict(item as Record<string, unknown>);
    }
    return item;
  });
}

function scrubAny(key: string, value: unknown): unknown {
  if (isSensitiveKey(key) && typeof value !== "object" && !Array.isArray(value)) {
    return SCRUB_REPLACEMENT;
  }
  if (typeof value === "string") return scrubText(value);
  if (Array.isArray(value)) return scrubList(value);
  if (typeof value === "object" && value !== null) {
    return scrubDict(value as Record<string, unknown>);
  }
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

function scrubAttributes(attrs: unknown): unknown {
  if (!attrs || typeof attrs !== "object" || Array.isArray(attrs)) return attrs;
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
      const scrubbedName = scrubStringValue(name);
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
        return addEvent(name, scrubAttributes(attributesOrTime), time);
      };
    }
    const setStatus = s.setStatus?.bind(span);
    if (setStatus) {
      s.setStatus = (status: { code: number; message?: string }) =>
        setStatus(
          status && typeof status.message === "string"
            ? { ...status, message: scrubStringValue(status.message) }
            : status,
        );
    }
    const updateName = s.updateName?.bind(span);
    if (updateName) {
      s.updateName = (name: string) => updateName(typeof name === "string" ? scrubStringValue(name) : name);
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
