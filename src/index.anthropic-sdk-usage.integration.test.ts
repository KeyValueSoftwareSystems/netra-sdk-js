/**
 * Runs the real Anthropic SDK, whose own tracing is on, against a local mock
 * server: the usage of one call must be exported on one span.
 */
import Anthropic from "@anthropic-ai/sdk";
import { Attributes, trace } from "@opentelemetry/api";
import { ExportResultCode } from "@opentelemetry/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { MockServer, sendJSON, sendSSE, startMockServer } from "./__fixtures__/llm-test-utils";
import { NetraConfig, NetraInstruments } from "./config";
import { TrialAwareOTLPExporter } from "./exporters";
import { Netra } from "./index";

const ANTHROPIC_SDK_SPAN = "anthropic.messages.create";
const PROMPT = "What is 2+2?";
const PARAMS = {
  model: "claude-test",
  max_tokens: 64,
  messages: [{ role: "user" as const, content: PROMPT }],
};
const MESSAGE = {
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude-test",
  content: [{ type: "text", text: "4" }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 5, output_tokens: 2 },
};
const EVENTS = [
  {
    type: "message_start",
    message: { ...MESSAGE, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "4" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
  { type: "message_stop" },
].map((data) => ({ event: data.type, data }));

const respond: Parameters<MockServer["handle"]>[0] = (_req, res, body) =>
  body.stream ? sendSSE(res, EVENTS) : sendJSON(res, 200, MESSAGE);

interface ExportedSpan {
  name: string;
  spanId: string;
  parentSpanId: string | undefined;
  attributes: Attributes;
}

// Attributes are copied at export time, so usage that moves too late is caught.
const exported: ExportedSpan[] = [];
vi.spyOn(TrialAwareOTLPExporter.prototype, "export").mockImplementation((spans, resultCallback) => {
  for (const span of spans) {
    exported.push({
      name: span.name,
      spanId: span.spanContext().spanId,
      parentSpanId: span.parentSpanContext?.spanId,
      attributes: { ...span.attributes },
    });
  }
  resultCallback({ code: ExportResultCode.SUCCESS });
});

async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const _ of stream);
}

/** The exported spans that carry usage, as `[name, prompt tokens, completion tokens]`. */
function countedSpans(): unknown[][] {
  return exported
    .filter(({ attributes }) => Object.keys(attributes).some((key) => key.startsWith("gen_ai.usage.")))
    .map(({ name, attributes }) => [
      name,
      attributes["gen_ai.usage.prompt_tokens"],
      attributes["gen_ai.usage.completion_tokens"],
    ]);
}

describe("usage of an Anthropic call that the Anthropic SDK also traces", () => {
  let server: MockServer;
  let client: Anthropic;

  beforeAll(async () => {
    server = await startMockServer();
    server.handle(respond);
  });

  beforeEach(() => {
    vi.stubEnv("NETRA_OTLP_ENDPOINT", "http://127.0.0.1:9");
    vi.stubEnv("NETRA_API_KEY", "test-key");
  });

  afterEach(async () => {
    await Netra.shutdown();
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await server.close();
    vi.restoreAllMocks();
  });

  /** Makes a call with Netra on and waits for both the call's spans to end. */
  async function run(call: () => Promise<unknown>, config: Partial<NetraConfig> = {}): Promise<void> {
    await Netra.init({ appName: "usage-test", disableBatch: true, registerShutdownHooks: false, ...config });
    client = new Anthropic({ apiKey: "test", baseURL: server.url, maxRetries: 0 });
    // The first export of the process waits for async resource detection.
    trace.getTracer("warm-up").startSpan("warm-up").end();
    await vi.waitFor(() => expect(exported.some(({ name }) => name === "warm-up")).toBe(true));
    exported.length = 0;
    await call();
    await vi.waitFor(() =>
      expect(exported.filter(({ name }) => name === ANTHROPIC_SDK_SPAN)).toHaveLength(1),
    );
  }

  it.each<[string, string, () => Promise<unknown>]>([
    ["messages.create", "anthropic.chat", () => client.messages.create(PARAMS)],
    [
      "messages.create with stream: true",
      "anthropic.chat",
      async () => drain(await client.messages.create({ ...PARAMS, stream: true })),
    ],
    ["messages.stream, iterated", "anthropic.stream", () => drain(client.messages.stream(PARAMS))],
    [
      "messages.stream, finalMessage()",
      "anthropic.stream",
      () => client.messages.stream(PARAMS).finalMessage(),
    ],
    // Netra's stream wrapper sees no usage here, so it comes from the SDK's span.
    [
      "messages.stream, finalText()",
      "anthropic.stream",
      () => client.messages.stream(PARAMS).finalText(),
    ],
    ["beta.messages.create", "anthropic.beta", () => client.beta.messages.create(PARAMS)],
    [
      "beta.messages.stream",
      "anthropic.beta.stream",
      () => client.beta.messages.stream(PARAMS).finalMessage(),
    ],
  ])("is only on Netra's span for %s", async (_label, netraSpanName, call) => {
    await run(call);

    await vi.waitFor(() => expect(countedSpans()).toEqual([[netraSpanName, 5, 2]]));
    const netraSpan = exported.find(({ name }) => name === netraSpanName);
    const sdkSpan = exported.find(({ name }) => name === ANTHROPIC_SDK_SPAN);
    expect(sdkSpan?.parentSpanId).toBe(netraSpan?.spanId);
    expect(sdkSpan?.attributes["gen_ai.request.model"]).toBe("claude-test");
  });

  it("stays on the SDK's span for a stream that bypasses Netra's wrapper", async () => {
    await run(async () => {
      const { data } = await client.messages.create({ ...PARAMS, stream: true }).withResponse();
      await drain(data);
    });

    expect(countedSpans()).toEqual([[ANTHROPIC_SDK_SPAN, 5, 2]]);
  });

  // On both paths the usage comes from the SDK's span, whose input tokens already
  // include the cached ones, so they must not be added again.
  it.each<[string, string, () => Promise<unknown>]>([
    [
      "messages.stream, finalText()",
      "anthropic.stream",
      () => client.messages.stream(PARAMS).finalText(),
    ],
    [
      "messages.create with stream: true, withResponse()",
      ANTHROPIC_SDK_SPAN,
      async () => {
        const { data } = await client.messages.create({ ...PARAMS, stream: true }).withResponse();
        await drain(data);
      },
    ],
  ])("includes cached tokens once for %s", async (_label, countedSpanName, call) => {
    const usage = {
      input_tokens: 100,
      cache_read_input_tokens: 30,
      cache_creation_input_tokens: 7,
      output_tokens: 1,
    };
    const events = EVENTS.map(({ event, data }) =>
      event === "message_start"
        ? { event, data: { ...data, message: { ...MESSAGE, content: [], stop_reason: null, usage } } }
        : { event, data },
    );
    server.handle((_req, res) => sendSSE(res, events));
    onTestFinished(() => server.handle(respond));
    await run(call);

    await vi.waitFor(() => expect(countedSpans()).toEqual([[countedSpanName, 137, 2]]));
    expect(exported.find(({ name }) => name === countedSpanName)?.attributes).toMatchObject({
      "gen_ai.usage.cache_read.input_tokens": 30,
      "gen_ai.usage.cache_creation.input_tokens": 7,
    });
  });

  const createStream = () => client.messages.create({ ...PARAMS, stream: true });
  const messageStream = async () => client.messages.stream(PARAMS);

  // Neither stream gives Netra's span the final output count: it keeps the 1
  // from `message_start`, as with SDK versions that don't trace.
  it.each([
    ["messages.create with stream: true", "anthropic.chat", createStream],
    ["messages.stream", "anthropic.stream", messageStream],
  ])("is counted once when the app leaves %s early", async (_label, netraSpanName, open) => {
    await run(async () => {
      for await (const _ of await open()) break;
    });

    await vi.waitFor(() => expect(exported.map(({ name }) => name)).toContain(netraSpanName));
    expect(countedSpans()).toEqual([[netraSpanName, 5, 1]]);
  });

  it.each([
    // Netra records no usage for a failed stream, so it comes from the SDK's
    // span, which leaves out an output count that isn't final.
    ["messages.create with stream: true", "anthropic.chat", createStream, undefined],
    ["messages.stream", "anthropic.stream", messageStream, 1],
  ])("is counted once when the connection drops during %s", async (_label, netraSpanName, open, outputTokens) => {
    server.handle((_req, res) => {
      sendSSE(res, EVENTS.slice(0, 3), { end: false });
      setTimeout(() => res.destroy(), 20);
    });
    onTestFinished(() => server.handle(respond));
    await run(async () => {
      await expect(open().then(drain)).rejects.toThrow();
    });

    await vi.waitFor(() => expect(exported.map(({ name }) => name)).toContain(netraSpanName));
    expect(countedSpans()).toEqual([[netraSpanName, 5, outputTokens]]);
  });

  it("moves no content to the exported spans when traceContent is false", async () => {
    await run(() => client.messages.stream(PARAMS).finalText(), { traceContent: false });

    await vi.waitFor(() => expect(countedSpans()).toEqual([["anthropic.stream", 5, 2]]));
    expect(JSON.stringify(exported)).not.toContain(PROMPT);
  });

  // Last, because the provider outlives Netra.shutdown(): this init's root filter
  // would also drop Netra's Anthropic spans in later tests.
  it("stays on the SDK's span when Netra's Anthropic instrumentation is blocked", async () => {
    await run(() => client.messages.create(PARAMS), {
      blockInstruments: new Set([NetraInstruments.ANTHROPIC]),
    });

    expect(countedSpans()).toEqual([[ANTHROPIC_SDK_SPAN, 5, 2]]);
  });
});
