/**
 * Shared utility functions for instrumentation.
 * Handles setting OTel span attributes for LLM request/response tracing.
 */

import { Span, SpanStatusCode, context, type Context as OTelContext } from "@opentelemetry/api";
import { NetraLogger } from "../netraLogger";
import type { ResponseEnd } from "../utils/response-handler";
import { safeStringify } from "../utils/serialization";
import { toJson } from "./json-budget";
import {
  buildMessages,
  toolCallEntries,
  toolCallEntry,
  toolResultEntry,
  type TracedMessage,
} from "./message-builder";
import { SpanAttributes } from "./span-attributes";

export type { TracedMessage };

/**
 * Controls where native traces are sent.
 *
 * - `"netra"` -- Replace the SDK's default processors so traces go
 *   only to Netra. If the SDK does not expose the required APIs, falls back
 *   to additive mode (both Netra and native) and logs a warning.
 * - `"netra-strict"` (default) -- Same replacement as `"netra"`, but if the SDK APIs
 *   are unavailable the processor is **not** registered at all, ensuring
 *   traces never reach native even at the cost of no tracing.
 * - `"both"` -- The Netra processor is added alongside the native defaults;
 *   traces go to both Netra and native.
 *
 * Can also be set via the `NATIVE_TRACING_MODE` environment
 * variable using the same string values.
 */
export type NativeTracingMode = "both" | "netra" | "netra-strict";

const VALID_NATIVE_TRACING_MODES = new Set<string>(["both", "netra", "netra-strict"]);

export function parseNativeTracingEnv(name: string): NativeTracingMode | undefined {
  const val = process.env[name];
  if (val === undefined || val === "") return undefined;
  if (VALID_NATIVE_TRACING_MODES.has(val)) return val as NativeTracingMode;
  return undefined;
}

// Suppression
const SUPPRESS_INSTRUMENTATION_KEY = Symbol("netra.suppress_instrumentation");

export function shouldSuppressInstrumentation(): boolean {
  const ctx = context.active();
  return ctx.getValue(SUPPRESS_INSTRUMENTATION_KEY) === true;
}

/**
 * Return a new context derived from `ctx` (default: active) with
 * Netra instrumentation suppressed.  Wrappers that call the original
 * method within this context prevent nested google_genai spans (e.g.
 * Chat.sendMessage → generateContentInternal).
 */
export function createSuppressedContext(ctx?: OTelContext): OTelContext {
  return (ctx ?? context.active()).setValue(SUPPRESS_INSTRUMENTATION_KEY, true);
}

// Type Utilities — re-export from canonical location to avoid duplication
export { isPromise } from "../utils/response-handler";

/**
 * Define a non-enumerable, writable, configurable property on `target`.
 * Used to hide OTel internals (spans, contexts) from JSON.stringify
 * while keeping them accessible to instance methods.
 */
export function defineHidden<T>(target: object, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: false,
    configurable: true,
  });
}

export function isDict(v: unknown): v is Record<string, any> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function modelAsDict(obj: unknown): Record<string, unknown> {
  if (obj == null || typeof obj !== "object") return {};

  if (
    "toJSON" in obj &&
    typeof (obj as { toJSON?: unknown }).toJSON === "function"
  ) {
    return (obj as { toJSON: () => unknown }).toJSON() as Record<
      string,
      unknown
    >;
  }

  if (Object.getPrototypeOf(obj) === Object.prototype) {
    return { ...(obj as Record<string, unknown>) };
  }

  try {
    return JSON.parse(JSON.stringify(obj));
  } catch {
    return {};
  }
}

/** Most choices tracked for one streamed response. */
export const MAX_STREAM_CHOICES = 128;

/**
 * Whether a streamed `choice.index` is usable. A misbehaving server could
 * send a huge index, and filling the choices array up to it allocated memory
 * without bound (JS-MEM-009).
 */
export function isValidChoiceIndex(index: number): boolean {
  return Number.isInteger(index) && index >= 0 && index < MAX_STREAM_CHOICES;
}

/** The `traceContent` setting of the active Netra config, once one exists. */
let configuredTraceContent: boolean | undefined;

/** Set on the span of a stream the app stopped, aborted or dropped early. Python sends the same. */
export const CANCELLED_ATTRIBUTE = "netra.entity.cancelled";

/** Records on an LLM span how its response ended. On an error, `onError` has already recorded it. */
export function recordResponseEnd(span: Span, end: ResponseEnd): void {
  if (end === "ok") span.setStatus({ code: SpanStatusCode.OK });
  if (end === "cancelled") span.setAttribute(CANCELLED_ATTRIBUTE, true);
}

/** Set by `Config`; `undefined` falls back to the environment. */
export function setTraceContentEnabled(enabled: boolean | undefined): void {
  configuredTraceContent = enabled;
}

export function isTraceContentEnabled(): boolean {
  if (configuredTraceContent !== undefined) return configuredTraceContent;
  const raw =
    process.env.TRACELOOP_TRACE_CONTENT ??
    process.env.NETRA_TRACE_CONTENT ??
    "";
  return ["1", "true"].includes(String(raw).toLowerCase());
}

/**
 * Returns true if `value` represents meaningful content worth recording.
 * Guards against setting empty-string attributes on spans.
 */
export function hasContent(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

// Attribute Mapping (model params → span attributes)
const PARAM_ATTRIBUTE_MAP: Record<string, string> = {
  model: SpanAttributes.LLM_REQUEST_MODEL,
  temperature: SpanAttributes.LLM_REQUEST_TEMPERATURE,
  max_tokens: SpanAttributes.LLM_REQUEST_MAX_TOKENS,
  max_completion_tokens: SpanAttributes.LLM_REQUEST_MAX_TOKENS,
  max_output_tokens: SpanAttributes.LLM_REQUEST_MAX_TOKENS,
  max_tokens_to_sample: SpanAttributes.LLM_REQUEST_MAX_TOKENS,
  frequency_penalty: SpanAttributes.LLM_FREQUENCY_PENALTY,
  presence_penalty: SpanAttributes.LLM_PRESENCE_PENALTY,
  reasoning_effort: SpanAttributes.LLM_REQUEST_REASONING_EFFORT,
  stop: SpanAttributes.LLM_CHAT_STOP_SEQUENCES,
  stream: SpanAttributes.LLM_IS_STREAMING,
  top_p: SpanAttributes.LLM_REQUEST_TOP_P,
};

function setModelParams(span: Span, kwargs: Record<string, unknown>): void {
  for (const [key, attr] of Object.entries(PARAM_ATTRIBUTE_MAP)) {
    const value = kwargs[key];
    if (value !== undefined) {
      span.setAttribute(attr, value as any);
    }
  }
}

// Responses API item types that carry a tool call, mapped to the key holding its arguments.
const RESPONSE_TOOL_CALL_ARGUMENT_KEYS = new Map<unknown, string>([
  ["function_call", "arguments"],
  ["custom_tool_call", "input"],
]);
const RESPONSE_TOOL_OUTPUT_TYPES = new Set<unknown>(["function_call_output", "custom_tool_call_output"]);

/**
 * Extracts input messages for OpenAI-compatible request shapes:
 *   - "chat": messages[] (standard Chat Completions API)
 *   - "response": instructions + input (Responses API)
 *   - everything else: prompt string or embedding input
 *
 * Google GenAI and other providers with different shapes should build their
 * own TracedMessage[] and call writePromptAttributes directly.
 */
export function buildInputMessages(
  kwargs: Record<string, unknown>,
  requestType: string,
): TracedMessage[] {
  const messages: TracedMessage[] = [];

  if (requestType === "chat" || requestType === "beta") {
    if (hasContent(kwargs.system)) {
      const systemContent =
        typeof kwargs.system === "string"
          ? kwargs.system
          : safeStringify(kwargs.system);
      messages.push({ role: "system", content: systemContent });
    }

    const rawMessages = kwargs.messages;
    if (!Array.isArray(rawMessages)) return messages;
    for (const msg of rawMessages) {
      if (isDict(msg) && hasContent(msg.role)) {
        messages.push(...chatMessageEntries(msg));
      }
    }
  } else if (requestType === "response") {
    if (hasContent(kwargs.instructions)) {
      messages.push({ role: "system", content: String(kwargs.instructions) });
    }
    const input = kwargs.input;
    if (typeof input === "string" && input.length > 0) {
      messages.push({ role: "user", content: input });
    } else if (Array.isArray(input)) {
      for (const msg of input) {
        if (!isDict(msg)) continue;
        const argsKey = RESPONSE_TOOL_CALL_ARGUMENT_KEYS.get(msg.type);
        if (argsKey) {
          if (hasContent(msg.name) || hasContent(msg[argsKey])) {
            messages.push(toolCallEntry(msg.name ?? "", msg[argsKey] ?? "", msg.call_id));
          }
        } else if (RESPONSE_TOOL_OUTPUT_TYPES.has(msg.type)) {
          if (hasContent(msg.output)) {
            messages.push(toolResultEntry(msg.output, msg.call_id));
          }
        } else if (hasContent(msg.role) && hasContent(msg.content)) {
          messages.push({
            role: msg.role,
            content: safeStringify(msg.content),
          });
        }
      }
    }
  } else if (kwargs.prompt !== undefined) {
    // Legacy single-prompt (e.g.,completions)
    const content = String(kwargs.prompt);
    if (content.length > 0) {
      messages.push({ role: "user", content });
    }
  } else {
    // Embeddings / genericinput
    const input = kwargs.input ?? kwargs.inputs;
    if (hasContent(input)) {
      const content = safeStringify(input);
      messages.push({ role: "user", content });
    }
  }

  return messages;
}

const TOOL_BLOCK_TYPES = new Set(["tool_use", "tool_result"]);

function isToolBlock(block: unknown): block is Record<string, any> {
  return isDict(block) && TOOL_BLOCK_TYPES.has(block.type);
}

/** A message's content entry; a `tool` message is recorded as a tool result. */
function contentEntry(role: string, content: unknown, toolCallId: unknown): TracedMessage {
  return role === "tool"
    ? toolResultEntry(content, toolCallId)
    : { role, content: safeStringify(content) };
}

/**
 * Entries for one chat message: its content, then one entry per tool call.
 * Anthropic `tool_use` / `tool_result` content blocks and OpenAI-style
 * `tool_calls` become tool call and tool result entries of their own.
 */
function chatMessageEntries(msg: Record<string, any>): TracedMessage[] {
  const role = String(msg.role);
  const toolCallId = msg.tool_call_id ?? msg.toolCallId;
  const entries: TracedMessage[] = [];

  if (Array.isArray(msg.content)) {
    const contentBlocks = msg.content.filter((block) => !isToolBlock(block));
    if (contentBlocks.length > 0) {
      entries.push(contentEntry(role, contentBlocks, toolCallId));
    }
    for (const block of msg.content) {
      if (!isToolBlock(block)) continue;
      entries.push(
        block.type === "tool_use"
          ? toolCallEntry(block.name, block.input, block.id)
          : toolResultEntry(block.content ?? "", block.tool_use_id),
      );
    }
  } else if (hasContent(msg.content)) {
    entries.push(contentEntry(role, msg.content, toolCallId));
  }

  entries.push(...toolCallEntries(msg.tool_calls ?? msg.toolCalls));
  return entries;
}

/**
 * Extracts output messages for OpenAI-compatible response shapes:
 *   - choices[].message (Chat Completions API) — with optional tool_calls
 *   - output[].content[].text (Responses API)
 *   - content[] text/tool_use blocks (Anthropic-style)
 *   - scalar output_text shorthand
 *
 * Skips messages with empty content to avoid polluting traces.
 */
export function buildOutputMessages(
  response: Record<string, unknown>,
): TracedMessage[] {
  const messages: TracedMessage[] = [];

  // Priority 1: Chat Completions API (choices[]) — mutually exclusive with all others.
  // A response carrying choices[] is definitively a Chat Completions response; stop here.
  if (Array.isArray(response.choices)) {
    for (const choice of response.choices as Array<Record<string, any>>) {
      const msg = choice.message ?? choice.delta;
      if (!msg) continue;

      const choiceMessages: TracedMessage[] = [];
      if (hasContent(msg.content)) {
        choiceMessages.push({ role: msg.role || "assistant", content: messageContentText(msg.content) });
      } else if (hasContent(msg.refusal)) {
        choiceMessages.push({ role: msg.role || "assistant", content: String(msg.refusal) });
      }
      choiceMessages.push(...toolCallEntries(msg.tool_calls ?? msg.toolCalls));

      // finish_reason belongs to the choice; record it on the choice's last entry.
      const finishReason = choice.finish_reason ?? choice.finishReason;
      if (choiceMessages.length > 0 && finishReason) {
        choiceMessages[choiceMessages.length - 1].finish_reason = String(finishReason);
      }
      messages.push(...choiceMessages);
    }
    return messages;
  }

  // Priority 2: Responses API — output_text and/or output[].
  // output_text is a scalar shorthand that mirrors the text portions of output[].
  // When both are present, use output_text for text and output[] only for tool calls
  // to avoid duplicating the same text content.
  const hasOutputText =
    typeof response.output_text === "string" && response.output_text.length > 0;
  const hasOutputArray = Array.isArray(response.output);

  if (hasOutputText || hasOutputArray) {
    if (hasOutputText) {
      messages.push({
        role: "assistant",
        content: response.output_text as string,
      });
    }

    if (hasOutputArray) {
      for (const element of response.output as Array<Record<string, any>>) {
        const argsKey = RESPONSE_TOOL_CALL_ARGUMENT_KEYS.get(element.type);
        if (argsKey) {
          messages.push(toolCallEntry(element.name ?? "", element[argsKey] ?? "", element.call_id));
          continue;
        }
        if (!Array.isArray(element.content)) continue;
        for (const chunk of element.content as Array<Record<string, any>>) {
          // Only include text from output[] when output_text has not already covered it
          if (!hasOutputText && hasContent(chunk.text)) {
            messages.push({ role: "assistant", content: String(chunk.text) });
          }
          // output_text never contains refusals
          if (chunk.type === "refusal" && hasContent(chunk.refusal)) {
            messages.push({ role: "assistant", content: String(chunk.refusal) });
          }
          // Always capture tool_use blocks — output_text never contains these
          if (chunk.type === "tool_use" && chunk.name) {
            messages.push(toolCallEntry(chunk.name, chunk.input, chunk.id));
          }
        }
      }
    }
    return messages;
  }

  // Priority 3: Anthropic-style content[] blocks — only reached when neither
  // Chat Completions nor Responses API fields are present.
  if (Array.isArray(response.content)) {
    for (const block of response.content as Array<any>) {
      if (block.type === "text" && hasContent(block.text)) {
        messages.push({ role: "assistant", content: String(block.text) });
      } else if (block.type === "tool_use" && block.name) {
        messages.push(toolCallEntry(block.name, block.input, block.id));
      }
    }
  }

  return messages;
}

/**
 * A reply's `content` as text. Content chunks (Mistral) give the text of their
 * text chunks, or the chunks as JSON when none is text.
 */
function messageContentText(content: unknown): string {
  if (!Array.isArray(content)) return String(content);
  const texts = content
    .filter((chunk) => isDict(chunk) && chunk.type === "text" && typeof chunk.text === "string")
    .map((chunk) => chunk.text as string);
  return texts.length > 0 ? texts.join("") : toJson(content);
}

/** Records `messages` as the span's `input` list, unless content tracing is off. */
export function writePromptAttributes(
  span: Span,
  messages: TracedMessage[],
): void {
  if (messages.length === 0 || !isTraceContentEnabled()) return;
  span.setAttribute("input", buildMessages(messages));
}

/** Records `messages` as the span's `output` list, unless content tracing is off. */
export function writeCompletionAttributes(
  span: Span,
  messages: TracedMessage[],
): void {
  if (messages.length === 0 || !isTraceContentEnabled()) return;
  span.setAttribute("output", buildMessages(messages));
}

// Tool definition sanitizing (JS-SEC-005)

// Matched as suffixes of the key, lowercased with - and _ removed.
const SECRET_KEY_SUFFIXES = [
  "headers",
  "authorization",
  "cookie",
  "bearer",
  "token",
  "secret",
  "password",
  "passwd",
  "apikey",
  "accesskey",
  "secretkey",
  "privatekey",
  "apikeys",
  "accesskeys",
  "secretkeys",
  "privatekeys",
  "credential",
  "credentials",
  "secrets",
  "passwords",
];
// `max_tokens`, `maxTokens` and `MAX_TOKENS`, but not `minio_tokens`.
const TOKEN_LIMIT_KEY = /^(max|min|MAX|MIN)([-_]|(?=[A-Z]))/;
// Only the origin of these is kept: path and query often carry secrets.
const URL_KEY_SUFFIXES = ["url", "uri", "endpoint"];
export const REDACTED = "[REDACTED]";

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[-_]/g, "");
}

function isSecretToolKey(key: string, value: unknown): boolean {
  const k = normalizeKey(key);
  // A plural is a list of credentials or a count, such as `max_tokens` and `budget_tokens`.
  if (k.endsWith("tokens")) return typeof value !== "number" && !TOKEN_LIMIT_KEY.test(key);
  return SECRET_KEY_SUFFIXES.some((suffix) => k.endsWith(suffix));
}

function isUrlToolKey(key: string): boolean {
  const k = normalizeKey(key);
  return URL_KEY_SUFFIXES.some((suffix) => k.endsWith(suffix));
}

function urlOrigin(value: string): string {
  try {
    const origin = new URL(value).origin;
    return origin && origin !== "null" ? origin : REDACTED;
  } catch {
    return REDACTED;
  }
}

// Children of these schema keys are named by argument or type names, not secrets.
const SCHEMA_NAME_KEYS = new Set(["properties", "$defs", "definitions"]);

function redactSecrets(
  value: unknown,
  depth = 0,
  path = new WeakSet<object>(),
  keysAreSchemaNames = false,
): unknown {
  if (value === null || typeof value !== "object") return value;
  const obj = value as object;
  if (depth > 20 || path.has(obj)) return REDACTED;
  path.add(obj);
  try {
    if (Array.isArray(obj)) return obj.map((v) => redactSecrets(v, depth + 1, path));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (keysAreSchemaNames && v !== null && typeof v === "object") {
        out[k] = redactSecrets(v, depth + 1, path);
      } else if (isSecretToolKey(k, v) && v !== undefined && v !== null) {
        out[k] = REDACTED;
      } else if (isUrlToolKey(k) && typeof v === "string") {
        out[k] = urlOrigin(v);
      } else {
        out[k] = redactSecrets(v, depth + 1, path, SCHEMA_NAME_KEYS.has(k));
      }
    }
    return out;
  } finally {
    path.delete(obj);
  }
}

/** Returns a copy of a tool definition, or part of one, with its credentials replaced with "[REDACTED]". */
export function redactToolSecrets(definition: unknown): unknown {
  return redactSecrets(definition);
}

/** Returns a copy of a tool list that is safe to record, whether or not content tracing is on. */
export function sanitizeToolsForTrace(tools: unknown[]): unknown[] {
  return tools.map(redactToolSecrets);
}

// Request Attributes

/**
 * Records the request on the span. Never throws: recording must not fail
 * the app's call, and this runs before the request is sent (JS-PERF-005).
 */
export function setRequestAttributes(
  span: Span,
  kwargs: Record<string, unknown>,
  requestType: string,
  system: string,
): void {
  try {
    writeRequestAttributes(span, kwargs, requestType, system);
  } catch (e) {
    NetraLogger.debug(`netra.instrumentation.${system}: could not record request attributes`, e);
  }
}

function writeRequestAttributes(
  span: Span,
  kwargs: Record<string, unknown>,
  requestType: string,
  system: string,
): void {
  if (!span.isRecording()) return;

  // Core identifiers
  span.setAttribute(SpanAttributes.LLM_REQUEST_TYPE, requestType);
  span.setAttribute(SpanAttributes.LLM_SYSTEM, system);

  if (kwargs.model) {
    span.setAttribute(SpanAttributes.LLM_REQUEST_MODEL, String(kwargs.model));
  }

  // Standard model parameters
  setModelParams(span, kwargs);

  // Tool definitions — recorded with content tracing off too; credentials always redacted (JS-SEC-005)
  if (Array.isArray(kwargs.tools)) {
    span.setAttribute("tools", safeStringify(sanitizeToolsForTrace(kwargs.tools)));
  }

  // Reasoning config
  if (kwargs.reasoning !== undefined) {
    span.setAttribute(
      SpanAttributes.LLM_REQUEST_REASONING,
      safeStringify(kwargs.reasoning),
    );
  }

  if (isTraceContentEnabled()) {
    const messages = buildInputMessages(kwargs, requestType);
    writePromptAttributes(span, messages);

    // Legacy: FIMsuffix
    if (kwargs.suffix !== undefined) {
      span.setAttribute(
        "llm.request.suffix",
        safeStringify(kwargs.suffix),
      );
    }
  }
}

// Response Attributes
export function setResponseAttributes(
  span: Span,
  response: Record<string, unknown>,
): void {
  if (!span.isRecording()) return;

  // ResponseID
  if (response.id) {
    span.setAttribute("llm.response.id", String(response.id));
  }

  // Model
  const model = response.model || (response.response_metadata as any)?.model;
  if (model) {
    span.setAttribute(SpanAttributes.LLM_RESPONSE_MODEL, String(model));
  }

  // Token usage
  setUsageAttributes(span, response);

  // Finish reason (from first choice)
  setFinishReason(span, response);

  // Embeddingmetadata
  setEmbeddingResponseMeta(span, response);

  if (isTraceContentEnabled()) {
    const messages = buildOutputMessages(response);
    writeCompletionAttributes(span, messages);
  }
}

// Response Sub-helpers
function setFinishReason(span: Span, response: Record<string, unknown>): void {
  if (response.stop_reason) {
    span.setAttribute(
      SpanAttributes.LLM_RESPONSE_FINISH_REASON,
      String(response.stop_reason),
    );
    span.setAttribute("gen_ai.response.finish_reason", String(response.stop_reason));
  }

  const choices = response.choices as
    | Array<Record<string, unknown>>
    | undefined;
  if (Array.isArray(choices) && choices.length > 0) {
    const reason = choices[0].finish_reason ?? choices[0].finishReason;
    if (reason) {
      span.setAttribute(SpanAttributes.LLM_RESPONSE_FINISH_REASON, String(reason));
      span.setAttribute("gen_ai.response.finish_reason", String(reason));
    }
  }

  // Responses API: why an incomplete response stopped (e.g. max_output_tokens, content_filter).
  const incompleteReason = (response.incomplete_details as { reason?: unknown } | null | undefined)?.reason;
  if (incompleteReason) {
    span.setAttribute(SpanAttributes.LLM_RESPONSE_FINISH_REASON, String(incompleteReason));
    span.setAttribute("gen_ai.response.finish_reason", String(incompleteReason));
  }
}

// OpenAI splits GPT-5.6+ cache writes by TTL; each tier is billed at a different rate.
const CACHE_WRITE_TTL_ATTRIBUTES = {
  ttl_30m_tokens: SpanAttributes.LLM_USAGE_CACHE_CREATION_INPUT_TOKENS_30M,
  ttl_12h_tokens: SpanAttributes.LLM_USAGE_CACHE_CREATION_INPUT_TOKENS_12H,
} as const;

/**
 * Records OpenAI's per-TTL cache-write split from an input/prompt tokens
 * details object. A tier reported as 0 is recorded; a missing or non-numeric
 * tier is skipped.
 */
export function setCacheWriteTtlAttributes(
  span: Span,
  inputTokensDetails: unknown,
): void {
  if (!isDict(inputTokensDetails)) return;
  const breakdown: unknown = inputTokensDetails.cache_write_tokens_details;
  if (!isDict(breakdown)) return;
  for (const [field, attribute] of Object.entries(CACHE_WRITE_TTL_ATTRIBUTES)) {
    const tokens: unknown = breakdown[field];
    if (typeof tokens === "number") span.setAttribute(attribute, tokens);
  }
}

function setUsageAttributes(
  span: Span,
  response: Record<string, unknown>,
): void {
  const usage = (response.usage ?? response.usage_metadata) as
    | Record<string, unknown>
    | undefined;
  if (!usage) return;

  const promptTokens = usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokens;
  if (promptTokens !== undefined) {
    span.setAttribute(
      SpanAttributes.LLM_USAGE_PROMPT_TOKENS,
      Number(promptTokens),
    );
  }

  const completionTokens = usage.completion_tokens ?? usage.output_tokens ?? usage.completionTokens;
  if (completionTokens !== undefined) {
    span.setAttribute(
      SpanAttributes.LLM_USAGE_COMPLETION_TOKENS,
      Number(completionTokens),
    );
  }

  const totalTokens = usage.total_tokens ?? usage.totalTokens;
  if (totalTokens !== undefined) {
    span.setAttribute(
      SpanAttributes.LLM_USAGE_TOTAL_TOKENS,
      Number(totalTokens),
    );
  }

  const cacheReadTokens =
    usage.cache_read_input_tokens ??
    (
      (usage.prompt_tokens_details ?? usage.input_tokens_details) as
        | { cached_tokens?: unknown }
        | undefined
    )?.cached_tokens;
  if (cacheReadTokens !== undefined) {
    span.setAttribute(
      SpanAttributes.LLM_USAGE_CACHE_READ_INPUT_TOKENS,
      Number(cacheReadTokens),
    );
  }

  const cacheCreationTokens =
    usage.cache_creation_input_tokens ??
    (
      (usage.prompt_tokens_details ?? usage.input_tokens_details) as
        | { cache_write_tokens?: unknown }
        | undefined
    )?.cache_write_tokens;
  if (cacheCreationTokens !== undefined) {
    span.setAttribute(
      SpanAttributes.LLM_USAGE_CACHE_CREATION_INPUT_TOKENS,
      Number(cacheCreationTokens),
    );
  }
  setCacheWriteTtlAttributes(
    span,
    usage.prompt_tokens_details ?? usage.input_tokens_details,
  );

  const reasoningTokens = (
    (usage.completion_tokens_details ?? usage.output_tokens_details) as
      | { reasoning_tokens?: unknown }
      | undefined
  )?.reasoning_tokens;
  if (reasoningTokens !== undefined) {
    span.setAttribute(
      SpanAttributes.LLM_USAGE_REASONING_TOKENS,
      Number(reasoningTokens),
    );
  }
}

function setEmbeddingResponseMeta(
  span: Span,
  response: Record<string, unknown>,
): void {
  const data = response.data as Array<unknown> | undefined;
  if (!Array.isArray(data) || data.length === 0) return;

  span.setAttribute("llm.response.embedding_count", data.length);

  const firstItem = data[0] as Record<string, unknown>;
  const embedding = firstItem?.embedding;
  if (Array.isArray(embedding)) {
    span.setAttribute("llm.response.embedding_dimensions", embedding.length);
  } else if (typeof embedding === "string") {
    // encoding_format "base64": packed float32 values, 4 bytes each.
    span.setAttribute(
      "llm.response.embedding_dimensions",
      Buffer.byteLength(embedding, "base64") / 4,
    );
  }
}
