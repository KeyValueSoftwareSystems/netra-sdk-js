import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { context, Span, trace, Tracer } from "@opentelemetry/api";
import {
  BasicTracerProvider,
  BatchSpanProcessor,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  SpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { describe, expect, it, onTestFinished } from "vitest";
import { FilteringSpanExporter } from "../exporters";
import { AnthropicSdkUsageProcessor, markStreamRead } from "./anthropic-sdk-usage-processor";
import { LocalFilteringSpanProcessor, withBlockedSpansLocal } from "./localfiltering-span-processor";
import { RootInstrumentFilterProcessor } from "./root-instrument-filter-processor";

const NETRA_SCOPE = "netra.instrumentation.anthropic";
const SDK_SCOPE = "com.anthropic.sdk.typescript";
const PROMPT_TOKENS = "gen_ai.usage.prompt_tokens";
const SDK_INPUT_TOKENS = "gen_ai.usage.input_tokens";
const CACHE_WRITE_TOKENS = "gen_ai.usage.cache_write.input_tokens";
const CACHE_CREATION_TOKENS = "gen_ai.usage.cache_creation.input_tokens";

/** Sends spans through the real export filter, all in one batch or one by one. */
function setupFiltered(blockedSpans: string[], batch: boolean) {
  const exporter = new InMemorySpanExporter();
  const filter = new FilteringSpanExporter(exporter, blockedSpans);
  const provider = new BasicTracerProvider({
    spanProcessors: [
      batch ? new BatchSpanProcessor(filter) : new SimpleSpanProcessor(filter),
      new RootInstrumentFilterProcessor(new Set(["openai"])),
      new LocalFilteringSpanProcessor(),
      new AnthropicSdkUsageProcessor((span) => filter.isBlockedByName(span)),
    ],
  });
  return { exporter, provider };
}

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

  // Whether the export filter drops Netra's span depends on the spans that
  // share its batch, so the count must be right for every split into batches.
  describe.each([
    ["one batch", true, false],
    ["a batch per span", false, false],
    ["the SDK's span in an earlier batch than Netra's", true, true],
  ])("with rootInstruments that leave out Anthropic, in %s", (_label, batch, flushBetween) => {
    it.each<[string, string[], string[], string | null]>([
      ["no parent", [], [], null],
      ["a surviving parent", [], [], "app.parent"],
      ["a parent in blockedSpans", ["app.parent"], [], "app.parent"],
      ["a parent in withBlockedSpansLocal", [], ["app.parent"], "app.parent"],
      ["Netra's span in blockedSpans", ["anthropic.chat"], [], "app.parent"],
      ["the SDK's span in blockedSpans", ["sdk"], [], "app.parent"],
    ])("exports the usage once with %s", async (_case, blocked, locallyBlocked, parentName) => {
      const contextManager = new AsyncLocalStorageContextManager().enable();
      context.setGlobalContextManager(contextManager);
      onTestFinished(() => context.disable());
      const { exporter, provider } = setupFiltered(blocked, batch);
      await withBlockedSpansLocal(locallyBlocked, async () => {
        const start = (scope: string, name: string, parent: Span | null): Span =>
          provider
            .getTracer(scope)
            .startSpan(name, {}, parent ? trace.setSpan(context.active(), parent) : context.active());
        const parent = parentName === null ? null : start("app", parentName, null);
        const netraSpan = start(NETRA_SCOPE, "anthropic.chat", parent);
        const sdkSpan = start(SDK_SCOPE, "sdk", netraSpan);
        sdkSpan.setAttribute(SDK_INPUT_TOKENS, 5);
        sdkSpan.end();
        if (flushBetween) await provider.forceFlush();
        netraSpan.setAttribute(PROMPT_TOKENS, 5);
        netraSpan.end();
        parent?.end();
        await provider.forceFlush();
      });

      const counts = exporter
        .getFinishedSpans()
        .map(({ attributes }) => attributes[SDK_INPUT_TOKENS] ?? attributes[PROMPT_TOKENS])
        .filter((count) => count !== undefined);
      expect(counts).toEqual([5]);
    });
  });

  it("keeps the usage when blockedSpans drops Netra's span", () => {
    const tracing = setup([new AnthropicSdkUsageProcessor((span) => span.name === "anthropic.chat")]);
    endBoth(tracing, "anthropic.chat");

    expect(tracing.usageOf("sdk")).toEqual({ [SDK_INPUT_TOKENS]: 5 });
  });

  it("puts the usage back on Netra's span when the SDK's span ended without any", () => {
    const tracing = setup([new RootInstrumentFilterProcessor(new Set(["openai"])), new AnthropicSdkUsageProcessor()]);
    const netraSpan = tracing.start(NETRA_SCOPE, "anthropic.chat", tracing.start("app", "app.parent"));
    tracing.start(SDK_SCOPE, "sdk", netraSpan).end();
    netraSpan.setAttribute(PROMPT_TOKENS, 5);
    netraSpan.end();

    expect(tracing.usageOf("anthropic.chat")).toEqual({ [PROMPT_TOKENS]: 5 });
  });

  it.each([
    ["the SDK's span has no Netra parent", "app", "sdk"],
    ["the usage is moved to Netra's span", NETRA_SCOPE, "anthropic.stream"],
  ])("writes cache-write tokens under the backend's name too when %s", (_label, parentScope, countedSpan) => {
    const tracing = setup();
    const parent = tracing.start(parentScope, "anthropic.stream");
    const sdkSpan = tracing.start(SDK_SCOPE, "sdk", parent);
    sdkSpan.setAttribute(CACHE_WRITE_TOKENS, 7);
    sdkSpan.end();
    parent.end();

    expect(tracing.usageOf(countedSpan)).toEqual({ [CACHE_WRITE_TOKENS]: 7, [CACHE_CREATION_TOKENS]: 7 });
  });

  it("counts once when a second Netra.init() adds the processor again", () => {
    const tracing = setup([new AnthropicSdkUsageProcessor((span) => span.name === "anthropic.chat"), new AnthropicSdkUsageProcessor()]);
    endBoth(tracing, "anthropic.chat");

    // The first processor belongs to the exporter in use, so its verdict stands.
    expect(tracing.usageOf("sdk")).toEqual({ [SDK_INPUT_TOKENS]: 5 });
  });
});
