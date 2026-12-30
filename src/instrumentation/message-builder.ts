/**
 * Builders for the structured `input` / `output` span attributes.
 *
 * Each attribute holds a JSON array of `{"role", "content"}` messages, the only
 * place LLM messages are recorded. Tool calls are assistant entries whose
 * `content` is `{"name", "arguments"}` and tool results are `tool` entries; both
 * carry the call id as `tool_call_id` when there is one. Python parity:
 * `netra/instrumentation/message_builder.py`.
 */
import { NetraLogger } from "../netraLogger";
import { attributeMaxSize, JSON_ITEM_SEPARATOR, sliceText, toJson } from "./json-budget";

const TRUNCATION_ELLIPSIS = "...";
const TRUNCATION_MARKER_KEY = "__truncated__";
// Max re-measure rounds when shortening contents to fit.
const MAX_FIT_ROUNDS = 8;

/** One message of an `input` / `output` list. */
export interface TracedMessage {
  role: string;
  content: string;
  tool_call_id?: string;
  finish_reason?: string;
}

/**
 * Serialise message entries to a JSON array that fits the attribute size limit.
 *
 * Over the limit, long contents are shortened and marked truncated, every entry
 * keeping its place, so a long system prompt cannot push the user message out.
 * When even empty contents don't fit, the oldest entries are dropped. The
 * result is always valid JSON.
 */
export function buildMessages(entries: readonly object[]): string {
  const serialised = toJson(entries);
  const maxLen = attributeMaxSize();
  return serialised.length <= maxLen ? serialised : fitAll(entries, maxLen);
}

/** Build the entry for one tool call: `content` holds `{name, arguments}`, `tool_call_id` the call id. */
export function toolCallEntry(name: unknown, args: unknown, callId?: unknown): TracedMessage {
  // A call to a tool without parameters can come without args (Gemini). JSON drops an undefined
  // `arguments`, and without it the backend reads the call as the assistant's reply, so record `{}`.
  return withCallId({ role: "assistant", content: toJson({ name, arguments: args ?? {} }) }, callId);
}

/** Build the entry for one tool result, linked to its call by `tool_call_id`. */
export function toolResultEntry(result: unknown, callId?: unknown): TracedMessage {
  const content = typeof result === "string" ? result : toJson(result);
  return withCallId({ role: "tool", content }, callId);
}

/** Build one entry per OpenAI-style tool call (`{id, function: {name, arguments}}`). */
export function toolCallEntries(toolCalls: unknown): TracedMessage[] {
  if (!Array.isArray(toolCalls)) return [];
  const entries: TracedMessage[] = [];
  for (const call of toolCalls) {
    const fn = call?.function;
    if (!fn || typeof fn !== "object") continue;
    entries.push(toolCallEntry(fn.name ?? "", fn.arguments ?? "", call.id));
  }
  return entries;
}

interface StreamedToolCall {
  id: string;
  type: string;
  function: { name: string; arguments: string };
}

// The call each fragment index currently adds to, per `tool_calls` list being merged.
const openToolCalls = new WeakMap<object, Map<number, StreamedToolCall>>();

/**
 * Merge streamed OpenAI-style tool-call fragments into `message.tool_calls`, by fragment `index`:
 * the call id comes from the fragment that carries it, and the function name and arguments are
 * joined across fragments. A fragment with a new id starts a new call, since providers that
 * stream whole calls (Mistral) may repeat an index. Python parity: `merge_tool_call_deltas`.
 */
export function mergeToolCallDeltas(message: Record<string, unknown>, deltas: unknown): void {
  if (!Array.isArray(deltas)) return;
  if (!Array.isArray(message.tool_calls)) message.tool_calls = [];
  const calls = message.tool_calls as StreamedToolCall[];
  let open = openToolCalls.get(calls);
  if (!open) openToolCalls.set(calls, (open = new Map()));
  for (const delta of deltas) {
    if (!delta || typeof delta !== "object") continue;
    const index = Number(delta.index ?? 0);
    let call = open.get(index);
    if (!call || (delta.id && call.id && delta.id !== call.id)) {
      call = { id: "", type: "function", function: { name: "", arguments: "" } };
      calls.push(call);
      open.set(index, call);
    }
    if (delta.id) call.id = String(delta.id);
    const fn = delta.function;
    if (fn && typeof fn === "object") {
      call.function.name += fn.name ?? "";
      const args = fn.arguments;
      call.function.arguments += typeof args === "string" ? args : args == null ? "" : toJson(args);
    }
  }
}

function withCallId(entry: TracedMessage, callId: unknown): TracedMessage {
  if (callId) entry.tool_call_id = String(callId);
  return entry;
}

/** An entry's `content` as text that can be shortened, or undefined when it has none. */
function contentText(entry: object): string | undefined {
  const content = (entry as Record<string, unknown>).content;
  if (content === undefined || content === null) return undefined;
  return typeof content === "string" ? content : toJson(content);
}

/** Copy `entry` with `content` plus the ellipsis, marked as truncated. */
function withTruncatedContent(entry: object, content: string): object {
  return { ...entry, content: content + TRUNCATION_ELLIPSIS, [TRUNCATION_MARKER_KEY]: true };
}

/**
 * Shorten contents so `entries` fit in `maxLen`, keeping each entry in its position.
 *
 * When even empty contents don't fit, the oldest entries are dropped until the
 * rest take at most half of `maxLen`, leaving the other half for their
 * shortened contents.
 */
function fitAll(entries: readonly object[], maxLen: number): string {
  let texts = entries.map(contentText);
  let skeleton = entries.map((entry, i) =>
    texts[i] === undefined ? entry : withTruncatedContent(entry, ""),
  );
  if (toJson(skeleton).length > maxLen) {
    const keep = trailingFitCount(skeleton, Math.floor(maxLen / 2));
    NetraLogger.debug(
      `Kept the last ${keep} of ${entries.length} message(s) to fit the attribute size limit`,
    );
    if (keep === 0) return "[]";
    entries = entries.slice(-keep);
    texts = texts.slice(-keep);
    skeleton = skeleton.slice(-keep);
  }

  const sizes = texts.map((text) => (text === undefined ? 0 : toJson(text).length - '""'.length));
  let budget = maxLen - toJson(skeleton).length;
  for (let round = 0; round < MAX_FIT_ROUNDS && budget > 0; round++) {
    const limits = fairShares(sizes, budget);
    const fitted = entries.map((entry, i) => shorten(entry, texts[i], sizes[i], limits[i]));
    const serialised = toJson(fitted);
    const overflow = serialised.length - maxLen;
    if (overflow <= 0) return serialised;
    budget -= overflow;
  }
  return toJson(skeleton);
}

/** Split `budget` across `sizes`; sizes under an equal share stay whole. */
function fairShares(sizes: number[], budget: number): number[] {
  const limits = sizes.map(() => 0);
  let remaining = budget;
  let left = sizes.filter((size) => size > 0).length;
  const smallestFirst = sizes.map((_, i) => i).sort((a, b) => sizes[a] - sizes[b]);
  for (const i of smallestFirst) {
    if (!sizes[i]) continue;
    limits[i] = Math.min(sizes[i], Math.floor(remaining / left));
    remaining -= limits[i];
    left -= 1;
  }
  return limits;
}

/** Cut `entry`'s content to at most `limit` serialised characters. */
function shorten(entry: object, text: string | undefined, size: number, limit: number): object {
  if (text === undefined || limit >= size) return entry;
  return withTruncatedContent(entry, sliceText(text, fittingPrefixLength(text, limit)));
}

/**
 * The length of the longest prefix of `text` whose JSON-escaped form takes at most `limit` characters.
 *
 * Escaping widens characters unevenly (a control character takes six), so the
 * cut is searched for rather than scaled from the escaped size.
 */
function fittingPrefixLength(text: string, limit: number): number {
  let low = 0;
  let high = Math.min(text.length, limit);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (JSON.stringify(sliceText(text, mid)).length - '""'.length <= limit) low = mid;
    else high = mid - 1;
  }
  return low;
}

/** Count how many entries from the end of `entries` fit in a JSON array of `maxLen` characters. */
function trailingFitCount(entries: object[], maxLen: number): number {
  let budget = maxLen - "[]".length;
  let count = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    budget -= toJson(entries[i]).length + (count > 0 ? JSON_ITEM_SEPARATOR.length : 0);
    if (budget < 0) break;
    count += 1;
  }
  return count;
}
