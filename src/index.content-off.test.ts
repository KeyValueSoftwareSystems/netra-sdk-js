/**
 * What is recorded with `traceContent: false` (JS-SEC-004, JS-SEC-005; spec sections 6 and 7).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./exporters/trialAwareOtlpExporter", async () =>
  (await import("./__fixtures__/netra-app")).memoryOtlpExporter(),
);

import { exported, loadPatchedHttp, warmUpExport } from "./__fixtures__/netra-app";
import { recordContent, TOOLS, WORD } from "./__fixtures__/content-scenario";
import { viaFetch, viaHttp, viaProxyForm } from "./__fixtures__/url-scenario";
import { Netra, NetraInstruments } from "./index";

beforeAll(async () => {
  vi.stubEnv("NETRA_OTLP_ENDPOINT", "http://netra.invalid/telemetry");
  vi.stubEnv("OTEL_NODE_EXCLUDED_URLS", "token=skip-me");
  await Netra.init({
    appName: "content-test",
    disableBatch: true,
    traceContent: false,
    registerShutdownHooks: false,
    instruments: new Set([NetraInstruments.HTTP, NetraInstruments.OPENAI]),
    rootInstruments: new Set([NetraInstruments.ALL]),
  });
  loadPatchedHttp();
  await warmUpExport();
}, 60_000);

afterAll(async () => {
  await Netra.shutdown();
  vi.unstubAllEnvs();
}, 30_000);

const attributes = (name: string) => exported.one(name).attributes;
const events = (name: string) =>
  Object.fromEntries(exported.one(name).events.map((e) => [e.name, e.attributes ?? {}]));

describe("with traceContent: false", () => {
  beforeAll(async () => {
    exported.reset();
    await recordContent();
  });

  // AC-15
  it("no content is in any span name, attribute, event or status", () => {
    expect(exported.all().length).toBeGreaterThan(12);
    expect(exported.text()).not.toContain(WORD);
    // Query vectors and stored vectors
    expect(exported.text()).not.toMatch(/0\.7123|0\.1\]|0\.2\]|0\.3\]/);
    for (const { attributes } of exported.all()) {
      expect(attributes).toMatchObject({ input: "", output: "", conversation: "[]" });
    }
  });

  // AC-15
  it("everything else is still recorded", () => {
    expect(attributes("diagnose")["netra.workflow.name"]).toBe("diagnose");
    expect(attributes("openai.response")).toMatchObject({
      "gen_ai.request.model": "gpt-test",
      "gen_ai.usage.prompt_tokens": 5,
      "gen_ai.usage.completion_tokens": 3,
    });
    expect(attributes("setters")).toMatchObject({ "netra.model": "gpt-test", "netra.custom.tier": "gold" });
    expect(events("setters")).toMatchObject({ feedback: { rating: "5" }, reserved: { note: "kept" } });
    expect(attributes("start-attributes").team).toBe("a");
    expect(attributes("typeorm.query")).toMatchObject({ "db.system": "typeorm", "db.operation": "SELECT", "db.rows_affected": 2 });
    expect(attributes("other-sql")["db.operation.name"]).toBe("SELECT");
    expect(events("failing").exception).toMatchObject({ "exception.message": "lookup failed" });

    expect(attributes("pinecone.query")).toMatchObject({
      "db.vector.query.top_k": 3,
      "db.vector.query.id": "query-id",
      "db.vector.query.include_values": false,
      "db.vector.query.include_metadata": true,
      "db.vector.query.result.namespace": "ns",
      "db.vector.query.result.read_units": 6,
      "db.vector.query.result.matches_length": 1,
      "db.vector.query.result.0.id": "vec-1",
      "db.vector.query.result.0.score": 0.9,
    });
    expect(events("pinecone.query")["pinecone.query.result.0.metadata"]).toEqual({});
    expect(attributes("qdrant.search")).toMatchObject({
      "db.vector.table_name": "patients",
      "db.vector.query.top_k": 4,
      "db.vector.query.result.matches_length": 1,
      "db.vector.query.result.0.id": "point-1",
      "db.vector.query.result.0.score": 0.8,
    });
    expect(Object.keys(attributes("vector-delete")).filter((k) => k.startsWith("db.vector.")).sort()).toEqual([
      "db.vector.delete.count",
      "db.vector.get.selector",
    ]);
  });

  it("credentials in the Vercel AI SDK's request headers are hidden, other headers are not", () => {
    const headers = Object.entries(attributes("vercel")).filter(([key]) => key.startsWith("ai.request.headers."));
    expect(Object.fromEntries(headers)).toEqual({
      "ai.request.headers.authorization": "[REDACTED]",
      "ai.request.headers.x-api-key": "[REDACTED]",
      "ai.request.headers.Cookie": "[REDACTED]",
      "ai.request.headers.x-trace": "t1",
      "ai.request.headers.user-agent": "ua",
    });
  });

  it("a trace is marked as having an LLM call when the model has no name", () => {
    expect(attributes("unnamed-model-root")["netra.trace.llm.call"]).toBe(true);
  });

  // AC-21
  it("tool definitions keep description and schema, without credentials", () => {
    const definitions = {
      tools: JSON.parse(String(attributes("openai.response").tools)),
      "gen_ai.tool.definitions": JSON.parse(String(attributes("traceloop-tools")["gen_ai.tool.definitions"])),
    };
    for (const list of Object.values(definitions)) {
      expect(list).toEqual([
        {
          type: "mcp",
          server_label: "gh",
          server_description: "GitHub search",
          server_url: "https://mcp.example",
          headers: "[REDACTED]",
          authorization: "[REDACTED]",
        },
        TOOLS[1],
      ]);
    }
    const together = attributes("traceloop-tools");
    expect(together["llm.request.functions.0.name"]).toBe("lookup");
    expect(together["llm.request.functions.0.description"]).toBe("Finds a record");
    expect(JSON.parse(String(together["llm.request.functions.0.arguments"]))).toEqual({
      ...TOOLS[1].parameters,
      authorization: "[REDACTED]",
      endpoint: "https://h",
    });
    expect(exported.text()).not.toContain("TOOLSECRET");
  });
});

describe("URLs with traceContent: false", () => {
  beforeEach(() => exported.reset());

  // AC-22
  it("are recorded without their query string", async () => {
    const expected = { "http.url": "http://127.0.0.1:PORT/find", "http.target": "/find" };
    const viaNode = await viaHttp("/find?q=shoes&api_key=SECRET");
    expect(viaNode.client).toEqual(expected);
    expect(viaNode.server).toEqual(expected);
    const viaUndici = await viaFetch("/find?q=shoes&api_key=SECRET");
    expect(viaUndici.client).toEqual({ "url.full": "http://127.0.0.1:PORT/find" });
    expect(viaUndici.server).toEqual(expected);
  });

  // AC-22
  it("have user:pass@ redacted", async () => {
    const { server } = await viaProxyForm("http://user:PASSWORD@shop.test/a?q=1");
    expect(server["http.url"]).toBe("http://REDACTED:REDACTED@shop.test/a");
    expect(exported.text()).not.toContain("PASSWORD");
  });

  // PR-1
  it("still identify a listed host for a call with a query string", async () => {
    const { configureBaggagePolicy } = await import("./utils/netra-baggage-propagator");
    configureBaggagePolicy({ propagateHosts: ["localhost"] });
    const { startReceiver } = await import("./__fixtures__/netra-app");
    const receiver = await startReceiver();
    try {
      await Netra.withSession({ userId: "alice" }, () => fetch(`http://localhost:${receiver.port}/?token=SECRET`));
      expect(receiver.headers[0].baggage).toBe("user_id=alice");
    } finally {
      configureBaggagePolicy({});
      await receiver.close();
    }
  });

  // AC-23
  it("OTEL_NODE_EXCLUDED_URLS still matches the original URL", async () => {
    exported.reset();
    await expect(viaHttp("/p?token=skip-me")).rejects.toThrow("expected one span of kind 2, got 0");
    await expect(viaFetch("/p?token=skip-me")).rejects.toThrow("expected one span of kind 2, got 0");
  });
});
