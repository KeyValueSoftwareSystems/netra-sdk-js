/** Apps that set up OpenTelemetry before Netra. Separate processes, because both are registered once per process. */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let outDir: string;

/** Bundles a fixture inside node_modules, so that the SDK's dependencies resolve from there. */
function bundle(name: string): string {
  const outfile = join(outDir, `${name}.mjs`);
  execFileSync(join(process.cwd(), "node_modules", ".bin", "esbuild"), [
    join(process.cwd(), "src", "__fixtures__", `${name}.ts`),
    "--bundle",
    "--format=esm",
    "--platform=node",
    "--target=node18",
    "--packages=external",
    `--outfile=${outfile}`,
    "--log-level=error",
  ]);
  return outfile;
}

function run(file: string, ...args: string[]) {
  const { stdout, stderr, status } = spawnSync(process.execPath, [file, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    env: { PATH: process.env.PATH, NETRA_API_KEY: "fake-key", NETRA_OTLP_ENDPOINT: "http://127.0.0.1:9" },
  });
  expect(status, stderr).toBe(0);
  return { stdout, stderr };
}

beforeAll(() => {
  const cache = join(process.cwd(), "node_modules", ".cache");
  mkdirSync(cache, { recursive: true });
  outDir = mkdtempSync(join(cache, "netra-existing-otel-"));
});

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("a propagator registered before Netra is loaded", () => {
  // AC-14
  it("keeps its header, and Netra's identity rules apply on top", () => {
    const { stdout } = run(bundle("existing-propagator"));
    const result = JSON.parse(stdout.split("RESULT ")[1]);

    // AC-10: nothing the caller sent. AC-1: the user set in an awaited helper stays.
    expect(result.recorded).toEqual([
      { name: "start" },
      { name: "after-helper", "netra.user_id": "alice" },
      { appTrace: "from-caller" },
    ]);
    // AC-12: identity goes to the listed host only.
    const common = { "x-app-trace": "from-caller", traceparent: "string" };
    expect(result.received).toEqual([
      { ...common, baggage: "region=eu,user_id=alice" },
      { ...common, baggage: "region=eu" },
    ]);
  }, 90_000);
});

describe("an exporter added before Netra.init()", () => {
  const WARNING = "may still receive content";
  const warnings = (args: string[]) => run(bundle("existing-exporter"), ...args).stderr.split(WARNING).length - 1;

  // AC-20
  it("gives one warning with traceContent: false", () => {
    expect(warnings(["false"])).toBe(1);
  }, 90_000);

  // AC-20
  it.each([
    ["with traceContent: true", ["true"]],
    ["when the app added no exporter", ["false", "no-exporter"]],
  ])("gives no warning %s", (_label, args) => {
    expect(warnings(args)).toBe(0);
  }, 90_000);
});
