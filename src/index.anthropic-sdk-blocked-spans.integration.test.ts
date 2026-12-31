/**
 * Runs the real Anthropic SDK, whose own tracing is on, with `blockedSpans`
 * naming Netra's span. In its own file because the export filter of the first
 * `Netra.init()` stays in use for the whole process.
 */
import Anthropic from "@anthropic-ai/sdk";
import { ExportResultCode } from "@opentelemetry/core";
import { expect, it, onTestFinished, vi } from "vitest";
import { sendJSON, startMockServer } from "./__fixtures__/llm-test-utils";
import { TrialAwareOTLPExporter } from "./exporters";
import { Netra } from "./index";

it("exports the usage once, on the Anthropic SDK's span, when blockedSpans names Netra's span", async () => {
  const exported: unknown[][] = [];
  vi.spyOn(TrialAwareOTLPExporter.prototype, "export").mockImplementation((spans, resultCallback) => {
    for (const { name, attributes } of spans) {
      exported.push([
        name,
        attributes["gen_ai.usage.prompt_tokens"],
        attributes["gen_ai.usage.completion_tokens"],
      ]);
    }
    resultCallback({ code: ExportResultCode.SUCCESS });
  });
  vi.stubEnv("NETRA_OTLP_ENDPOINT", "http://127.0.0.1:9");
  vi.stubEnv("NETRA_API_KEY", "test-key");
  const server = await startMockServer();
  onTestFinished(async () => {
    await server.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  server.handle((_req, res) =>
    sendJSON(res, 200, {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-test",
      content: [{ type: "text", text: "4" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 5, output_tokens: 2 },
    }),
  );

  await Netra.init({
    appName: "blocked-spans-test",
    disableBatch: false,
    registerShutdownHooks: false,
    blockedSpans: ["anthropic.chat"],
  });
  await new Anthropic({ apiKey: "test", baseURL: server.url, maxRetries: 0 }).messages.create({
    model: "claude-test",
    max_tokens: 64,
    messages: [{ role: "user", content: "What is 2+2?" }],
  });
  // Exports the batch.
  await Netra.shutdown();

  const anthropicSpans = exported.filter(([name]) => String(name).startsWith("anthropic."));
  expect(anthropicSpans).toEqual([["anthropic.messages.create", 5, 2]]);
});
