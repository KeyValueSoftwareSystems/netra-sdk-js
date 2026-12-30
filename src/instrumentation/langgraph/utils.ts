import { Span } from "@opentelemetry/api";
import type { ChainValues } from "@langchain/core/utils/types";
import { SpanAttributes } from "../span-attributes";
import { isTraceContentEnabled, writePromptAttributes } from "../utils";
import { Config } from "../../config";
import { safeStringify } from "../../utils/serialization";

/**
 * Never throws (circular or BigInt graph state used to fail the app's call,
 * JS-PERF-005) and stops after twice the attribute limit (JS-PERF-012).
 */
export function stringifyForSpan(value: unknown): string {
  return safeStringify(value, { maxLength: Config.SPAN_ATTRIBUTE_MAX_SIZE * 2 });
}

export const NetraLanggraphAttributes = {
  spanType: "netra.span.type",
  entityInput: "netra.entity.input",
  entityOutput: "netra.entity.output",
} as const;

const tagFilter = (tag: string) => {
  const filterableTags = ["langsmith:hidden"];
  return !filterableTags.includes(tag);
};

const metadataFilter = (key: string) => {
  return !key.startsWith("__");
};

// Entity input/output carries graph, node and tool data, so it is recorded only when content tracing is on.

export function setGraphInputAttributes(
  span: Span,
  inputs: Record<string, any>,
): void {
  if (!isTraceContentEnabled()) return;
  span.setAttribute(
    NetraLanggraphAttributes.entityInput,
    stringifyForSpan({ inputs }),
  );
}

export function setGraphOutputAttributes(
  span: Span,
  outputs: Record<string, any>,
): void {
  if (!isTraceContentEnabled()) return;
  span.setAttribute(
    NetraLanggraphAttributes.entityOutput,
    stringifyForSpan({ outputs }),
  );
}

export function setLlmRequestAttributes(
  span: Span,
  metadata: Record<string, any>,
  prompts: string[],
  extraParams: Record<string, any>,
): void {
  setLlmPrompts(span, prompts);
  const attributeMappings = mapLlmAttributes(metadata, extraParams);
  for (let [key, value] of Object.entries(attributeMappings)) {
    if (value !== undefined) {
      span.setAttribute(key, value);
    }
  }
}

export function setChainInputAttributes(
  span: Span,
  inputs: ChainValues,
  tags?: string[],
  metadata?: Record<string, unknown>,
): void {
  if (!isTraceContentEnabled()) return;
  const entityInputs: Record<string, any> = { inputs };

  if (tags) {
    const filteredTags = tags.filter(tagFilter);
    if (filteredTags.length > 0) {
      entityInputs["tags"] = filteredTags;
    }
  }

  if (metadata) {
    const filteredMetadata: Record<string, any> = {};
    const kwargs: Record<string, any> = {};

    for (const [key, value] of Object.entries(metadata)) {
      if (metadataFilter(key)) filteredMetadata[key] = value;
      if (key === "langgraph_node") kwargs.name = value;
    }

    entityInputs["metadata"] = filteredMetadata;
    if (Object.keys(kwargs).length > 0) {
      entityInputs["kwargs"] = kwargs;
    }
  }
  span.setAttribute(
    NetraLanggraphAttributes.entityInput,
    stringifyForSpan(entityInputs),
  );
}

export function setChainOutputAttributes(
  span: Span,
  outputs: ChainValues,
  tags?: string[],
): void {
  if (!isTraceContentEnabled()) return;
  const entityOutputs: Record<string, any> = { outputs };
  if (tags) {
    const filteredTags = tags.filter(tagFilter);
    if (filteredTags.length > 0) {
      entityOutputs["kwargs"] = { tags: filteredTags };
    }
  }
  span.setAttribute(
    NetraLanggraphAttributes.entityOutput,
    stringifyForSpan(entityOutputs),
  );
}

export function setToolAttributes(
  span: Span,
  toolName: string,
  input: Record<string, any>,
  output: string,
  metadata?: Record<string, any>,
  tags?: string[],
): void {
  span.setAttribute(NetraLanggraphAttributes.spanType, "TOOL");
  if (!isTraceContentEnabled()) return;
  const filteredTags = tags?.filter(tagFilter) ?? [];
  const filteredMetadata: Record<string, any> = {};

  if (metadata) {
    for (const [key, value] of Object.entries(metadata)) {
      if (metadataFilter(key)) filteredMetadata[key] = value;
    }
  }

  const entityInputs: Record<string, any> = {
    input_str: stringifyForSpan(input),
    metadata: filteredMetadata,
    tags: filteredTags,
  };

  const entityOutputs: Record<string, any> = {
    output,
    kwargs: { name: toolName, tags: filteredTags },
  };

  span.setAttribute(
    NetraLanggraphAttributes.entityInput,
    stringifyForSpan(entityInputs),
  );
  span.setAttribute(
    NetraLanggraphAttributes.entityOutput,
    stringifyForSpan(entityOutputs),
  );
}

function mapLlmAttributes(
  metadata: Record<string, any>,
  extraParams: Record<string, any>,
): Record<string, any> {
  const options = extraParams?.invocation_params?.options || {};

  return {
    [SpanAttributes.LLM_REQUEST_MODEL]: options.model || metadata.ls_model_name,
    [SpanAttributes.LLM_REQUEST_TEMPERATURE]:
      options.temperature ?? metadata.ls_temperature,
    [SpanAttributes.LLM_REQUEST_MAX_TOKENS]:
      options.num_predict ?? metadata.ls_max_tokens,
    [SpanAttributes.LLM_FREQUENCY_PENALTY]: options.frequency_penalty,
    [SpanAttributes.LLM_PRESENCE_PENALTY]: options.presence_penalty,
    [SpanAttributes.LLM_CHAT_STOP_SEQUENCES]: options.stop ?? metadata.ls_stop,
    [SpanAttributes.LLM_REQUEST_TOP_P]: options.top_p,
  };
}

function setLlmPrompts(span: Span, prompts: string[]): void {
  if (!isTraceContentEnabled()) return;
  const seperator = ":";
  const roleMap: Record<string, string> = { human: "user" };

  const messages = prompts.map((prompt) => {
    const [role, ...rest] = prompt.split(seperator);
    return {
      role: roleMap[role.toLowerCase()] ?? role,
      content: rest.join(seperator),
    };
  });
  writePromptAttributes(span, messages);
}
