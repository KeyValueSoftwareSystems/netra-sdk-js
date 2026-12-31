/** Which servers the SDK contacts by itself, checked in a separate process. */
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const run = promisify(execFile);
const root = process.cwd();
let outDir: string;
let fixture: string;

beforeAll(async () => {
  // Inside node_modules, so that the bundle finds the packages it leaves external.
  outDir = mkdtempSync(join(root, "node_modules", ".netra-init-requests-"));
  fixture = join(outDir, "init-requests.mjs");
  await run(join(root, "node_modules", ".bin", "esbuild"), [
    join(root, "src", "__fixtures__", "init-requests.ts"),
    "--bundle", "--format=esm", "--platform=node", "--packages=external", "--log-level=error", `--outfile=${fixture}`,
  ]);
});

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

interface Result {
  netraHost: string;
  requests: Array<{ url: string; authorization?: string | null }>;
  rejections: string[];
  received: string[];
  appRequests: string[];
}

async function start(env: Record<string, string>): Promise<{ result: Result; output: string }> {
  const { stdout, stderr } = await run(process.execPath, [fixture], {
    env: { PATH: process.env.PATH, NETRA_API_KEY: "netra-key", ...env },
    maxBuffer: 16 * 1024 * 1024,
  });
  const line = stdout.split("\n").find((text) => text.startsWith("RESULT "));
  if (!line) throw new Error(`no result: ${stdout}${stderr}`);
  return { result: JSON.parse(line.slice("RESULT ".length)), output: stdout.replace(line, "") + stderr };
}

const cases = (list: Array<{ name: string; env: Record<string, string> }>) => list;

describe("requests the SDK makes by itself", () => {
  it.each(cases([
    { name: "the API key only", env: {} },
    { name: "every instrumentation", env: { ALL_INSTRUMENTS: "1" } },
    { name: "TRACELOOP_SYNC_ENABLED", env: { TRACELOOP_SYNC_ENABLED: "true" } },
    {
      name: "Traceloop's own settings",
      env: { TRACELOOP_SYNC_ENABLED: "true", TRACELOOP_BASE_URL: "https://api.traceloop.com", TRACELOOP_API_KEY: "traceloop-key", TRACELOOP_HEADERS: "authorization=traceloop-key" },
    },
  ]))("are none without an endpoint, with $name", async ({ env }) => {
    const { result } = await start(env);
    expect(result.appRequests).toEqual(["http://openai.test/v1/images/generations"]);
    expect(result.requests).toEqual([]);
    expect(result.rejections).toEqual([]);
  }, 60_000);

  it.each(cases([
    { name: "no other setting", env: {} },
    {
      name: "every instrumentation and Traceloop's own settings",
      env: { ALL_INSTRUMENTS: "1", TRACELOOP_SYNC_ENABLED: "true", TRACELOOP_BASE_URL: "https://api.traceloop.com", TRACELOOP_API_KEY: "traceloop-key" },
    },
  ]))("go only to the endpoint, with $name", async ({ env }) => {
    const { result } = await start({ ENDPOINT_PREFIX: "http://", ...env });
    expect(result.received).toContain("POST /telemetry/v1/traces");
    expect(new Set(result.requests.map(({ url }) => new URL(url).host))).toEqual(new Set([result.netraHost]));
    expect(result.rejections).toEqual([]);
  }, 60_000);
});

describe("debug mode", () => {
  it.each([
    "http://user:hunter2@",
    "http://user:hunter2@not a url:",
    "user:hunter2@",
  ])("does not print the credentials of the endpoint %s…", async (prefix) => {
    const { output } = await start({ NETRA_DEBUG: "true", ENDPOINT_PREFIX: prefix });
    expect(output).toContain("OTLP Endpoint:");
    expect(output).not.toContain("hunter2");
  }, 60_000);
});
