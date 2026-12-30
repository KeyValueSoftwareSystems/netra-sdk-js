import { Attributes, Span } from "@opentelemetry/api";
import { ExportResult, ExportResultCode } from "@opentelemetry/core";
import {
  BasicTracerProvider,
  ReadableSpan,
  SimpleSpanProcessor,
  SpanExporter,
  SpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { describe, expect, it } from "vitest";
import { NetraInstruments } from "../config";
import { InstrumentationSpanProcessor, resolveCostExcludedNames } from "./instrumentation-span-processor";
import { SpanIOProcessor } from "./span-io-processor";

const OPENAI_SCOPE = "netra.instrumentation.openai";
const ANTHROPIC_SCOPE = "netra.instrumentation.anthropic";
const TRACELOOP_MISTRAL_SCOPE = "@traceloop/instrumentation-mistralai";
const MANUAL_SCOPE = "netra_sdk";

const CUSTOM_USAGE = JSON.stringify([
  { model: "anthropic/claude-sonnet-4.6", usage_type: "total", cost_in_usd: 0.14 },
]);

const USAGE_ATTRIBUTES: Attributes = {
  "netra.usage": CUSTOM_USAGE,
  "gen_ai.usage.prompt_tokens": 120,
  "gen_ai.usage.completion_tokens": 30,
  "gen_ai.usage.total_tokens": 150,
  "gen_ai.usage.input_tokens": 120,
  "gen_ai.usage.output_tokens": 30,
  "gen_ai.usage.cache_read_input_tokens": 10,
  "gen_ai.usage.cache_read.input_tokens": 10,
  "gen_ai.usage.cache_creation_input_tokens_5m": 4,
  "gen_ai.usage.prompt.character_count": 512,
  "llm.usage.total_tokens": 150,
  "gen_ai.audio.duration": 1.5,
};

// What a span keeps when nothing strips it: SpanIOProcessor renames the semconv
// input/output token keys to prompt/completion, which are already present.
const USAGE_AFTER_SPAN_IO: Attributes = Object.fromEntries(
  Object.entries(USAGE_ATTRIBUTES).filter(
    ([key]) => key !== "gen_ai.usage.input_tokens" && key !== "gen_ai.usage.output_tokens",
  ),
);

const KEPT_ATTRIBUTES: Attributes = {
  "gen_ai.request.model": "anthropic/claude-sonnet-4.6",
  "gen_ai.performance.time_to_first_token": 0.2,
  "netra.usage.source": "framework",
};

/**
 * Copies each span's attributes at export time. An exporter that kept the
 * span reference would also see attributes deleted after export started, so
 * it could not catch a strip that runs too late.
 */
class SnapshotExporter implements SpanExporter {
  readonly exported: Attributes[] = [];

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    for (const span of spans) {
      this.exported.push({ ...span.attributes });
    }
    resultCallback({ code: ExportResultCode.SUCCESS });
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

/** Makes each span refuse attribute deletes, as a later OTel with read-only attributes would. */
class UndeletableAttributesProcessor implements SpanProcessor {
  onStart(span: Span): void {
    const sdkSpan = span as unknown as { attributes: Attributes };
    sdkSpan.attributes = new Proxy(sdkSpan.attributes, { deleteProperty: () => false });
  }
  onEnd(): void {}
  shutdown(): Promise<void> {
    return Promise.resolve();
  }
  forceFlush(): Promise<void> {
    return Promise.resolve();
  }
}

/**
 * Mirrors production order: Traceloop registers the exporting processor before
 * Netra adds its own, and the SpanIO wrapper is registered before the
 * instrumentation processor.
 */
function buildProvider(
  exporter: SnapshotExporter,
  costExcludedInstruments?: Set<NetraInstruments>,
): BasicTracerProvider {
  return new BasicTracerProvider({
    spanProcessors: [
      new SimpleSpanProcessor(exporter),
      new SpanIOProcessor(),
      new InstrumentationSpanProcessor(resolveCostExcludedNames(costExcludedInstruments)),
    ],
  });
}

function emitSpan(
  provider: BasicTracerProvider,
  scope: string,
  options: { setLater?: Attributes; atCreation?: Attributes; viaSetAttributes?: boolean } = {},
): void {
  const span = provider.getTracer(scope).startSpan("chat", { attributes: options.atCreation });
  const later = options.setLater ?? {};
  if (options.viaSetAttributes) {
    span.setAttributes(later);
  } else {
    for (const [key, value] of Object.entries(later)) {
      if (value !== undefined) span.setAttribute(key, value);
    }
  }
  span.end();
}

function onlyExported(exporter: SnapshotExporter): Attributes {
  expect(exporter.exported).toHaveLength(1);
  return exporter.exported[0] ?? {};
}

function usageKeysPresent(attributes: Attributes): string[] {
  return Object.keys(USAGE_ATTRIBUTES).filter((key) => key in attributes);
}

function pick(attributes: Attributes, keys: string[]): Attributes {
  return Object.fromEntries(keys.map((key) => [key, attributes[key]]));
}

describe("InstrumentationSpanProcessor cost exclusion", () => {
  it("strips usage attributes from an excluded instrumentation's span before export", () => {
    const exporter = new SnapshotExporter();
    emitSpan(buildProvider(exporter, new Set([NetraInstruments.OPENAI])), OPENAI_SCOPE, {
      setLater: { ...USAGE_ATTRIBUTES, ...KEPT_ATTRIBUTES },
    });

    expect(usageKeysPresent(onlyExported(exporter))).toEqual([]);
  });

  it("keeps model, latency, usage source and instrumentation name on an excluded span", () => {
    const exporter = new SnapshotExporter();
    emitSpan(buildProvider(exporter, new Set([NetraInstruments.OPENAI])), OPENAI_SCOPE, {
      setLater: { ...USAGE_ATTRIBUTES, ...KEPT_ATTRIBUTES },
    });

    const attributes = onlyExported(exporter);
    expect(pick(attributes, Object.keys(KEPT_ATTRIBUTES))).toEqual(KEPT_ATTRIBUTES);
    expect(attributes["netra.instrumentation.name"]).toBe("openai");
  });

  it("strips usage passed at span creation", () => {
    const exporter = new SnapshotExporter();
    emitSpan(buildProvider(exporter, new Set([NetraInstruments.OPENAI])), OPENAI_SCOPE, {
      atCreation: { ...USAGE_ATTRIBUTES, ...KEPT_ATTRIBUTES },
    });

    const attributes = onlyExported(exporter);
    expect(usageKeysPresent(attributes)).toEqual([]);
    expect(attributes["gen_ai.request.model"]).toBe(KEPT_ATTRIBUTES["gen_ai.request.model"]);
  });

  it("strips usage set through setAttributes", () => {
    const exporter = new SnapshotExporter();
    emitSpan(buildProvider(exporter, new Set([NetraInstruments.OPENAI])), OPENAI_SCOPE, {
      setLater: USAGE_ATTRIBUTES,
      viaSetAttributes: true,
    });

    expect(usageKeysPresent(onlyExported(exporter))).toEqual([]);
  });

  it("strips usage when the scope name and enum value differ only by underscores", () => {
    const exporter = new SnapshotExporter();
    emitSpan(buildProvider(exporter, new Set([NetraInstruments.MISTRAL])), TRACELOOP_MISTRAL_SCOPE, {
      setLater: USAGE_ATTRIBUTES,
    });

    expect(usageKeysPresent(onlyExported(exporter))).toEqual([]);
  });

  it("keeps usage on a span from an instrumentation that is not excluded", () => {
    const exporter = new SnapshotExporter();
    emitSpan(buildProvider(exporter, new Set([NetraInstruments.OPENAI])), ANTHROPIC_SCOPE, {
      setLater: USAGE_ATTRIBUTES,
    });

    expect(onlyExported(exporter)).toMatchObject(USAGE_AFTER_SPAN_IO);
  });

  it.each([
    ["omitted", undefined],
    ["empty", new Set<NetraInstruments>()],
  ])("keeps usage when the excluded set is %s", (_label, excluded) => {
    const exporter = new SnapshotExporter();
    emitSpan(buildProvider(exporter, excluded), OPENAI_SCOPE, { setLater: USAGE_ATTRIBUTES });

    expect(onlyExported(exporter)).toMatchObject(USAGE_AFTER_SPAN_IO);
  });

  it("strips usage from every instrumentation when ALL is excluded", () => {
    const exporter = new SnapshotExporter();
    const provider = buildProvider(exporter, new Set([NetraInstruments.ALL]));
    emitSpan(provider, OPENAI_SCOPE, { setLater: USAGE_ATTRIBUTES });
    emitSpan(provider, ANTHROPIC_SCOPE, { setLater: USAGE_ATTRIBUTES });

    expect(exporter.exported.map(usageKeysPresent)).toEqual([[], []]);
  });

  it("keeps usage on a manual span when ALL is excluded", () => {
    const exporter = new SnapshotExporter();
    emitSpan(buildProvider(exporter, new Set([NetraInstruments.ALL])), MANUAL_SCOPE, {
      setLater: { "netra.usage": CUSTOM_USAGE },
    });

    expect(onlyExported(exporter)["netra.usage"]).toBe(CUSTOM_USAGE);
  });

  // The scope each NetraInstruments member's instrumentation emits spans under,
  // read from the Netra instrumentors and the installed Traceloop/OTel packages.
  // Prisma is left out: its tracer name carries no instrumentation prefix.
  const SCOPE_BY_INSTRUMENT: [string, NetraInstruments][] = [
    ["netra.instrumentation.openai", NetraInstruments.OPENAI],
    ["netra.instrumentation.google_genai", NetraInstruments.GOOGLE_GENAI],
    ["netra.instrumentation.google_generative_ai", NetraInstruments.GOOGLE_GENERATIVE_AI],
    ["netra.instrumentation.mistral_ai", NetraInstruments.MISTRAL],
    ["netra.instrumentation.groq", NetraInstruments.GROQ],
    ["@traceloop/instrumentation-vertexai", NetraInstruments.VERTEX_AI],
    ["@traceloop/instrumentation-together-ai", NetraInstruments.TOGETHER],
    ["netra.instrumentation.anthropic", NetraInstruments.ANTHROPIC],
    ["netra.instrumentation.typesafe", NetraInstruments.TYPESAFE],
    ["@traceloop/instrumentation-langchain", NetraInstruments.LANGCHAIN],
    ["netra.instrumentation.langgraph", NetraInstruments.LANGGRAPH],
    ["@traceloop/instrumentation-llamaindex", NetraInstruments.LLAMA_INDEX],
    ["netra.instrumentation.openai_agents", NetraInstruments.OPENAI_AGENTS],
    ["@traceloop/instrumentation-pinecone", NetraInstruments.PINECONE],
    ["@traceloop/instrumentation-qdrant", NetraInstruments.QDRANT],
    ["@traceloop/instrumentation-chromadb", NetraInstruments.CHROMADB],
    ["@opentelemetry/instrumentation-http", NetraInstruments.HTTP],
    ["netra.instrumentation.typeorm", NetraInstruments.TYPEORM],
    ["@opentelemetry/instrumentation-express", NetraInstruments.EXPRESS],
  ];

  it("lists a scope for every instrument except ALL and PRISMA", () => {
    const listed = SCOPE_BY_INSTRUMENT.map(([, instrument]) => instrument);
    const expected = Object.values(NetraInstruments).filter(
      (member) => member !== NetraInstruments.ALL && member !== NetraInstruments.PRISMA,
    );

    expect(listed.sort()).toEqual(expected.sort());
  });

  it.each(SCOPE_BY_INSTRUMENT)("strips usage from a %s span when %s is excluded by name or via ALL", (scope, instrument) => {
    const exporter = new SnapshotExporter();
    emitSpan(buildProvider(exporter, new Set([instrument])), scope, { setLater: USAGE_ATTRIBUTES });
    emitSpan(buildProvider(exporter, new Set([NetraInstruments.ALL])), scope, { setLater: USAGE_ATTRIBUTES });

    expect(exporter.exported.map(usageKeysPresent)).toEqual([[], []]);
  });

  // `@anthropic-ai/sdk` emits its own spans; its clients for other platforms append a suffix.
  it.each([
    ["com.anthropic.sdk.typescript", NetraInstruments.ANTHROPIC],
    ["com.anthropic.sdk.typescript", NetraInstruments.ALL],
    ["com.anthropic.sdk.typescript.bedrock", NetraInstruments.ANTHROPIC],
  ])("strips usage from the Anthropic SDK's own %s span when %s is excluded", (scope, instrument) => {
    const exporter = new SnapshotExporter();
    emitSpan(buildProvider(exporter, new Set([instrument])), scope, {
      setLater: { ...USAGE_ATTRIBUTES, ...KEPT_ATTRIBUTES },
    });

    const attributes = onlyExported(exporter);
    expect(usageKeysPresent(attributes)).toEqual([]);
    expect(attributes["gen_ai.request.model"]).toBe(KEPT_ATTRIBUTES["gen_ai.request.model"]);
  });

  it("keeps usage on the Anthropic SDK's own span when only another instrument is excluded", () => {
    const exporter = new SnapshotExporter();
    emitSpan(buildProvider(exporter, new Set([NetraInstruments.OPENAI])), "com.anthropic.sdk.typescript", {
      setLater: USAGE_ATTRIBUTES,
    });

    expect(onlyExported(exporter)).toMatchObject(USAGE_AFTER_SPAN_IO);
  });

  it("strips usage written after start when the span's attributes cannot be deleted", () => {
    const exporter = new SnapshotExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [
        new SimpleSpanProcessor(exporter),
        new UndeletableAttributesProcessor(),
        new InstrumentationSpanProcessor(resolveCostExcludedNames(new Set([NetraInstruments.OPENAI]))),
      ],
    });
    emitSpan(provider, OPENAI_SCOPE, {
      atCreation: { "gen_ai.usage.prompt_tokens": 1 },
      setLater: { "gen_ai.usage.completion_tokens": 30, "netra.usage": CUSTOM_USAGE },
    });

    const attributes = onlyExported(exporter);
    expect(attributes).not.toHaveProperty(["gen_ai.usage.completion_tokens"]);
    expect(attributes).not.toHaveProperty(["netra.usage"]);
  });

  // Decorators name their tracer after the function (`@task async openai()` has
  // scope "openai") and Netra.startSpan uses the caller's `moduleName`, so a
  // user-chosen name that equals an instrument must not be read as that instrumentation.
  it.each([
    ["openai", new Set([NetraInstruments.OPENAI])],
    ["openai", new Set([NetraInstruments.ALL])],
    ["llamaIndex", new Set([NetraInstruments.LLAMA_INDEX])],
    ["express", new Set([NetraInstruments.ALL])],
  ])("keeps usage on a manual span whose tracer is named %s", (scope, excluded) => {
    const exporter = new SnapshotExporter();
    emitSpan(buildProvider(exporter, excluded), scope, { setLater: { "netra.usage": CUSTOM_USAGE } });

    expect(onlyExported(exporter)["netra.usage"]).toBe(CUSTOM_USAGE);
  });
});
