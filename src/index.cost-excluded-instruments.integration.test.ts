import Anthropic from "@anthropic-ai/sdk";
import { Attributes, trace } from "@opentelemetry/api";
import { ExportResultCode } from "@opentelemetry/core";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NetraInstruments } from "./config";
import { TrialAwareOTLPExporter } from "./exporters";
import { Netra } from "./index";

// The exporter is stubbed below, so this endpoint receives no spans.
const UNUSED_LOCAL_ENDPOINT = "http://127.0.0.1:9";
const OPENAI_SCOPE = "netra.instrumentation.openai";
const GROQ_SCOPE = "netra.instrumentation.groq";
const SESSION_ID = "session-1";

interface ExportedSpan {
  scope: string;
  attributes: Attributes;
}

// Attributes are copied at export time, so a strip that runs too late is caught.
const exported: ExportedSpan[] = [];
vi.spyOn(TrialAwareOTLPExporter.prototype, "export").mockImplementation((spans, resultCallback) => {
  for (const span of spans) {
    exported.push({ scope: span.instrumentationScope.name, attributes: { ...span.attributes } });
  }
  resultCallback({ code: ExportResultCode.SUCCESS });
});

/** Starts Netra as an app would; `unknown` stands for JavaScript callers, who can pass anything. */
async function initExcluding(costExcludedInstruments: unknown): Promise<void> {
  await Netra.init({
    appName: "cost-exclusion-test",
    disableBatch: true,
    registerShutdownHooks: false,
    costExcludedInstruments: costExcludedInstruments as Set<NetraInstruments> | undefined,
  });
}

/** Emits one usage-bearing span from `scope` and returns the attributes it was exported with. */
async function exportedFrom(scope: string): Promise<Attributes> {
  const from = exported.length;
  const span = trace.getTracer(scope).startSpan("chat");
  span.setAttribute("gen_ai.request.model", "gpt-x");
  span.setAttribute("gen_ai.usage.prompt_tokens", 120);
  span.end();
  // The first export of the process waits for async resource detection.
  await vi.waitFor(() => expect(exported).toHaveLength(from + 1));
  return exported[from]?.attributes ?? {};
}

function usageKeys(attributes: Attributes): string[] {
  return Object.keys(attributes).filter((key) => /^(gen_ai|llm)\.usage\.|^netra\.usage$/.test(key));
}

describe("Netra.init costExcludedInstruments, end to end", () => {
  let warnings: string[];

  beforeEach(() => {
    vi.stubEnv("NETRA_OTLP_ENDPOINT", UNUSED_LOCAL_ENDPOINT);
    vi.stubEnv("NETRA_API_KEY", "test-key");
    vi.stubEnv("NETRA_DEBUG", "");
    exported.length = 0;
    warnings = [];
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    });
  });

  afterEach(async () => {
    await Netra.shutdown();
    vi.unstubAllEnvs();
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  it("strips usage from excluded instrumentations only", async () => {
    await initExcluding(new Set([NetraInstruments.OPENAI]));

    const openai = await exportedFrom(OPENAI_SCOPE);
    expect(usageKeys(openai)).toEqual([]);
    expect(openai["gen_ai.request.model"]).toBe("gpt-x");
    expect((await exportedFrom(GROQ_SCOPE))["gen_ai.usage.prompt_tokens"]).toBe(120);
    expect(warnings).toEqual([]);
  });

  it.each([[NetraInstruments.ANTHROPIC], [NetraInstruments.ALL]])(
    "leaves no usage on any span of an Anthropic call when %s is excluded",
    async (instrument) => {
      await initExcluding(new Set([instrument]));
      const client = new Anthropic({
        apiKey: "test-key",
        maxRetries: 0,
        fetch: async () =>
          new Response(
            JSON.stringify({
              id: "msg_1",
              type: "message",
              role: "assistant",
              model: "claude-x",
              content: [{ type: "text", text: "hey" }],
              stop_reason: "end_turn",
              stop_sequence: null,
              usage: { input_tokens: 50, output_tokens: 9, cache_read_input_tokens: 11 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      });

      await client.messages.create({ model: "claude-x", max_tokens: 5, messages: [{ role: "user", content: "hi" }] });

      await vi.waitFor(() => expect(exported.length).toBeGreaterThanOrEqual(2));
      const anthropicSpans = exported.filter(({ scope }) => scope.includes("anthropic"));
      expect(anthropicSpans.map(({ scope }) => scope).sort()).toEqual([
        "com.anthropic.sdk.typescript",
        "netra.instrumentation.anthropic",
      ]);
      expect(anthropicSpans.flatMap(({ attributes }) => usageKeys(attributes))).toEqual([]);
    },
  );

  it.each([
    ["an array", [NetraInstruments.OPENAI], []],
    [
      "a Set holding undefined",
      new Set([undefined, NetraInstruments.OPENAI]),
      ["ignoring them: undefined."],
    ],
    [
      "a Set holding several unknown values",
      new Set(["litellm", 7, null, NetraInstruments.OPENAI]),
      ['ignoring them: "litellm", number, null.'],
    ],
  ])("excludes the known members of %s and keeps other attributes", async (_label, value, expectedWarnings) => {
    await initExcluding(value);
    Netra.setSessionId(SESSION_ID);

    const openai = await exportedFrom(OPENAI_SCOPE);
    expect(usageKeys(openai)).toEqual([]);
    expect(openai["netra.session_id"]).toBe(SESSION_ID);
    expect(openai["netra.instrumentation.name"]).toBe("openai");
    expect(warnings).toEqual(expectedWarnings.map((text) => expect.stringContaining(text)));
  });

  it.each([
    ["a string", "openai", 'got "openai"'],
    ["a number", 7, "got number"],
    ["a plain object", { openai: true }, "got object"],
  ])("warns and excludes nothing for %s", async (_label, value, expectedWarning) => {
    await initExcluding(value);
    Netra.setSessionId(SESSION_ID);

    const openai = await exportedFrom(OPENAI_SCOPE);
    expect(openai["gen_ai.usage.prompt_tokens"]).toBe(120);
    expect(openai["netra.session_id"]).toBe(SESSION_ID);
    expect(openai["netra.instrumentation.name"]).toBe("openai");
    expect(warnings).toEqual([expect.stringContaining(expectedWarning)]);
  });

  it.each([
    ["omitted", undefined],
    ["empty", new Set<NetraInstruments>()],
    ["another instrument", new Set([NetraInstruments.GROQ])],
  ])("drops the earlier exclusions after shutdown and a new init with the option %s", async (_label, next) => {
    await initExcluding(new Set([NetraInstruments.OPENAI]));
    expect(usageKeys(await exportedFrom(OPENAI_SCOPE))).toEqual([]);

    await Netra.shutdown();
    await initExcluding(next);

    expect((await exportedFrom(OPENAI_SCOPE))["gen_ai.usage.prompt_tokens"]).toBe(120);
    expect(usageKeys(await exportedFrom(GROQ_SCOPE))).toEqual(next?.size ? [] : ["gen_ai.usage.prompt_tokens"]);
  });
});
