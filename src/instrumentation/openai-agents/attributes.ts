import { Span as OTelSpan } from "@opentelemetry/api";
import { SpanAttributes } from "../span-attributes";
import {
  DEFAULT_LLM_SYSTEM,
  GEN_AI_AGENT_NAME,
  GEN_AI_RESPONSE_ID,
  GEN_AI_TOOL_NAME,
  MAX_MESSAGES,
  NETRA_AGENT_HANDOFFS,
  NETRA_AGENT_NAME,
  NETRA_AGENT_OUTPUT_TYPE,
  NETRA_AGENT_TOOLS,
  NETRA_CUSTOM_DATA,
  NETRA_GUARDRAIL_NAME,
  NETRA_GUARDRAIL_TRIGGERED,
  NETRA_HANDOFF_SOURCE_AGENT,
  NETRA_HANDOFF_TARGET_AGENT,
  NETRA_MCP_DATA,
  NETRA_MCP_SERVER,
  NETRA_SPAN_NAME,
} from "./constants";
import { NetraLogger } from "../../netraLogger";
import { safeStringify } from "../../utils/serialization";
import { toolCallEntries, toolCallEntry, toolResultEntry } from "../message-builder";
import {
  isTraceContentEnabled,
  setCacheWriteTtlAttributes,
  TracedMessage,
  writeCompletionAttributes,
  writePromptAttributes,
} from "../utils";
import { AgentSpan, SpanData } from "./types";
import { extractContentString, extractInstructions } from "./utils";

export function setSpanDataAttributes(
  otelSpan: OTelSpan,
  agentSpan: AgentSpan,
  systemName: string = DEFAULT_LLM_SYSTEM,
): void {
  const data = agentSpan.spanData;

  switch (data.type) {
    case "agent":
      setAgentAttributes(otelSpan, data);
      break;
    case "generation":
      setGenerationAttributes(otelSpan, data, systemName);
      break;
    case "response":
      setResponseAttributes(otelSpan, agentSpan, systemName);
      break;
    case "function":
      setFunctionAttributes(otelSpan, data);
      break;
    case "handoff":
      setHandoffAttributes(otelSpan, data);
      break;
    case "guardrail":
      setGuardrailAttributes(otelSpan, data);
      break;
    case "mcp_list_tools":
      setMCPListToolsAttributes(otelSpan, data);
      break;
    default:
      setCustomAttributes(otelSpan, data);
      break;
  }
}

function setAgentAttributes(span: OTelSpan, data: SpanData): void {
  if (data.name) {
    span.setAttribute(NETRA_AGENT_NAME, data.name);
    span.setAttribute(GEN_AI_AGENT_NAME, data.name);
  }
  if (data.handoffs && data.handoffs.length > 0) {
    span.setAttribute(NETRA_AGENT_HANDOFFS, data.handoffs.join(", "));
  }
  if (data.tools && data.tools.length > 0) {
    span.setAttribute(NETRA_AGENT_TOOLS, data.tools.join(", "));
  }
  if (data.output_type) {
    span.setAttribute(NETRA_AGENT_OUTPUT_TYPE, data.output_type);
  }
}

/**
 * The Agents SDK's OpenAIChatCompletionsModel wraps the raw Chat Completions
 * response in a single-element array: `span.spanData.output = [response]`.
 * This helper unwraps that specific shape so `setGenerationAttributes` can read
 * `usage`/`choices` off the response object directly.
 *
 * It deliberately leaves other array shapes untouched — notably the AI SDK
 * (aisdk/Claude) output, which is a multi-element array of output items
 * (`[{type:"message"...}, {type:"function_call"...}]`). That shape is handled
 * downstream by `buildAgentOutputMessages`.
 */
function unwrapGenerationOutput(output: unknown): unknown {
  const isSingleWrappedResponse =
    Array.isArray(output)
    && output.length === 1
    && output[0]
    && typeof output[0] === "object"
    && ("choices" in output[0] || "usage" in output[0]);

  return isSingleWrappedResponse ? (output as unknown[])[0] : output;
}

function setGenerationAttributes(span: OTelSpan, data: SpanData, systemName: string): void {
  span.setAttribute(SpanAttributes.LLM_SYSTEM, systemName);
  span.setAttribute(SpanAttributes.LLM_REQUEST_TYPE, "chat");

  if (data.model) {
    span.setAttribute(SpanAttributes.LLM_REQUEST_MODEL, data.model);
    span.setAttribute(SpanAttributes.LLM_RESPONSE_MODEL, data.model);
  }

  if (data.model_config) {
    const config = data.model_config;
    if (config.temperature !== undefined) {
      span.setAttribute(SpanAttributes.LLM_REQUEST_TEMPERATURE, Number(config.temperature));
    }
    if (config.max_tokens !== undefined) {
      span.setAttribute(SpanAttributes.LLM_REQUEST_MAX_TOKENS, Number(config.max_tokens));
    }
    if (config.top_p !== undefined) {
      span.setAttribute(SpanAttributes.LLM_REQUEST_TOP_P, Number(config.top_p));
    }
    if (config.frequency_penalty !== undefined) {
      span.setAttribute(SpanAttributes.LLM_FREQUENCY_PENALTY, Number(config.frequency_penalty));
    }
    if (config.presence_penalty !== undefined) {
      span.setAttribute(SpanAttributes.LLM_PRESENCE_PENALTY, Number(config.presence_penalty));
    }
    if (config.stop !== undefined) {
      span.setAttribute(SpanAttributes.LLM_CHAT_STOP_SEQUENCES, safeStringify(config.stop));
    }
    if (config.reasoning_effort !== undefined) {
      span.setAttribute(SpanAttributes.LLM_REQUEST_REASONING_EFFORT, String(config.reasoning_effort));
    } else if (config.reasoning !== undefined) {
      span.setAttribute(SpanAttributes.LLM_REQUEST_REASONING_EFFORT, safeStringify(config.reasoning));
    }
  }

  // The SDK may provide output as [rawChatCompletionResponse] (array-wrapped).
  // Unwrap it so we can extract usage and completions from the raw response.
  const effectiveOutput = unwrapGenerationOutput(data.output);

  if (data.usage) {
    setUsageAttributes(span, data.usage);
  } else if (effectiveOutput && typeof effectiveOutput === "object" && !Array.isArray(effectiveOutput)) {
    const respUsage = (effectiveOutput as Record<string, unknown>).usage;
    if (respUsage && typeof respUsage === "object") {
      setUsageAttributes(span, respUsage as NonNullable<SpanData["usage"]>);
    }
  }

  if (!isTraceContentEnabled()) return;
  if (data.input !== undefined) {
    writePromptAttributes(span, buildAgentInputMessages(data.input));
  }
  if (effectiveOutput !== undefined) {
    writeCompletionAttributes(span, buildAgentOutputMessages(effectiveOutput));
  }
}

function setResponseAttributes(span: OTelSpan, agentSpan: AgentSpan, systemName: string): void {
  const data = agentSpan.spanData;
  span.setAttribute(SpanAttributes.LLM_SYSTEM, systemName);
  span.setAttribute(SpanAttributes.LLM_REQUEST_TYPE, "response");

  if (data.response_id) {
    span.setAttribute(GEN_AI_RESPONSE_ID, data.response_id);
  }

  if (!data._response && !data._input) {
    NetraLogger.debug(
      "NetraAgentsTracingProcessor: response span has no _response/_input data;",
      "the @openai/agents SDK may have changed its internal fields",
    );
  }

  const traceContent = isTraceContentEnabled();
  const instructions = traceContent ? extractInstructions(data._response) : undefined;
  const promptMessages: TracedMessage[] = instructions
    ? [{ role: "system", content: instructions }]
    : [];
  if (traceContent && data._input !== undefined) {
    promptMessages.push(...buildAgentInputMessages(data._input));
  }
  writePromptAttributes(span, promptMessages);

  if (data._response) {
    setResponseObjectAttributes(span, data._response);
    if (traceContent) writeCompletionAttributes(span, buildAgentOutputMessages(data._response));
  }

  const resp = data._response as Record<string, unknown> | undefined;
  if (data.usage && !(resp && typeof resp === "object" && resp.usage)) {
    setUsageAttributes(span, data.usage);
  }
}

function setFunctionAttributes(span: OTelSpan, data: SpanData): void {
  if (data.name) {
    span.setAttribute(GEN_AI_TOOL_NAME, data.name);
  }
  if (!isTraceContentEnabled()) return;
  if (data.mcp_data) {
    span.setAttribute(NETRA_MCP_DATA, data.mcp_data);
  }
  if (data.input !== undefined) {
    writePromptAttributes(span, [{ role: "tool", content: safeStringify(data.input) }]);
  }
  if (data.output !== undefined) {
    writeCompletionAttributes(span, [{ role: "tool", content: safeStringify(data.output) }]);
  }
}

function setHandoffAttributes(span: OTelSpan, data: SpanData): void {
  if (data.from_agent) {
    span.setAttribute(NETRA_HANDOFF_SOURCE_AGENT, data.from_agent);
  }
  if (data.to_agent) {
    span.setAttribute(NETRA_HANDOFF_TARGET_AGENT, data.to_agent);
  }
}

function setGuardrailAttributes(span: OTelSpan, data: SpanData): void {
  if (data.name) {
    span.setAttribute(NETRA_GUARDRAIL_NAME, data.name);
  }
  if (data.triggered !== undefined) {
    span.setAttribute(NETRA_GUARDRAIL_TRIGGERED, data.triggered);
  }
}

function setMCPListToolsAttributes(span: OTelSpan, data: SpanData): void {
  if (data.server) {
    span.setAttribute(GEN_AI_TOOL_NAME, data.server);
    span.setAttribute(NETRA_MCP_SERVER, data.server);
  }
}

function setCustomAttributes(span: OTelSpan, data: SpanData): void {
  if (data.name) {
    span.setAttribute(NETRA_SPAN_NAME, data.name);
  }
  if (data.data !== undefined && isTraceContentEnabled()) {
    span.setAttribute(NETRA_CUSTOM_DATA, safeStringify(data.data));
  }
}

function setUsageAttributes(
  span: OTelSpan,
  usage: NonNullable<SpanData["usage"]>,
): void {
  const promptTokens = usage.input_tokens ?? usage.prompt_tokens;
  const completionTokens = usage.output_tokens ?? usage.completion_tokens;
  const totalTokens = usage.total_tokens;

  if (promptTokens !== undefined) {
    span.setAttribute(SpanAttributes.LLM_USAGE_PROMPT_TOKENS, promptTokens);
  }
  if (completionTokens !== undefined) {
    span.setAttribute(SpanAttributes.LLM_USAGE_COMPLETION_TOKENS, completionTokens);
  }
  if (totalTokens !== undefined) {
    span.setAttribute(SpanAttributes.LLM_USAGE_TOTAL_TOKENS, totalTokens);
  } else if (promptTokens !== undefined && completionTokens !== undefined) {
    span.setAttribute(
      SpanAttributes.LLM_USAGE_TOTAL_TOKENS,
      promptTokens + completionTokens,
    );
  }

  if (usage.details) {
    const details = usage.details;
    if (details.cached_tokens !== undefined) {
      span.setAttribute(SpanAttributes.LLM_USAGE_CACHE_READ_INPUT_TOKENS, Number(details.cached_tokens));
    }
    if (details.reasoning_tokens !== undefined) {
      span.setAttribute(SpanAttributes.LLM_USAGE_REASONING_TOKENS, Number(details.reasoning_tokens));
    }
  }

  const inputDetails = usage.input_tokens_details ?? usage.prompt_tokens_details;
  if (inputDetails) {
    if (inputDetails.cached_tokens !== undefined) {
      span.setAttribute(SpanAttributes.LLM_USAGE_CACHE_READ_INPUT_TOKENS, Number(inputDetails.cached_tokens));
    }
    if (inputDetails.cache_write_tokens !== undefined) {
      span.setAttribute(SpanAttributes.LLM_USAGE_CACHE_CREATION_INPUT_TOKENS, Number(inputDetails.cache_write_tokens));
    }
    setCacheWriteTtlAttributes(span, inputDetails);
  }

  const outputDetails = usage.output_tokens_details ?? usage.completion_tokens_details;
  if (outputDetails) {
    if (outputDetails.reasoning_tokens !== undefined) {
      span.setAttribute(SpanAttributes.LLM_USAGE_REASONING_TOKENS, Number(outputDetails.reasoning_tokens));
    }
  }
}

interface ResponseObject {
  model?: string;
  temperature?: number;
  top_p?: number;
  frequency_penalty?: number;
  presence_penalty?: number;
  reasoning?: unknown;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
    input_tokens_details?: {
      cached_tokens?: number;
      cache_write_tokens?: number;
      cache_write_tokens_details?: { ttl_30m_tokens?: number; ttl_12h_tokens?: number } | null;
    };
    output_tokens_details?: { reasoning_tokens?: number };
  };
  output?: Array<{
    type?: string;
    role?: string;
    content?: Array<{ type?: string; text?: string }>;
    name?: string;
    arguments?: string;
    call_id?: string;
    id?: string;
  }>;
}

function setResponseObjectAttributes(span: OTelSpan, response: unknown): void {
  if (!response || typeof response !== "object") return;
  const resp = response as ResponseObject;

  if (resp.model) {
    span.setAttribute(SpanAttributes.LLM_REQUEST_MODEL, resp.model);
    span.setAttribute(SpanAttributes.LLM_RESPONSE_MODEL, resp.model);
  }

  if (resp.temperature !== undefined) {
    span.setAttribute(SpanAttributes.LLM_REQUEST_TEMPERATURE, resp.temperature);
  }
  if (resp.top_p !== undefined) {
    span.setAttribute(SpanAttributes.LLM_REQUEST_TOP_P, resp.top_p);
  }
  if (resp.frequency_penalty !== undefined) {
    span.setAttribute(SpanAttributes.LLM_FREQUENCY_PENALTY, resp.frequency_penalty);
  }
  if (resp.presence_penalty !== undefined) {
    span.setAttribute(SpanAttributes.LLM_PRESENCE_PENALTY, resp.presence_penalty);
  }
  if (resp.reasoning !== undefined) {
    span.setAttribute(SpanAttributes.LLM_REQUEST_REASONING_EFFORT, safeStringify(resp.reasoning));
  }

  if (resp.usage) {
    setResponseObjectUsageAttributes(span, resp.usage);
  }
}

function setResponseObjectUsageAttributes(
  span: OTelSpan,
  usage: NonNullable<ResponseObject["usage"]>,
): void {
  if (usage.input_tokens !== undefined) {
    span.setAttribute(SpanAttributes.LLM_USAGE_PROMPT_TOKENS, usage.input_tokens);
  }
  if (usage.output_tokens !== undefined) {
    span.setAttribute(SpanAttributes.LLM_USAGE_COMPLETION_TOKENS, usage.output_tokens);
  }
  if (usage.total_tokens !== undefined) {
    span.setAttribute(SpanAttributes.LLM_USAGE_TOTAL_TOKENS, usage.total_tokens);
  } else if (usage.input_tokens !== undefined && usage.output_tokens !== undefined) {
    span.setAttribute(SpanAttributes.LLM_USAGE_TOTAL_TOKENS, usage.input_tokens + usage.output_tokens);
  }
  if (usage.input_tokens_details?.cached_tokens !== undefined) {
    span.setAttribute(SpanAttributes.LLM_USAGE_CACHE_READ_INPUT_TOKENS, usage.input_tokens_details.cached_tokens);
  }
  if (usage.input_tokens_details?.cache_write_tokens !== undefined) {
    span.setAttribute(SpanAttributes.LLM_USAGE_CACHE_CREATION_INPUT_TOKENS, usage.input_tokens_details.cache_write_tokens);
  }
  setCacheWriteTtlAttributes(span, usage.input_tokens_details);
  if (usage.output_tokens_details?.reasoning_tokens !== undefined) {
    span.setAttribute(SpanAttributes.LLM_USAGE_REASONING_TOKENS, usage.output_tokens_details.reasoning_tokens);
  }
}

/**
 * Call id of a function call or result item. Agents SDK protocol items name it
 * `callId`; raw OpenAI Responses items name it `call_id`.
 */
function itemCallId(item: Record<string, any>): unknown {
  return item.call_id ?? item.callId;
}

/** Text of a function call output: its `text` when it has one. */
function toolOutputText(output: unknown): string {
  return output && typeof output === "object" && (output as Record<string, unknown>).text
    ? String((output as Record<string, unknown>).text)
    : String(output ?? "");
}

function buildAgentInputMessages(input: unknown): TracedMessage[] {
  if (!input) return [];
  if (typeof input === "string") return [{ role: "user", content: input }];
  if (!Array.isArray(input)) return [];

  const messages: TracedMessage[] = [];
  for (const message of input) {
    if (messages.length >= MAX_MESSAGES) break;
    if (!message || typeof message !== "object") continue;
    const msg = message as Record<string, any>;

    if (msg.type === "function_call") {
      messages.push(toolCallEntry(msg.name ?? "", msg.arguments ?? "", itemCallId(msg)));
    } else if (msg.type === "function_call_output" || msg.type === "function_call_result") {
      messages.push(toolResultEntry(toolOutputText(msg.output), itemCallId(msg)));
    } else {
      const role = (msg.role as string) || "user";
      const content = extractContentString(msg.content);
      if (content) {
        messages.push(role === "tool" ? toolResultEntry(content, msg.tool_call_id) : { role, content });
      }
      messages.push(...toolCallEntries(msg.tool_calls));
    }
  }
  return messages.slice(0, MAX_MESSAGES);
}

function buildAgentOutputMessages(responseData: unknown): TracedMessage[] {
  if (!responseData) return [];
  if (typeof responseData === "string") return [{ role: "assistant", content: responseData }];
  if (typeof responseData !== "object") return [];

  // AI SDK (aisdk/Claude) generation spans set spanData.output to a bare array
  // of output items ([{type:'message',...}, {type:'function_call',...}]) rather
  // than an object with an `.output` property. Normalize to { output: [...] } so
  // the existing message/function_call extraction below handles it.
  const resp = Array.isArray(responseData)
    ? { output: responseData }
    : (responseData as Record<string, unknown>);

  const messages: TracedMessage[] = [];
  if (Array.isArray(resp.output)) {
    for (const item of resp.output) {
      if (messages.length >= MAX_MESSAGES) break;
      if (!item || typeof item !== "object") continue;
      const element = item as Record<string, any>;

      if (element.type === "message" && Array.isArray(element.content)) {
        for (const contentItem of element.content as Array<Record<string, unknown>>) {
          if (contentItem.type === "output_text" && contentItem.text) {
            messages.push({ role: "assistant", content: String(contentItem.text) });
          }
        }
      } else if (element.type === "function_call") {
        messages.push(
          toolCallEntry(element.name, element.arguments, itemCallId(element) || element.id),
        );
      }
    }
  } else if (Array.isArray(resp.choices)) {
    for (const choice of resp.choices) {
      if (messages.length >= MAX_MESSAGES) break;
      if (!choice || typeof choice !== "object") continue;
      const c = choice as Record<string, unknown>;
      const message = (c.message || c.delta) as Record<string, unknown> | undefined;
      if (!message) continue;

      const choiceMessages: TracedMessage[] = [];
      if (message.content) {
        choiceMessages.push({
          role: String(message.role ?? "assistant"),
          content: String(message.content),
        });
      }
      choiceMessages.push(...toolCallEntries(message.tool_calls));

      // finish_reason belongs to the choice; record it on the choice's last entry.
      if (choiceMessages.length > 0 && c.finish_reason) {
        choiceMessages[choiceMessages.length - 1].finish_reason = String(c.finish_reason);
      }
      messages.push(...choiceMessages);
    }
  }
  return messages.slice(0, MAX_MESSAGES);
}
