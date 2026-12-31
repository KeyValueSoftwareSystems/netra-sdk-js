import { context, Span, trace, Tracer } from "@opentelemetry/api";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  ReadableSpan,
  SimpleSpanProcessor,
  SpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { describe, expect, it } from "vitest";
import { FilteringSpanExporter } from "../exporters";
import { AnthropicSdkUsageProcessor, markStreamRead } from "./anthropic-sdk-usage-processor";
import { RootInstrumentFilterProcessor } from "./root-instrument-filter-processor";

const NETRA_SCOPE = "netra.instrumentation.anthropic";
const SDK_SCOPE = "com.anthropic.sdk.typescript";
const PROMPT_TOKENS = "gen_ai.usage.prompt_tokens";
const SDK_INPUT_TOKENS = "gen_ai.usage.input_tokens";

function setup(processors: SpanProcessor[] = [new AnthropicSdkUsageProcessor()]) {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter), ...processors],
  });
  const start = (scope: string, name: string, parent?: Span): Span => {
    const tracer: Tracer = provider.getTracer(scope);
    const parentContext = parent ? trace.setSpan(context.active(), parent) : context.active();
    return tracer.startSpan(name, {}, parentContext);
  };
  const usageOf = (name: string): Record<string, unknown> => {
    const span = exporter.getFinishedSpans().find((finished) => finished.name === name);
    return Object.fromEntries(
      Object.entries(span?.attributes ?? {}).filter(([key]) => key.startsWith("gen_ai.usage.")),
    );
  };
  return { start, usageOf };
}

/** Ends an SDK span with usage under a Netra span that then ends with its own. */
function endBoth({ start }: ReturnType<typeof setup>, netraName: string, sdkScope = SDK_SCOPE): void {
  const netraSpan = start(NETRA_SCOPE, netraName);
  const sdkSpan = start(sdkScope, "sdk", netraSpan);
  sdkSpan.setAttribute(SDK_INPUT_TOKENS, 5);
  sdkSpan.end();
  netraSpan.setAttribute(PROMPT_TOKENS, 5);
  netraSpan.end();
}

describe("AnthropicSdkUsageProcessor", () => {
  it.each([[SDK_SCOPE], [`${SDK_SCOPE}.bedrock`]])("drops the usage of a %s span under a Netra call span", (scope) => {
    const tracing = setup();
    endBoth(tracing, "anthropic.chat", scope);

    expect(tracing.usageOf("sdk")).toEqual({});
    expect(tracing.usageOf("anthropic.chat")).toEqual({ [PROMPT_TOKENS]: 5 });
  });

  it.each([
    ["another scope", "com.anthropic.sdk.typescriptish", "anthropic.chat"],
    ["a tool runner's span as the parent", SDK_SCOPE, "anthropic.beta.tool.runner"],
  ])("keeps the usage of a span with %s", (_label, scope, netraName) => {
    const tracing = setup();
    endBoth(tracing, netraName, scope);

    expect(tracing.usageOf("sdk")).toEqual({ [SDK_INPUT_TOKENS]: 5 });
  });

  it("keeps the usage when Netra's span ended without any", () => {
    const { start, usageOf } = setup();
    const netraSpan = start(NETRA_SCOPE, "anthropic.stream");
    const sdkSpan = start(SDK_SCOPE, "sdk", netraSpan);
    netraSpan.end();
    sdkSpan.setAttribute(SDK_INPUT_TOKENS, 5);
    sdkSpan.end();

    expect(usageOf("sdk")).toEqual({ [SDK_INPUT_TOKENS]: 5 });
  });

  it("gives Netra's span the usage of a stream that failed while Netra read it", () => {
    const { start, usageOf } = setup();
    const netraSpan = start(NETRA_SCOPE, "anthropic.chat");
    netraSpan.setAttribute("llm.streaming", true);
    const sdkSpan = start(SDK_SCOPE, "sdk", netraSpan);
    markStreamRead(netraSpan);
    sdkSpan.setAttribute(SDK_INPUT_TOKENS, 5);
    sdkSpan.end();
    netraSpan.end();

    expect(usageOf("sdk")).toEqual({});
    expect(usageOf("anthropic.chat")).toEqual({ [SDK_INPUT_TOKENS]: 5 });
  });

  it.each<[string, string[], SpanProcessor[]]>([
    ["blockedSpans", ["anthropic.chat"], []],
    ["rootInstruments", [], [new RootInstrumentFilterProcessor(new Set(["openai"]))]],
  ])("keeps the usage when %s drops Netra's span", (_label, blockedSpans, processors) => {
    const filter = new FilteringSpanExporter(new InMemorySpanExporter(), blockedSpans);
    const isDropped = (span: ReadableSpan) => filter.isDropped(span);
    const tracing = setup([...processors, new AnthropicSdkUsageProcessor(isDropped)]);
    endBoth(tracing, "anthropic.chat");

    expect(tracing.usageOf("sdk")).toEqual({ [SDK_INPUT_TOKENS]: 5 });
  });

  it("counts once when a second Netra.init() adds the processor again", () => {
    const tracing = setup([new AnthropicSdkUsageProcessor(() => true), new AnthropicSdkUsageProcessor()]);
    endBoth(tracing, "anthropic.chat");

    // The first processor belongs to the exporter in use, so its verdict stands.
    expect(tracing.usageOf("sdk")).toEqual({ [SDK_INPUT_TOKENS]: 5 });
  });
});
