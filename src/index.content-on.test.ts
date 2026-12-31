/**
 * What is recorded with `traceContent: true` (spec sections 6 and 7).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./exporters/trialAwareOtlpExporter", async () =>
  (await import("./__fixtures__/netra-app")).memoryOtlpExporter(),
);

import { exported, loadPatchedHttp, warmUpExport } from "./__fixtures__/netra-app";
import { recordContent, TOOLS, WORD } from "./__fixtures__/content-scenario";
import { recordedUrls, viaFetch, viaHttp, viaProxyForm } from "./__fixtures__/url-scenario";
import { Netra, NetraInstruments } from "./index";

beforeAll(async () => {
  vi.stubEnv("NETRA_OTLP_ENDPOINT", "http://netra.invalid/telemetry");
  vi.stubEnv("OTEL_NODE_EXCLUDED_URLS", "token=skip-me");
  // SQL parameter values are recorded only on request.
  vi.stubEnv("NETRA_TRACE_DB_PARAMETERS", "true");
  await Netra.init({
    appName: "content-test",
    disableBatch: true,
    traceContent: true,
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

describe("with traceContent: true", () => {
  beforeAll(async () => {
    exported.reset();
    await recordContent();
  });

  // AC-16
  it("content is recorded", () => {
    expect(attributes("diagnose").input).toContain(WORD);
    expect(attributes("diagnose").output).toContain(WORD);
    expect(attributes("openai.response").input).toContain(WORD);
    expect(attributes("openai.response").output).toContain(`reply ${WORD}`);
    expect(attributes("root-span").input).toBe(WORD);
    expect(attributes("setters")).toMatchObject({ input: WORD, output: WORD, "netra.prompt": WORD, "netra.negative_prompt": WORD });
    expect(attributes("setters").conversation).toContain(WORD);
    const sql = `SELECT * FROM patients WHERE name = $1 -- ${WORD}`;
    expect(attributes("typeorm.query")).toMatchObject({
      input: sql,
      "db.statement": sql,
      "db.statement.parameters": JSON.stringify([WORD]),
    });
    expect(attributes("pinecone.query")["db.vector.query.metadata_filter"]).toContain(WORD);
    expect(events("pinecone.query")["pinecone.query.result.0.metadata"]).toEqual({ diagnosis: WORD });
    expect(attributes("qdrant.search")["db.vector.query.result.0.metadata"]).toContain(WORD);
    expect(events("setters").reserved).toEqual({ "gen_ai.prompt": WORD, note: "kept" });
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

describe("URLs with traceContent: true", () => {
  beforeEach(() => exported.reset());

  // AC-22
  it("secret parameters are redacted, others and page_token are not", async () => {
    const path = "/find?q=shoes&api_key=SECRET&page_token=p1";
    const redacted = "/find?q=shoes&api_key=REDACTED&page_token=p1";
    const viaNode = await viaHttp(path);
    const expected = { "http.url": `http://127.0.0.1:PORT${redacted}`, "http.target": redacted };
    expect(viaNode.client).toEqual(expected);
    expect(viaNode.server).toEqual(expected);
    const viaUndici = await viaFetch(path);
    expect(viaUndici.client).toEqual({
      "url.full": `http://127.0.0.1:PORT${redacted}`,
      "url.query": redacted.slice("/find".length),
    });
    expect(viaUndici.server).toEqual(expected);
  });

  // AC-22
  it("user:pass@ is redacted in outgoing calls and in absolute-form requests", async () => {
    const outgoing = await viaHttp("/a?q=1", "user:PASSWORD@");
    expect(outgoing.client["http.url"]).toBe("http://REDACTED:REDACTED@127.0.0.1:PORT/a?q=1");
    const proxied = await viaProxyForm("http://user:PASSWORD@shop.test/a?token=SECRET");
    expect(proxied.server).toEqual({
      "http.url": "http://REDACTED:REDACTED@shop.test/a?token=REDACTED",
      "http.target": "/a?token=REDACTED",
    });
    expect(proxied.client["http.target"]).toBe("http://REDACTED:REDACTED@shop.test/a?token=REDACTED");
    expect(exported.text()).not.toMatch(/PASSWORD|SECRET/);
  });

  // AC-23
  it("a URL without secrets is unchanged, and the attribute names do not depend on redaction", async () => {
    const path = "/a%20b/c?q=x+y%2F&empty=&flag&page=2";
    for (const via of [viaHttp, viaFetch]) {
      const plain = await via(path);
      expect(plain.server).toEqual({ "http.url": `http://127.0.0.1:PORT${path}`, "http.target": path });
      expect(Object.values(plain.client)).toContain(`http://127.0.0.1:PORT${path}`);
      const secret = await via(`${path}&token=SECRET`);
      expect(secret.keys).toEqual(plain.keys);
    }
  });

  // SEC-3: what instrumentation-http already hid stays hidden when Netra replaces the URL.
  it("keeps AWSAccessKeyId hidden in http.url", async () => {
    const { client } = await viaHttp("/o?AWSAccessKeyId=AKIA&Signature=SECRET");
    expect(client["http.url"]).toBe("http://127.0.0.1:PORT/o?AWSAccessKeyId=REDACTED&Signature=REDACTED");
  });

  // SEC-5
  it("a URL that can't be processed is recorded as [REDACTED]", async () => {
    const { server } = await recordedUrls(async (app) => {
      const { connect } = await import("node:net");
      await new Promise<void>((resolve, reject) => {
        const socket = connect(app.port, "127.0.0.1", () =>
          socket.write("GET http://[bad/?token=SECRET HTTP/1.1\r\nHost: h\r\nConnection: close\r\n\r\n"),
        );
        socket.on("error", reject).on("close", () => resolve()).resume();
      });
      Netra.startSpan("client").end();
    });
    expect(server).toEqual({ "http.url": "[REDACTED]", "http.target": "[REDACTED]" });
  });

  // AC-23
  it("OTEL_NODE_EXCLUDED_URLS still matches the original URL", async () => {
    exported.reset();
    await expect(viaHttp("/p?token=skip-me")).rejects.toThrow("expected one span of kind 2, got 0");
    await expect(viaFetch("/p?token=skip-me")).rejects.toThrow("expected one span of kind 2, got 0");
  });
});
