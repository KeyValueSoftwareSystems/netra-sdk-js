/** Which hosts get the Netra key, for exported spans and for API calls, checked on what a local server receives. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closeServers, LocalServer, sendJson, serve } from "./__fixtures__/local-server";
import { NetraConfig } from "./config";
import { Netra } from "./index";

const KEY = "netra-key-TEST";
let server: LocalServer;
let output: string[];

beforeEach(async () => {
  output = [];
  for (const method of ["log", "debug", "info", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => void output.push(args.map(String).join(" ")));
  }
  for (const name of ["NETRA_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_ENDPOINT", "NETRA_API_KEY", "NETRA_HEADERS"]) {
    vi.stubEnv(name, undefined);
  }
  server = await serve((_req, res) => sendJson(res, {}));
});

afterEach(async () => {
  await Netra.shutdown();
  await closeServers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
}, 30_000);

/** Starts Netra, exports a span, makes an API call, and returns the headers of both requests. */
async function send(config: NetraConfig = {}) {
  await Netra.init({ disableBatch: true, registerShutdownHooks: false, ...config });
  Netra.startSpan("work").end();
  await Netra.prompts.getPrompt({ name: "p", label: "l" });
  await Netra.shutdown();
  const span = server.seen.find((r) => r.url.endsWith("/v1/traces"));
  const api = server.seen.find((r) => !r.url.endsWith("/v1/traces"));
  if (!span || !api) throw new Error(`missing request: ${server.seen.map((r) => r.url)}`);
  return [span.headers, api.headers];
}

const notSent = () => output.filter((line) => line.includes("NETRA_API_KEY is not sent"));

describe("the Netra key", () => {
  // C-AC3
  it("goes to any host in NETRA_OTLP_ENDPOINT, in both headers", async () => {
    vi.stubEnv("NETRA_OTLP_ENDPOINT", `${server.url}/telemetry`);
    vi.stubEnv("NETRA_API_KEY", KEY);
    for (const headers of await send()) {
      expect(headers["x-api-key"]).toBe(KEY);
      expect(headers.authorization).toBe(`Bearer ${KEY}`);
    }
    expect(notSent()).toEqual([]);
  }, 60_000);

  // C-AC3
  it("does not go to another host in OTEL_EXPORTER_OTLP_ENDPOINT, and one warning names it", async () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", `${server.url}/telemetry`);
    vi.stubEnv("NETRA_API_KEY", KEY);
    for (const headers of await send({ headers: { "x-team": "payments" } })) {
      expect(JSON.stringify(headers)).not.toContain(KEY);
      expect(headers.authorization).toBeUndefined();
      expect(headers["x-team"]).toBe("payments");
    }
    expect(notSent()).toHaveLength(1);
    expect(notSent()[0]).toContain(`127.0.0.1:${server.port}`);
    expect(notSent()[0]).toContain("set NETRA_OTLP_ENDPOINT");
  }, 60_000);

  // C-AC3
  it.each([
    ["NETRA_OTLP_ENDPOINT", KEY],
    ["OTEL_EXPORTER_OTLP_ENDPOINT", undefined],
  ])("does not replace or double a header the app set, with %s", async (variable, otherHeader) => {
    vi.stubEnv(variable, `${server.url}/telemetry`);
    vi.stubEnv("NETRA_API_KEY", KEY);
    for (const headers of await send({ headers: { "X-API-Key": "app-key" } })) {
      expect(headers["x-api-key"]).toBe("app-key");
      expect(headers.authorization).toBe(otherHeader && `Bearer ${otherHeader}`);
    }
  }, 60_000);

  // C-AC4
  it("arrives without the line break around it, and the headers object is unchanged", async () => {
    vi.stubEnv("NETRA_OTLP_ENDPOINT", `${server.url}/telemetry`);
    vi.stubEnv("NETRA_API_KEY", " KEY\n");
    const headers = { " x-team ": " payments\n", tabbed: "a\tb" };
    for (const received of await send({ headers })) {
      expect(received).toMatchObject({ "x-api-key": "KEY", authorization: "Bearer KEY", "x-team": "payments", tabbed: "a\tb" });
    }
    expect(headers).toEqual({ " x-team ": " payments\n", tabbed: "a\tb" });
  }, 60_000);

  // C-AC4
  it("is dropped when it has a line break inside, and is not printed", async () => {
    vi.stubEnv("NETRA_OTLP_ENDPOINT", `${server.url}/telemetry`);
    vi.stubEnv("NETRA_API_KEY", "hunter\n2-key");
    for (const headers of await send({ debugMode: true, headers: { "x-bad": "sec\nret", "x-good": "1" } })) {
      expect(headers["x-api-key"]).toBeUndefined();
      expect(headers["x-bad"]).toBeUndefined();
      expect(headers["x-good"]).toBe("1");
    }
    const text = output.join("\n");
    expect(text).toContain("NETRA_API_KEY contains a line break");
    expect(text).toContain('The header "x-bad" is not sent');
    expect(text).not.toMatch(/hunter|2-key|sec\nret/);
  }, 60_000);

  // C-AC4
  it("is in no other environment variable", async () => {
    vi.stubEnv("NETRA_OTLP_ENDPOINT", `${server.url}/telemetry`);
    vi.stubEnv("NETRA_API_KEY", KEY);
    await send();
    expect(Object.keys(process.env).filter((name) => process.env[name]?.includes(KEY))).toEqual(["NETRA_API_KEY"]);
  }, 60_000);
});

// C-AC2
describe.each(["http://user:hunter2@host:999999", "http://user:hunter2@ho st", "user:hunter2@host"])(
  "the invalid endpoint %s",
  (endpoint) => {
    it.each([false, true])("gives one error at init, and shutdown resolves, with debug mode %s", async (debugMode) => {
      vi.stubEnv("NETRA_OTLP_ENDPOINT", endpoint);
      vi.stubEnv("NETRA_API_KEY", KEY);
      const rejections: unknown[] = [];
      const onRejection = (reason: unknown) => rejections.push(reason);
      process.on("unhandledRejection", onRejection);
      await Netra.init({ debugMode, registerShutdownHooks: false });
      const errors = output.filter((line) => line.includes("NETRA_OTLP_ENDPOINT is not a valid http or https URL"));
      expect(errors).toHaveLength(1);
      Netra.startSpan("work").end();
      await expect(Netra.prompts.getPrompt({ name: "p", label: "l" })).resolves.toBeDefined();
      await expect(Netra.shutdown()).resolves.toBeUndefined();
      process.off("unhandledRejection", onRejection);
      expect(rejections).toEqual([]);
      expect(output.join("\n")).not.toContain("hunter2");
    }, 60_000);
  },
);
