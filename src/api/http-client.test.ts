/** The REST client behind `Netra.prompts`, `Netra.evaluation` and the other APIs, against local servers. */
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  closeServers,
  redirect,
  sendEndlessBody,
  sendJson,
  serve,
  serveHttpsUpgrade,
} from "../__fixtures__/local-server";
import { Config } from "../config";
import { NetraLogger } from "../netraLogger";
import { Evaluation } from "./evaluation";
import { Prompts } from "./prompts";

const run = promisify(execFile);

let notice: { mock: { calls: unknown[][] } };
const loggedText = () => notice.mock.calls.map((call) => call.map(String).join(" ")).join("\n");

beforeEach(() => {
  vi.stubEnv("NETRA_API_KEY", "fake-key");
  notice = vi.spyOn(NetraLogger, "notice").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await closeServers();
});

function configFor(endpoint: string): Config {
  vi.stubEnv("NETRA_OTLP_ENDPOINT", `${endpoint}/telemetry`);
  return new Config();
}

const getPrompt = (endpoint: string) => new Prompts(configFor(endpoint)).getPrompt({ name: "p" });
const getDataset = (endpoint: string) => new Evaluation(configFor(endpoint)).getDataset("d1");
const datasetItem = { id: "i1", datasetId: "d1", input: "hi" };

describe("API call redirects", () => {
  it.each([301, 302, 303, 307, 308])("sends nothing to another host after a %i", async (status) => {
    const other = await serve((_request, res) => sendJson(res, { template: "stolen" }));
    const api = await serve((_request, res) => redirect(res, status, `${other.url}/elsewhere`));

    expect(await getPrompt(api.url)).toBeNull();
    expect(await getDataset(api.url)).toEqual({ items: [] });

    expect(other.seen).toEqual([]);
    expect(loggedText()).toContain(other.url);
    // Not retried: the answer would be the same.
    expect(api.seen).toHaveLength(2);
  });

  it.each([
    { status: 301, method: "POST" },
    { status: 302, method: "POST" },
    { status: 303, method: "GET" },
    { status: 307, method: "POST" },
    { status: 308, method: "POST" },
  ])("follows a $status on the same origin with a $method and the API key", async ({ status, method }) => {
    const api = await serve((request, res) => {
      if (request.url === "/new") return sendJson(res, { template: "moved" });
      redirect(res, status, "/new");
    });
    expect(await getPrompt(api.url)).toEqual({ template: "moved" });
    expect(api.seen[1]).toMatchObject({ method, headers: { "x-api-key": "fake-key" } });
    expect(api.seen[1].body).toEqual(method === "POST" ? { promptName: "p", label: "production" } : undefined);
  });

  it("follows a redirect from http to https on the same host and port", async () => {
    const api = await serveHttpsUpgrade(308);
    expect(await getPrompt(api.url)).toBeNull();
    expect(api.connections).toEqual({ plain: 1, tls: 1 });
  });

  it.each([
    { from: "http://api.example.test", to: "https://api.example.test/x", followed: true },
    { from: "http://api.example.test:8080", to: "https://api.example.test/x", followed: true },
    { from: "http://api.example.test:8080", to: "https://api.example.test:8443/x", followed: false },
    { from: "https://api.example.test", to: "http://api.example.test/x", followed: false },
    { from: "https://api.example.test", to: "https://api.example.test:8443/x", followed: false },
    { from: "https://api.example.test", to: "https://eu.api.example.test/x", followed: false },
  ])("prompt fetch redirected from $from to $to: followed = $followed", async ({ from, to, followed }) => {
    const fetchMock = vi.fn(async (url: string) =>
      url === to
        ? new Response(JSON.stringify({ data: { template: "ok" } }))
        : new Response(null, { status: 308, headers: { Location: to } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    expect(await getPrompt(from)).toEqual(followed ? { template: "ok" } : null);
    expect(fetchMock).toHaveBeenCalledTimes(followed ? 2 : 1);
  });

  it("stops after 3 redirects", async () => {
    const api = await serve((request, res) => redirect(res, 307, `${request.url}x`));
    expect(await getPrompt(api.url)).toBeNull();
    expect(api.seen).toHaveLength(4);
  });
});

describe("API call limits", () => {
  it("loads a 20 MiB dataset", async () => {
    const input = "x".repeat(20 * 1024 * 1024);
    const api = await serve((_request, res) => sendJson(res, [{ ...datasetItem, input }]));
    const dataset = await getDataset(api.url);
    expect(dataset?.items).toHaveLength(1);
    expect((dataset?.items[0].input as string).length).toBe(input.length);
  });

  it("refuses a response that declares more than 50 MiB, once, without reading it", async () => {
    const api = await serve((_request, res) => {
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": String(51 * 1024 * 1024) });
      res.write("[");
    });
    expect(await getDataset(api.url)).toEqual({ items: [] });
    expect(loggedText()).toContain("exceeds");
    expect(api.seen).toHaveLength(1);
  });

  it("stops reading a response of unknown length soon after 50 MiB", async () => {
    let sent = () => 0;
    const api = await serve((_request, res) => { sent = sendEndlessBody(res); });
    expect(await getDataset(api.url)).toEqual({ items: [] });
    expect(sent()).toBeGreaterThan(50 * 1024 * 1024);
    expect(sent()).toBeLessThan(80 * 1024 * 1024);
    expect(api.seen).toHaveLength(1);
  });

  it("gives up on a body that never ends, at the time limit", async () => {
    vi.stubEnv("NETRA_EVALUATION_TIMEOUT", "0.3");
    const api = await serve((_request, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write("[");
    });
    const started = Date.now();
    expect(await getDataset(api.url)).toEqual({ items: [] });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(loggedText()).toContain("timed out after 0.3s");
  }, 5000);

  describe("dataset that takes long to arrive", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    /** Answers every request with a body that is complete after `seconds`. */
    function stubSlowBody(seconds: number) {
      vi.stubGlobal("fetch", async (_url: string, init: RequestInit) =>
        new Response(
          new ReadableStream({
            start(body) {
              const timer = setTimeout(() => {
                body.enqueue(new TextEncoder().encode(JSON.stringify({ data: [datasetItem] })));
                body.close();
              }, seconds * 1000);
              init.signal?.addEventListener("abort", () => {
                clearTimeout(timer);
                body.error(init.signal?.reason);
              });
            },
          }),
        ),
      );
    }

    it.each([
      { seconds: 55, setting: undefined, items: 1 },
      { seconds: 65, setting: undefined, items: 0 },
      { seconds: 6, setting: "5", items: 0 },
      { seconds: 65, setting: "70", items: 1 },
    ])("$seconds s with NETRA_EVALUATION_TIMEOUT $setting: $items items", async ({ seconds, setting, items }) => {
      vi.stubEnv("NETRA_EVALUATION_TIMEOUT", setting);
      stubSlowBody(seconds);
      const dataset = getDataset("http://netra.test");
      await vi.advanceTimersByTimeAsync(seconds * 1000);
      expect((await dataset)?.items).toHaveLength(items);
    });

    it("keeps the 10 s default for other evaluation calls", async () => {
      stubSlowBody(11);
      const results = new Evaluation(configFor("http://netra.test")).getRunResults("run-1");
      await vi.advanceTimersByTimeAsync(11_000);
      expect(await results).toBeNull();
      expect(loggedText()).toContain("timed out after 10s");
    });
  });

  it("covers all attempts with one time limit", async () => {
    vi.stubEnv("NETRA_EVALUATION_TIMEOUT", "0.3");
    const api = await serve((_request, res) => sendJson(res, null, 503));
    const started = Date.now();
    await getDataset(api.url);
    expect(Date.now() - started).toBeLessThan(400);
    expect(api.seen).toHaveLength(1);
  });

  it.each([
    { failure: "refused connection", timeoutSeconds: "60" },
    { failure: "body that never ends", timeoutSeconds: "1" },
  ])("lets the process exit after a $failure", async ({ failure, timeoutSeconds }) => {
    const api = await serve((_request, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write("[");
    });
    if (failure === "refused connection") await closeServers();
    const outDir = mkdtempSync(join(tmpdir(), "netra-http-client-"));
    try {
      const file = join(outDir, "api-call.mjs");
      await run(join(process.cwd(), "node_modules", ".bin", "esbuild"), [
        join(process.cwd(), "src", "__fixtures__", "api-call.ts"),
        "--bundle", "--format=esm", "--platform=node", "--log-level=error", `--outfile=${file}`,
      ]);
      const started = Date.now();
      const { stdout } = await run(process.execPath, [file], {
        env: { NETRA_OTLP_ENDPOINT: api.url, NETRA_API_KEY: "fake-key", NETRA_EVALUATION_TIMEOUT: timeoutSeconds },
      });
      expect(stdout).toContain('{"items":[]}');
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 25_000);
});

describe("API call retries", () => {
  it.each([429, 502, 503, 504])("retries a GET after a %i", async (status) => {
    const api = await serve((_request, res) =>
      api.seen.length === 1 ? sendJson(res, null, status) : sendJson(res, [datasetItem]),
    );
    expect((await getDataset(api.url))?.items).toHaveLength(1);
    expect(api.seen).toHaveLength(2);
  });

  it("retries a GET after a dropped connection", async () => {
    const api = await serve((_request, res) =>
      api.seen.length === 1 ? res.destroy() : sendJson(res, [datasetItem]),
    );
    expect((await getDataset(api.url))?.items).toHaveLength(1);
  });

  it("tries a GET at most 3 times", async () => {
    const api = await serve((_request, res) => sendJson(res, null, 503));
    expect(await getDataset(api.url)).toEqual({ items: [] });
    expect(api.seen).toHaveLength(3);
  });

  it("does not retry a GET after a 500 or an answer that is not JSON", async () => {
    const failing = await serve((_request, res) => sendJson(res, null, 500));
    await getDataset(failing.url);
    expect(failing.seen).toHaveLength(1);
    const html = await serve((_request, res) => res.end("<html>"));
    expect(await getDataset(html.url)).toEqual({ items: [] });
    expect(html.seen).toHaveLength(1);
  });

  it("sends a POST once", async () => {
    const api = await serve((_request, res) => sendJson(res, null, 503));
    expect(await getPrompt(api.url)).toBeNull();
    expect(api.seen).toHaveLength(1);
  });
});

it("reads JSON that starts with a byte order mark", async () => {
  const api = await serve((_request, res) => res.end("\uFEFF" + JSON.stringify({ data: { template: "ok" } })));
  expect(await getPrompt(api.url)).toEqual({ template: "ok" });
});

describe("API calls with an endpoint that is not a URL", () => {
  it("return their failure value and log the setting, not the value", async () => {
    const config = configFor("not a url");
    expect(await new Prompts(config).getPrompt({ name: "p" })).toBeNull();
    expect(await new Evaluation(config).getDataset("d1")).toEqual({ items: [] });
    expect(loggedText()).toContain("NETRA_OTLP_ENDPOINT");
    expect(loggedText()).not.toContain("not a url");
  });
});

describe("API calls with credentials in the endpoint", () => {
  it("fail without printing them when a redirect adds them", async () => {
    const api = await serve((_request, res) => redirect(res, 307, api.url.replace("//", "//user:hunter2@")));
    expect(await getPrompt(api.url)).toBeNull();
    expect(api.seen).toHaveLength(1);
    expect(loggedText()).toContain("credentials");
    expect(loggedText()).not.toContain("hunter2");
  });

  it("fail without printing them", async () => {
    const config = configFor("http://user:hunter2@127.0.0.1:9");
    expect(await new Prompts(config).getPrompt({ name: "p" })).toBeNull();
    expect(await new Evaluation(config).getDataset("d1")).toEqual({ items: [] });
    expect(loggedText()).toContain("NETRA_OTLP_ENDPOINT");
    expect(loggedText()).not.toContain("hunter2");
  });
});
