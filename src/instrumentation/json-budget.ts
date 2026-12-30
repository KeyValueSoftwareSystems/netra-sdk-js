/**
 * Helpers for encoding span content as JSON within the attribute size limit.
 *
 * Content attributes (`input` / `output`) hold a JSON array of
 * `{"role", "content"}` entries. A cut JSON string is unreadable, so these
 * helpers shorten the content itself before encoding, keeping the attribute
 * valid JSON however large the content is.
 */
import { Config } from "../config";
import { safeStringify } from "../utils/serialization";

// Used when NETRA_SPAN_ATTRIBUTE_MAX_SIZE is not a positive number; matches Config's default.
const DEFAULT_ATTRIBUTE_MAX_SIZE = 30000;
// Separator `JSON.stringify` puts between array items; used when arrays are assembled from pre-encoded items.
export const JSON_ITEM_SEPARATOR = ",";

// A data URL's header (`data:<mime>;base64,`) is short; only this many leading
// characters are scanned for its comma so a large non-data-URL string is not walked.
const MAX_DATA_URL_HEADER_LEN = 256;

/** The attribute length limit content capture budgets against. */
export function attributeMaxSize(): number {
  const size = Config.SPAN_ATTRIBUTE_MAX_SIZE;
  return Number.isFinite(size) && size > 0 ? size : DEFAULT_ATTRIBUTE_MAX_SIZE;
}

/** Join already-encoded JSON values into a JSON array, formatted as `JSON.stringify` would. */
export function joinJsonArray(encodedItems: string[]): string {
  return "[" + encodedItems.join(JSON_ITEM_SEPARATOR) + "]";
}

/** Cut `text` to at most `maxLen` UTF-16 units without splitting a surrogate pair. */
export function sliceText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  let end = Math.max(maxLen, 0);
  const lastCode = text.charCodeAt(end - 1);
  if (end > 0 && lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/**
 * JSON-encode `value` as valid JSON, whatever it holds.
 *
 * Functions, symbols and bigints become strings; anything `JSON.stringify`
 * still cannot encode is recorded as a JSON string of its `safeStringify` text.
 */
export function toJson(value: unknown): string {
  try {
    const json = JSON.stringify(value, (_key, val) => {
      if (typeof val === "bigint") return val.toString();
      if (typeof val === "function") return `[Function: ${val.name || "anonymous"}]`;
      if (typeof val === "symbol") return val.toString();
      return val;
    });
    if (json !== undefined) return json;
  } catch {
    // Fall through to a string rendering below.
  }
  return JSON.stringify(safeStringify(value));
}

/**
 * JSON-encode `entry`, shortening its `content` until the encoding fits `maxLen`.
 *
 * Escaping makes the encoded content longer than the raw text (quotes,
 * backslashes and control characters), so the content is cut in proportion to
 * how far over the limit the encoding is and re-encoded.
 *
 * @returns The encoded entry, or undefined when not even an empty `content` fits.
 */
export function encodeEntryWithin<T extends { content: string }>(
  entry: T,
  maxLen: number,
): string | undefined {
  let content = entry.content;
  const overhead = JSON.stringify({ ...entry, content: "" }).length;
  if (overhead > maxLen) return undefined;
  const contentBudget = maxLen - overhead;
  for (;;) {
    const encoded = JSON.stringify({ ...entry, content });
    const encodedContentLen = encoded.length - overhead;
    if (encodedContentLen <= contentBudget) return encoded;
    const keep = Math.floor((content.length * contentBudget) / encodedContentLen);
    content = sliceText(content, Math.min(keep, content.length - 1));
  }
}

/** Characters of string content one copy may still keep, shared across the whole walk. */
export class CharBudget {
  constructor(public remaining: number) {}

  /** Return as much of `text` as the budget still allows, and charge it. */
  take(text: string): string {
    const kept = sliceText(text, this.remaining);
    this.remaining -= kept.length;
    return kept;
  }
}

/**
 * Return a short placeholder if `value` is a base64 data URL, else undefined.
 * `data:image/png;base64,...` becomes `[image]`; any other media type becomes `[file]`.
 */
function dataUrlPlaceholder(value: string): string | undefined {
  if (!value.startsWith("data:")) return undefined;
  const headerEnd = value.slice(0, MAX_DATA_URL_HEADER_LEN).indexOf(",");
  if (headerEnd === -1 || !value.slice(0, headerEnd).endsWith(";base64")) {
    return undefined;
  }
  return value.startsWith("data:image/") ? "[image]" : "[file]";
}

/**
 * Copy `value` with every base64 data URL replaced by a short placeholder.
 *
 * Image parts usually carry their bytes as base64 data URLs; serialising those
 * in full only for the attribute length limit to cut them leaves unreadable
 * base64 on the span. When a `budget` is given, all the strings in the copy
 * together keep at most that many characters, and array items past the point
 * it runs out are left out, so serialising the copy never encodes more text
 * than the attribute could hold, however the content is split into parts.
 * The caller's objects are never mutated.
 */
export function withoutInlineData(
  value: unknown,
  budget?: CharBudget,
  seen = new WeakSet<object>(),
): unknown {
  if (typeof value === "string") {
    const placeholder = dataUrlPlaceholder(value);
    if (placeholder !== undefined) {
      if (budget) budget.remaining -= placeholder.length;
      return placeholder;
    }
    return budget ? budget.take(value) : value;
  }
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);

  let copy: unknown = value;
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    for (const item of value) {
      if (budget && budget.remaining <= 0) break;
      items.push(withoutInlineData(item, budget, seen));
    }
    copy = items;
  } else if (isPlainObject(value)) {
    copy = Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, withoutInlineData(item, budget, seen)]),
    );
  }
  seen.delete(value);
  return copy;
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
