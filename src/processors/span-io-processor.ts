import { AttributeValue, Attributes, Context, Span, TimeInput } from "@opentelemetry/api";
import { ReadableSpan, SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { Config } from "../config";
import { buildMessages, toolCallEntry } from "../instrumentation/message-builder";
import { isTraceContentEnabled, REDACTED, sanitizeToolsForTrace } from "../instrumentation/utils";
import { NetraLogger } from "../netraLogger";

// Failsafe for third-party instrumentations (e.g. Traceloop) that still emit indexed
// gen_ai.prompt(s).N.* / gen_ai.completion(s).N.* keys. Those keys are folded into the
// structured `input` / `output` lists and are never written to the span.
const _INDEXED_MESSAGE_RE = /^gen_ai\.(prompts?|completions?)\.(\d+)\.(.+)$/;
const _TOOL_CALL_FIELD_RE = /^tool_calls\.(\d+)\.(.+)$/;

const _TRACELOOP_PREFIX = "traceloop.";
const _NETRA_PREFIX = "netra.";

const _USAGE_INPUT_TOKENS = "gen_ai.usage.input_tokens";
const _USAGE_PROMPT_TOKENS = "gen_ai.usage.prompt_tokens";
const _USAGE_OUTPUT_TOKENS = "gen_ai.usage.output_tokens";
const _USAGE_COMPLETION_TOKENS = "gen_ai.usage.completion_tokens";

const NETRA_USER_INPUT = "netra.user.input";
const NETRA_USER_OUTPUT = "netra.user.output";

const NETRA_ROOT_INPUT = "netra.root.input";
const NETRA_ROOT_OUTPUT = "netra.root.output";

const NETRA_ENTITY_INPUT = "netra.entity.input";
const NETRA_ENTITY_OUTPUT = "netra.entity.output";

/**
 * Longest entity input/output JSON parsed to extract `inputs`/`outputs`.
 * Larger values are kept as-is and cut by the serialization layer, instead of
 * being parsed and re-stringified in full (JS-PERF-012).
 */
const maxParseLen = (): number => Config.SPAN_ATTRIBUTE_MAX_SIZE * 2;

/** One prompt/completion field, cut to the attribute size limit (JS-MEM-006). */
function capField(value: AttributeValue): string {
  const str = String(value);
  const max = Config.SPAN_ATTRIBUTE_MAX_SIZE;
  if (str.length <= max) return str;
  // A plain slice() would keep the whole original string alive; copy the kept part instead.
  return Buffer.from(str.slice(0, max), "utf16le").toString("utf16le");
}

/**
 * Keys that carry prompts, completions, function I/O or other user content.
 * With traceContent disabled they are dropped by the outermost setAttribute
 * wrapper, cleared at span start, and dropped again at export by
 * gateContentAttributes for attributes written directly (JS-SEC-004).
 */
const CONTENT_KEYS = new Set<string>([
  "input",
  "output",
  "conversation",
  NETRA_USER_INPUT,
  NETRA_USER_OUTPUT,
  NETRA_ROOT_INPUT,
  NETRA_ROOT_OUTPUT,
  NETRA_ENTITY_INPUT,
  NETRA_ENTITY_OUTPUT,
  "traceloop.entity.input",
  "traceloop.entity.output",
  "llm.request.suffix",
  "netra.mcp.data",
  "netra.custom.data",
  // OpenTelemetry GenAI semantic-convention content keys. Traceloop's LangChain
  // callback handler writes these, and Traceloop 0.27 does not turn content off
  // for its LangChain instrumentation when traceContent is false.
  "gen_ai.prompt",
  "gen_ai.completion",
  "gen_ai.input.messages",
  "gen_ai.output.messages",
  "gen_ai.system_instructions",
  "gen_ai.tool.definitions",
  "gen_ai.tool.call.arguments",
  "gen_ai.tool.call.result",
]);
// Vercel AI SDK telemetry (experimental_telemetry) content keys.
const _AI_SDK_CONTENT_RE =
  /^ai\.(prompt(\..+)?|response\.(text|object|toolCalls|reasoning\w*)|result\.(text|object|toolCalls)|toolCall\.(args|input|result|output)|values?|embeddings?)$/;

const GEN_AI_TOOL_DEFINITIONS = "gen_ai.tool.definitions";
const CONTENT_PLACEHOLDERS: Readonly<Record<string, string>> = {
  input: "",
  output: "",
  conversation: "[]",
};

export function isContentAttributeKey(key: string): boolean {
  return (
    CONTENT_KEYS.has(key) ||
    // Every field, not only role/content: they are all folded into input / output.
    _INDEXED_MESSAGE_RE.test(key) ||
    _AI_SDK_CONTENT_RE.test(key)
  );
}

function sanitizeToolDefinitionsJson(raw: string): string {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? JSON.stringify(sanitizeToolsForTrace(parsed)) : REDACTED;
  } catch {
    return REDACTED;
  }
}

// Export-time gate for attributes written without setAttribute; undefined means already safe.
export function gateContentAttributes(
  attrs: Attributes,
  contentEnabled: boolean = isTraceContentEnabled(),
): Attributes | undefined {
  let out: Attributes | undefined;
  for (const [key, value] of Object.entries(attrs)) {
    if (!contentEnabled && isContentAttributeKey(key)) {
      const placeholder = CONTENT_PLACEHOLDERS[key];
      if (placeholder === undefined) {
        out ??= { ...attrs };
        delete out[key];
      } else if (value !== placeholder) {
        out ??= { ...attrs };
        out[key] = placeholder;
      }
    } else if (key === GEN_AI_TOOL_DEFINITIONS && typeof value === "string") {
      const sanitized = sanitizeToolDefinitionsJson(value);
      if (sanitized !== value) {
        out ??= { ...attrs };
        out[key] = sanitized;
      }
    }
  }
  return out;
}

type SetAttributeFn = (key: string, value: AttributeValue) => Span;

/** Message fields folded from indexed keys, by message index. */
type IndexedMessages = Map<number, Record<string, string>>;

function byIndex<T>(map: Map<number, T>): T[] {
  return [...map.keys()].sort((a, b) => a - b).map((index) => map.get(index)!);
}

/**
 * Serialise folded messages to a JSON array ordered by index.
 *
 * Folded `tool_calls.J.*` fields become one tool-call entry each, after the message they belong to.
 */
function buildFoldedMessages(indexMap: IndexedMessages): string {
  const entries: object[] = [];
  for (const fields of byIndex(indexMap)) {
    const message: Record<string, string> = {};
    const toolCalls = new Map<number, Record<string, string>>();
    for (const [field, value] of Object.entries(fields)) {
      const toolCallField = _TOOL_CALL_FIELD_RE.exec(field);
      if (toolCallField) {
        const callIndex = parseInt(toolCallField[1], 10);
        toolCalls.set(callIndex, { ...toolCalls.get(callIndex), [toolCallField[2]]: value });
      } else {
        message[field] = value;
      }
    }
    if ("content" in message || toolCalls.size === 0) entries.push(message);
    for (const call of byIndex(toolCalls)) {
      entries.push(toolCallEntry(call.name ?? "", call.arguments ?? "", call.id));
    }
  }
  return buildMessages(entries);
}

/** Fold indexed message keys passed at span creation, which bypass the wrapped `setAttribute`. */
function foldCreationAttributes(span: Span): void {
  const attrs: Record<string, AttributeValue> | undefined = (span as any).attributes;
  if (!attrs) return;
  for (const key of Object.keys(attrs)) {
    if (!_INDEXED_MESSAGE_RE.test(key)) continue;
    const value = attrs[key];
    delete attrs[key];
    span.setAttribute(key, value);
  }
}

function extractTraceloopInput(raw: AttributeValue): string {
  try {
    const str = String(raw);
    if (typeof raw === "string" && str.length > maxParseLen()) return str;
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    const payload =
      parsed && typeof parsed === "object" && "inputs" in parsed
        ? (parsed as Record<string, unknown>).inputs
        : parsed;
    return typeof payload === "string" ? payload : JSON.stringify(payload);
  } catch {
    return String(raw);
  }
}

function extractTraceloopOutput(raw: AttributeValue): string {
  try {
    const str = String(raw);
    if (typeof raw === "string" && str.length > maxParseLen()) return str;
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    const payload =
      parsed && typeof parsed === "object" && "outputs" in parsed
        ? (parsed as Record<string, unknown>).outputs
        : parsed;
    return typeof payload === "string" ? payload : JSON.stringify(payload);
  } catch {
    return String(raw);
  }
}

function isEmpty(v: unknown): boolean {
  return v === undefined || v === null || v === "";
}

export class SpanIOProcessor implements SpanProcessor {
  /**
   * @param traceContent Whether content may be recorded. When omitted, the
   *   current `traceContent` setting is read on every write.
   */
  constructor(private readonly traceContent?: boolean) {}

  private _contentEnabled(): boolean {
    return this.traceContent ?? isTraceContentEnabled();
  }

  onStart(span: Span, _parentContext: Context): void {
    try {
      const attrs = (span as any).attributes ?? {};
      if (!this._contentEnabled()) {
        for (const key of Object.keys(attrs)) {
          if (isContentAttributeKey(key)) delete attrs[key];
        }
      }
      if (!("input" in attrs)) {
        span.setAttribute("input", "");
      }
      if (!("output" in attrs)) {
        span.setAttribute("output", "");
      }
      if (!("conversation" in attrs)) {
        span.setAttribute("conversation", JSON.stringify([]));
      }
      this._wrapSetAttribute(span);
      foldCreationAttributes(span);
    } catch (e) {
      NetraLogger.error("SpanIOProcessor.onStart failed:", e);
    }
  }

  onEnd(_span: ReadableSpan): void {}

  shutdown(): Promise<void> {
    return Promise.resolve();
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  private _wrapSetAttribute(span: Span): void {
    const original: SetAttributeFn = span.setAttribute.bind(span);

    const prompts: IndexedMessages = new Map();
    const completions: IndexedMessages = new Map();

    let genAiOwnsInput = false;
    let genAiOwnsOutput = false;

    let userOwnsInput = false;
    let userOwnsOutput = false;
    let rootOwnsInput = false;
    let rootOwnsOutput = false;

    const inputLocked = (): boolean => rootOwnsInput || userOwnsInput;

    const outputLocked = (): boolean => rootOwnsOutput || userOwnsOutput;

    // Folded messages are written when the span ends, so an owned side counts as set.
    const inputIsEmpty = (): boolean =>
      !genAiOwnsInput && isEmpty(((span as any).attributes ?? {})["input"]);

    const outputIsEmpty = (): boolean =>
      !genAiOwnsOutput && isEmpty(((span as any).attributes ?? {})["output"]);

    const writeFoldedMessages = (): void => {
      if (!this._contentEnabled()) return;
      if (genAiOwnsInput && prompts.size > 0 && !inputLocked()) {
        original("input", buildFoldedMessages(prompts));
      }
      if (genAiOwnsOutput && completions.size > 0 && !outputLocked()) {
        original("output", buildFoldedMessages(completions));
      }
    };

    const patched = (key: string, value: AttributeValue): Span => {
      try {
        // Priority 0: traceContent disabled → content never reaches the span.
        if (!this._contentEnabled() && isContentAttributeKey(key)) {
          return span;
        }

        // Priority 1: netra.root.input/output (setRootInput/setRootOutput)
        if (key === NETRA_ROOT_INPUT) {
          rootOwnsInput = true;
          return original("input", value);
        }
        if (key === NETRA_ROOT_OUTPUT) {
          rootOwnsOutput = true;
          return original("output", value);
        }

        // Priority 2: netra.user.input/output (setInput/setOutput)
        if (key === NETRA_USER_INPUT) {
          if (!rootOwnsInput) {
            userOwnsInput = true;
            return original("input", value);
          }
          return span;
        }
        if (key === NETRA_USER_OUTPUT) {
          if (!rootOwnsOutput) {
            userOwnsOutput = true;
            return original("output", value);
          }
          return span;
        }

        // Priority 3: direct "input"/"output" (decorator auto-capture).
        // An explicit write wins over messages folded from indexed keys.
        if (key === "input") {
          if (!inputLocked()) {
            genAiOwnsInput = false;
            return original("input", value);
          }
          return span;
        }
        if (key === "output") {
          if (!outputLocked()) {
            genAiOwnsOutput = false;
            return original("output", value);
          }
          return span;
        }

        // Priority 4: gen_ai / traceloop instrumentation

        // 1. gen_ai.prompt(s).N.* / gen_ai.completion(s).N.* → fold into input / output,
        // written when the span ends. The indexed key itself is never written.
        const indexedMatch = _INDEXED_MESSAGE_RE.exec(key);
        if (indexedMatch) {
          const [, kind, index, field] = indexedMatch;
          const isPrompt = kind.startsWith("prompt");
          const messages = isPrompt ? prompts : completions;
          const idx = parseInt(index, 10);
          messages.set(idx, { ...messages.get(idx), [field]: capField(value) });
          if (isPrompt) {
            genAiOwnsInput ||= !inputLocked() && inputIsEmpty();
          } else {
            genAiOwnsOutput ||= !outputLocked() && outputIsEmpty();
          }
          return span;
        }

        // 2. traceloop.entity.input → extract inputs → set input
        if (key === "traceloop.entity.input") {
          if (!inputLocked() && inputIsEmpty()) {
            original("input", extractTraceloopInput(value));
          }
          return span;
        }

        // 3. traceloop.entity.output → extract outputs → set output
        if (key === "traceloop.entity.output") {
          if (!outputLocked() && outputIsEmpty()) {
            original("output", extractTraceloopOutput(value));
          }
          return span;
        }

        // 4. netra.entity.input → extract inputs → set input (LangGraph)
        if (key === NETRA_ENTITY_INPUT) {
          if (!inputLocked() && inputIsEmpty()) {
            original("input", extractTraceloopInput(value));
          }
          return span;
        }

        // 5. netra.entity.output → extract outputs → set output (LangGraph)
        if (key === NETRA_ENTITY_OUTPUT) {
          if (!outputLocked() && outputIsEmpty()) {
            original("output", extractTraceloopOutput(value));
          }
          return span;
        }

        // 6. Other traceloop.* → remap to netra.*
        if (key.startsWith(_TRACELOOP_PREFIX)) {
          const newKey = _NETRA_PREFIX + key.slice(_TRACELOOP_PREFIX.length);
          return original(newKey, value);
        }

        // 7. gen_ai.usage token aliasing
        if (key === _USAGE_INPUT_TOKENS) {
          return original(_USAGE_PROMPT_TOKENS, value);
        }
        if (key === _USAGE_OUTPUT_TOKENS) {
          return original(_USAGE_COMPLETION_TOKENS, value);
        }

        // 8. db.statement → input (DB instrumentations: TypeORM, etc.)
        // Keep db.statement; never map into output.
        if (key === "db.statement") {
          original(key, value);
          if (!inputLocked() && inputIsEmpty() && !isEmpty(value)) {
            original("input", typeof value === "string" ? value : String(value));
          }
          return span;
        }

        // 9. Pass through
        return original(key, value);
      } catch (e) {
        NetraLogger.debug(`SpanIOProcessor: error processing key=${key}`, e);
        try {
          return original(key, value);
        } catch {
          return span;
        }
      }
    };

    (span as any).setAttribute = patched;

    const originalEnd = span.end.bind(span);
    (span as any).end = (endTime?: TimeInput): void => {
      try {
        writeFoldedMessages();
      } catch (e) {
        NetraLogger.debug("SpanIOProcessor: error writing folded messages", e);
      } finally {
        // Release the uncut messages; the span may wait a while to be exported.
        prompts.clear();
        completions.clear();
      }
      originalEnd(endTime);
    };
  }
}
