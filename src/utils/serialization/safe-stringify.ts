import { Config } from "../../config";

export interface SafeStringifyOptions {
  /** Default: twice the attribute size limit, enough for the final cut to leave valid JSON that fills it. */
  maxLength?: number;
}

const DEFAULT_ATTRIBUTE_MAX_SIZE = 30_000;

/** The first `maxLength` characters. A plain slice() would keep the whole original in memory. */
export function cutText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return Buffer.from(text.slice(0, maxLength), "utf16le").toString("utf16le");
}

const TRUNCATED = '"[TRUNCATED]"';
/** Kept free in every open array or object, for the marker of what is left out and the closing bracket. */
const CONTAINER_RESERVE = `,${TRUNCATED}:${TRUNCATED}}`.length;
/** An item is started only when this much fits: the longest number, or the marker. */
const MIN_ITEM_LENGTH = 26;
/** Class instances with more own keys than this are summarized as `[ClassName]`. */
const MAX_INSTANCE_KEYS = 20;

/** `[Buffer 1048576 bytes]` for binary data, otherwise undefined (JS-MEM-007). */
function describeBinary(val: unknown): string | undefined {
  if (val === null || typeof val !== "object") return undefined;
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(val)) return `[Buffer ${val.length} bytes]`;
  if (ArrayBuffer.isView(val)) return `[${val.constructor?.name ?? "TypedArray"} ${val.byteLength} bytes]`;
  if (val instanceof ArrayBuffer) return `[ArrayBuffer ${val.byteLength} bytes]`;
  return undefined;
}

/** True when `val` has more than `limit` enumerable keys, without listing them all. */
function hasMoreKeysThan(val: object, limit: number): boolean {
  let n = 0;
  for (const _ in val) {
    if (++n > limit) return true;
  }
  return false;
}

/**
 * Writes what JSON.stringify would, but never more than `maxLength` characters.
 * JSON.stringify itself can't stop: it reads every item of an array.
 */
class BoundedJsonWriter {
  /** Characters left, without what the open arrays and objects have reserved. */
  private room: number;
  /** The arrays and objects being written, from the outermost in. */
  private readonly ancestors = new Set<object>();

  constructor(maxLength: number) {
    this.room = maxLength;
  }

  /** The JSON of `value`, or undefined where JSON.stringify leaves a value out. */
  write(value: unknown, key: string): string | undefined {
    // Before toJSON(), which turns a Buffer into an array with one number per byte.
    const binary = describeBinary(value);
    if (binary) return this.string(binary);
    const toJSON = (value as { toJSON?: unknown } | null | undefined)?.toJSON;
    const val = typeof toJSON === "function" ? toJSON.call(value, key) : value;

    switch (typeof val) {
      case "undefined":
        return undefined;
      case "string":
        return this.string(val);
      case "number":
      case "boolean":
        return this.text(JSON.stringify(val));
      case "bigint":
      case "symbol":
        return this.string(val.toString());
      case "function":
        return this.string(`[Function: ${val.name || "anonymous"}]`);
    }
    if (val === null) return this.text("null");
    if (val instanceof String || val instanceof Number || val instanceof Boolean) return this.write(val.valueOf(), key);
    if (this.ancestors.has(val)) return this.string("[Circular]");
    const name = val.constructor?.name;
    if (name && name !== "Object" && name !== "Array" && hasMoreKeysThan(val, MAX_INSTANCE_KEYS)) {
      return this.string(`[${name}]`);
    }
    if (this.room < CONTAINER_RESERVE + MIN_ITEM_LENGTH) return this.text(TRUNCATED);
    const roomBefore = this.room;
    this.room -= CONTAINER_RESERVE;
    this.ancestors.add(val);
    const text = Array.isArray(val) ? this.array(val) : this.object(val);
    // Only while it is written: the same object may come again next to this one.
    this.ancestors.delete(val);
    this.room = roomBefore - text.length;
    return text;
  }

  private array(items: unknown[]): string {
    const parts: string[] = [];
    for (let i = 0; i < items.length; i++) {
      if (this.room < MIN_ITEM_LENGTH) {
        parts.push(TRUNCATED);
        break;
      }
      this.room--; // the comma
      parts.push(this.write(items[i], String(i)) ?? this.text("null"));
    }
    return `[${parts.join(",")}]`;
  }

  private object(val: object): string {
    const parts: string[] = [];
    for (const key in val) {
      if (!Object.prototype.hasOwnProperty.call(val, key)) continue;
      const name = JSON.stringify(key);
      if (this.room < name.length + MIN_ITEM_LENGTH) {
        parts.push(`${TRUNCATED}:${TRUNCATED}`);
        break;
      }
      this.room -= name.length + 2; // the colon and the comma
      const text = this.write((val as Record<string, unknown>)[key], key);
      if (text === undefined) this.room += name.length + 2;
      else parts.push(`${name}:${text}`);
    }
    return `{${parts.join(",")}}`;
  }

  private text(text: string): string {
    this.room -= text.length;
    return text;
  }

  /** The string, cut to what fits. Escaping makes some characters longer. */
  private string(value: string): string {
    let length = Math.min(value.length, this.room);
    let text = JSON.stringify(value.slice(0, length));
    while (text.length > this.room && length > 0) {
      length = Math.min(length - 1, Math.floor((length * this.room) / text.length));
      text = JSON.stringify(value.slice(0, length));
    }
    return this.text(text);
  }
}

/**
 * Circular-reference-safe JSON serialization.
 *
 * Handles circular references, functions, symbols, bigints, binary data and
 * large class instances gracefully. Never throws.
 *
 * `maxLength` bounds the work as well as the result, also for a value that holds
 * the same objects many times: once the limit is reached, the rest of an array or object is replaced with one
 * "[TRUNCATED]" and not read, and the result is still valid JSON
 * (JS-MEM-007, JS-PERF-012).
 */
export function safeStringify(value: unknown, options?: SafeStringifyOptions): string {
  const attributeLimit = Config.SPAN_ATTRIBUTE_MAX_SIZE > 0 ? Config.SPAN_ATTRIBUTE_MAX_SIZE : DEFAULT_ATTRIBUTE_MAX_SIZE;
  const maxLength = options?.maxLength || attributeLimit * 2;

  if (typeof value === "string") return cutText(value, maxLength);
  if (value === null) return "null";
  if (value === undefined) return "undefined";

  const t = typeof value;
  if (t === "number" || t === "boolean") return String(value);
  if (t === "bigint") return value.toString();
  if (t === "symbol") return (value as symbol).toString();
  if (t === "function") return `[Function: ${(value as Function).name || "anonymous"}]`;

  const binary = describeBinary(value);
  if (binary) return binary;

  let result: string;
  try {
    result = new BoundedJsonWriter(maxLength).write(value, "") ?? "null";
  } catch {
    let name: string | undefined;
    try {
      name = (value as { constructor?: { name?: string } }).constructor?.name;
    } catch {
      // An object that can't even be read.
    }
    result = name ? `[Unserializable: ${name}]` : "[Unserializable]";
  }
  return result.length > maxLength ? result.slice(0, maxLength) : result;
}
