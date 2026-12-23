/**
 * Utility functions for Google Generative AI instrumentation
 *
 * Google Generative AI has a different response format than OpenAI:
 * - Response: { response: EnhancedGenerateContentResponse }
 * - EnhancedGenerateContentResponse: { candidates, usageMetadata, promptFeedback }
 * - UsageMetadata: { promptTokenCount, candidatesTokenCount, totalTokenCount, cachedContentTokenCount }
 */

import { Span } from "@opentelemetry/api";
import { safeStringify } from "../../utils/serialization";
import { toolCallEntry, toolResultEntry } from "../message-builder";
import { SpanAttributes } from "../span-attributes";
import {
  isTraceContentEnabled,
  TracedMessage,
  writeCompletionAttributes,
  writePromptAttributes,
} from "../utils";

/**
 * Extract the model name from the model string.
 * @param model - The model string.
 * @returns The model name without the "models/" prefix if it exists.
 */
export function extractModelName(model: string): string {
  if (model && model.startsWith("models/")) {
    return model.replace(/^models\//, "");
  }
  return model;
}

/**
 * Normalize role values from Google Generative AI.
 *
 * Google Generative AI uses "model" to indicate the assistant role.
 * This function maps "model" → "assistant" and returns any other role unchanged in lowercase.
 */
function normalizeGenerativeAIRole(raw: string): string {
  const rawLower = raw.toLowerCase();
  return rawLower === "model" ? "assistant" : rawLower;
}

export function setRequestAttributes(
  span: Span,
  kwargs: Record<string, unknown>,
  requestType: string,
  args: Record<string, unknown>,
): void {
  // Use a private property on the span to store kwargs temporarily for setResponseAttributes
  (span as any)._netra_kwargs = kwargs;
  if (!span.isRecording()) {
    return;
  }

  span.setAttribute(SpanAttributes.LLM_REQUEST_TYPE, requestType);
  span.setAttribute(SpanAttributes.LLM_SYSTEM, "google_generative_ai");

  // Model is set on the GenerativeModel instance, not in the request kwargs
  // We need to access it from `this.model` in the wrapper if available
  // For now, set from kwargs if provided
  if (kwargs.model !== undefined) {
    span.setAttribute(SpanAttributes.LLM_REQUEST_MODEL, String(kwargs.model));
  }

  // Generation config parameters (from generationConfig object or direct kwargs)
  const generationConfig =
    (kwargs.generationConfig as Record<string, unknown>) ?? kwargs;

  if (generationConfig.temperature !== undefined) {
    span.setAttribute(
      SpanAttributes.LLM_REQUEST_TEMPERATURE,
      Number(generationConfig.temperature),
    );
  }

  if (generationConfig.topP !== undefined) {
    span.setAttribute(
      SpanAttributes.LLM_REQUEST_TOP_P,
      Number(generationConfig.topP),
    );
  }

  if (generationConfig.topK !== undefined) {
    span.setAttribute("gen_ai.request.top_k", Number(generationConfig.topK));
  }

  if (generationConfig.maxOutputTokens !== undefined) {
    span.setAttribute(
      SpanAttributes.LLM_REQUEST_MAX_TOKENS,
      Number(generationConfig.maxOutputTokens),
    );
  }

  if (generationConfig.stopSequences !== undefined) {
    span.setAttribute(
      SpanAttributes.LLM_CHAT_STOP_SEQUENCES,
      safeStringify(generationConfig.stopSequences),
    );
  }

  // Candidate count
  if (generationConfig.candidateCount !== undefined) {
    span.setAttribute(
      "gen_ai.request.candidate_count",
      Number(generationConfig.candidateCount),
    );
  }

  // Presence/frequency penalty
  if (generationConfig.presencePenalty !== undefined) {
    span.setAttribute(
      SpanAttributes.LLM_PRESENCE_PENALTY,
      Number(generationConfig.presencePenalty),
    );
  }
  if (generationConfig.frequencyPenalty !== undefined) {
    span.setAttribute(
      SpanAttributes.LLM_FREQUENCY_PENALTY,
      Number(generationConfig.frequencyPenalty),
    );
  }

  // Embedding dimensions
  if (kwargs.dimensions !== undefined) {
    span.setAttribute("gen_ai.request.dimensions", Number(kwargs.dimensions));
  }

  // Tools
  if (Array.isArray(kwargs.tools) && kwargs.tools.length > 0) {
    span.setAttribute("gen_ai.request.tools_count", kwargs.tools.length);
  }

  // Tool config
  if (kwargs.toolConfig !== undefined) {
    span.setAttribute(
      "gen_ai.request.tool_config",
      safeStringify(kwargs.toolConfig),
    );
  }

  // Safety settings
  if (
    Array.isArray(kwargs.safetySettings) &&
    kwargs.safetySettings.length > 0
  ) {
    span.setAttribute(
      "gen_ai.request.safety_settings_count",
      kwargs.safetySettings.length,
    );
  }

  // System instruction
  if (kwargs.systemInstruction !== undefined) {
    if (isTraceContentEnabled()) {
      span.setAttribute(
        "gen_ai.request.system_instruction",
        safeStringify(kwargs.systemInstruction),
      );
    }
    span.setAttribute("gen_ai.request.has_system_instruction", true);
  }

  // Content tracing - prompts
  if (isTraceContentEnabled()) {
    writePromptAttributes(span, _buildPromptMessages(kwargs, args));
  }
}

/** A prompt message; `inline_data_count` counts its inline data (e.g. image) parts. */
type PromptMessage = TracedMessage & { inline_data_count?: number };

/** Join the text of the `parts` that have any. */
function joinTextParts(parts: Array<Record<string, unknown>>): string {
  return parts
    .filter((p) => p.text !== undefined)
    .map((p) => String(p.text))
    .join("");
}

/** A tool call entry per function call part and a tool result entry per function response part. */
function toolPartEntries(parts: unknown[]): TracedMessage[] {
  const entries: TracedMessage[] = [];
  for (const part of parts) {
    const call = (part as any)?.functionCall;
    const result = (part as any)?.functionResponse;
    if (call && typeof call === "object") {
      entries.push(toolCallEntry(call.name, call.args, call.id));
    } else if (result && typeof result === "object") {
      entries.push(toolResultEntry(result.response, result.id));
    }
  }
  return entries;
}

/** Extract the prompt messages from a Google Generative AI request. */
function _buildPromptMessages(
  kwargs: Record<string, unknown>,
  args: any,
): PromptMessage[] {
  // For generateContent, the prompt can be:
  // 1. A string (simple prompt)
  // 2. An array of Parts (Array<string | Part>)
  // 3. A GenerateContentRequest object with contents array
  const messages: PromptMessage[] = [];

  // 1. Add system instruction if present (from getGenerativeModel)
  if (kwargs.systemInstruction !== undefined) {
    const systemInstruction = kwargs.systemInstruction as any;
    let systemContent = "";

    if (typeof systemInstruction === "string") {
      systemContent = systemInstruction;
    } else if (
      systemInstruction.parts &&
      Array.isArray(systemInstruction.parts)
    ) {
      systemContent = joinTextParts(systemInstruction.parts);
    } else if (systemInstruction.text) {
      systemContent = String(systemInstruction.text);
    } else {
      systemContent = safeStringify(systemInstruction);
    }

    if (systemContent) {
      messages.push({ role: "system", content: systemContent });
    }
  }

  // 2. Chat history from startChat (multiturn context)
  if (kwargs.history && Array.isArray(kwargs.history)) {
    for (const turn of kwargs.history as Array<Record<string, unknown>>) {
      const role = normalizeGenerativeAIRole(String(turn.role ?? "user"));
      const parts = turn.parts as Array<Record<string, unknown>> | undefined;
      if (Array.isArray(parts)) {
        const textContent = joinTextParts(parts);
        if (textContent) {
          messages.push({ role, content: textContent });
        }
        messages.push(...toolPartEntries(parts));
      }
    }
  }

  // 3. Add prompts from args (generateContent/embedContent call)
  if (!args) return messages;

  // Handle string prompt
  if (typeof args === "string") {
    messages.push({ role: "user", content: args });
    return messages;
  }

  // Handle Array<string | Part>
  if (Array.isArray(args)) {
    const textParts = args
      .map((p: any) => {
        if (typeof p === "string") return p;
        if (p && typeof p.text === "string") return p.text;
        return "";
      })
      .filter(Boolean)
      .join(" ");

    if (textParts) {
      messages.push({ role: "user", content: textParts });
    }
    messages.push(...toolPartEntries(args));
    return messages;
  }

  // Handle GenerateContentRequest object { contents: [...] }
  const contents = args.contents as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(contents)) {
    for (const content of contents) {
      const role = normalizeGenerativeAIRole(String(content.role ?? "user"));
      const parts = content.parts as Array<Record<string, unknown>> | undefined;
      if (!Array.isArray(parts)) continue;

      const message: PromptMessage = { role, content: joinTextParts(parts) };
      const inlineDataCount = parts.filter((p) => p.inlineData !== undefined).length;
      if (inlineDataCount > 0) message.inline_data_count = inlineDataCount;
      if (message.content || inlineDataCount > 0) messages.push(message);
      messages.push(...toolPartEntries(parts));
    }
  }

  // For embedContent, handle content object { parts: [...] } or string
  if (args.content !== undefined) {
    const content = args.content as Record<string, unknown> | string;
    if (typeof content === "string") {
      messages.push({ role: "user", content });
    } else if (content.parts !== undefined) {
      const textContent = joinTextParts(content.parts as Array<Record<string, unknown>>);
      if (textContent) {
        messages.push({ role: "user", content: textContent });
      }
    }
  }

  return messages;
}

/**
 * Set response attributes for Google Generative AI responses
 * Handles the specific structure of GenerateContentResult
 */
export function setResponseAttributes(
  span: Span,
  response: Record<string, unknown>,
): void {
  if (!span.isRecording()) {
    return;
  }

  // Google Generative AI returns { response: EnhancedGenerateContentResponse }
  // The response object itself is what we need to parse
  const actualResponse =
    (response.response as Record<string, unknown>) ?? response;

  // Set usage metadata -- try actualResponse first, fall back to top-level
  // response for embedding responses where usageMetadata may not survive
  // the response.response unwrap or modelAsDict serialization
  _setUsageAttributes(span, actualResponse);
  if (!actualResponse.usageMetadata && response.usageMetadata) {
    _setUsageAttributes(span, response);
  }

  // Set candidate attributes
  _setCandidateAttributes(span, actualResponse);

  // Set prompt feedback if present (content filtering)
  _setPromptFeedbackAttributes(span, actualResponse);

  // Set completion content if tracing is enabled
  if (isTraceContentEnabled()) {
    _setCompletionAttributes(span, actualResponse);
  }

  // Handle embedding response
  _setEmbeddingResponseAttributes(span, actualResponse);
}

/**
 * Extract and set token usage from usageMetadata
 */
function _setUsageAttributes(
  span: Span,
  response: Record<string, unknown>,
): void {
  const usageMetadata = response.usageMetadata as
    | Record<string, unknown>
    | undefined;
  if (!usageMetadata) return;

  // Prompt tokens
  if (usageMetadata.promptTokenCount !== undefined) {
    span.setAttribute(
      SpanAttributes.LLM_USAGE_PROMPT_TOKENS,
      Number(usageMetadata.promptTokenCount),
    );
  }

  // Completion/candidates tokens
  if (usageMetadata.candidatesTokenCount !== undefined) {
    span.setAttribute(
      SpanAttributes.LLM_USAGE_COMPLETION_TOKENS,
      Number(usageMetadata.candidatesTokenCount),
    );
  }

  // Total tokens
  if (usageMetadata.totalTokenCount !== undefined) {
    span.setAttribute(
      SpanAttributes.LLM_USAGE_TOTAL_TOKENS,
      Number(usageMetadata.totalTokenCount),
    );
  }

  // Cached content tokens
  if (usageMetadata.cachedContentTokenCount !== undefined) {
    span.setAttribute(
      SpanAttributes.LLM_USAGE_CACHE_READ_INPUT_TOKENS,
      Number(usageMetadata.cachedContentTokenCount),
    );
  }
}

/**
 * Extract and set attributes from candidates
 */
function _setCandidateAttributes(
  span: Span,
  response: Record<string, unknown>,
): void {
  const candidates = response.candidates as
    | Array<Record<string, unknown>>
    | undefined;
  if (!Array.isArray(candidates) || candidates.length === 0) return;

  span.setAttribute("gen_ai.response.candidate_count", candidates.length);

  const firstCandidate = candidates[0];

  // Finish reason
  if (firstCandidate.finishReason !== undefined) {
    span.setAttribute(
      "gen_ai.response.finish_reason",
      String(firstCandidate.finishReason),
    );
  }

  // Average log probs (if present)
  if (firstCandidate.avgLogprobs !== undefined) {
    span.setAttribute(
      "gen_ai.response.avg_logprobs",
      Number(firstCandidate.avgLogprobs),
    );
  }

  // Safety ratings
  const safetyRatings = firstCandidate.safetyRatings as
    | Array<Record<string, unknown>>
    | undefined;
  if (Array.isArray(safetyRatings) && safetyRatings.length > 0) {
    span.setAttribute(
      "gen_ai.response.safety_ratings_count",
      safetyRatings.length,
    );

    // Set individual safety ratings
    for (let i = 0; i < safetyRatings.length; i++) {
      const rating = safetyRatings[i];
      if (rating.category !== undefined) {
        span.setAttribute(
          `gen_ai.response.safety_rating.${i}.category`,
          String(rating.category),
        );
      }
      if (rating.probability !== undefined) {
        span.setAttribute(
          `gen_ai.response.safety_rating.${i}.probability`,
          String(rating.probability),
        );
      }
    }
  }

  // Citation metadata
  const citationMetadata = firstCandidate.citationMetadata as
    | Record<string, unknown>
    | undefined;
  if (citationMetadata?.citationSources !== undefined) {
    const sources = citationMetadata.citationSources as Array<unknown>;
    span.setAttribute("gen_ai.response.citation_count", sources.length);
  }

  // Grounding metadata
  if (firstCandidate.groundingMetadata !== undefined) {
    span.setAttribute("gen_ai.response.has_grounding", true);
  }
}

/**
 * Set prompt feedback attributes (content filtering info)
 */
function _setPromptFeedbackAttributes(
  span: Span,
  response: Record<string, unknown>,
): void {
  const promptFeedback = response.promptFeedback as
    | Record<string, unknown>
    | undefined;
  if (!promptFeedback) return;

  if (promptFeedback.blockReason !== undefined) {
    span.setAttribute(
      "gen_ai.response.prompt_block_reason",
      String(promptFeedback.blockReason),
    );
  }

  if (promptFeedback.blockReasonMessage !== undefined) {
    span.setAttribute(
      "gen_ai.response.prompt_block_message",
      String(promptFeedback.blockReasonMessage),
    );
  }

  const safetyRatings = promptFeedback.safetyRatings as
    | Array<Record<string, unknown>>
    | undefined;
  if (Array.isArray(safetyRatings)) {
    span.setAttribute(
      "gen_ai.response.prompt_safety_ratings_count",
      safetyRatings.length,
    );
  }
}

/**
 * Extract and set completion content from candidates
 */
function _setCompletionAttributes(
  span: Span,
  response: Record<string, unknown>,
): void {
  const candidates = response.candidates as
    | Array<Record<string, unknown>>
    | undefined;
  if (!Array.isArray(candidates)) return;

  const messages: TracedMessage[] = [];
  for (const candidate of candidates) {
    const content = candidate.content as Record<string, unknown> | undefined;
    const parts = content?.parts as Array<Record<string, unknown>> | undefined;
    if (!content || !Array.isArray(parts)) continue;

    const textContent = joinTextParts(parts);
    if (textContent) {
      const role = normalizeGenerativeAIRole(String(content.role ?? "model"));
      messages.push({ role, content: textContent });
    }

    for (const part of parts) {
      const fc = part.functionCall as Record<string, unknown> | undefined;
      if (fc) messages.push(toolCallEntry(fc.name ?? "", fc.args ?? {}));
    }
  }
  writeCompletionAttributes(span, messages);
}

/**
 * Set attributes for embedding responses
 */
function _setEmbeddingResponseAttributes(
  span: Span,
  response: Record<string, unknown>,
): void {
  // Single embedding response
  const embedding = response.embedding as Record<string, unknown> | undefined;
  if (embedding?.values !== undefined) {
    const values = embedding.values as number[];
    span.setAttribute("gen_ai.response.embedding_dimensions", values.length);
  }

  // Batch embedding response
  const embeddings = response.embeddings as
    | Array<Record<string, unknown>>
    | undefined;
  if (Array.isArray(embeddings)) {
    span.setAttribute("gen_ai.response.embedding_count", embeddings.length);
    if (embeddings.length > 0 && embeddings[0].values !== undefined) {
      const values = embeddings[0].values as number[];
      span.setAttribute("gen_ai.response.embedding_dimensions", values.length);
    }
  }
}
