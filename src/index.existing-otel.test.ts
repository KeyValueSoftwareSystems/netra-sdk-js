/** Apps that set up OpenTelemetry, or load another copy of the SDK, before Netra. Separate processes, because both are registered once per process. */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

function run(file: string, args: string[] = [], env: Record<string, string> = {}) {
  const { stdout, stderr, status } = spawnSync(process.execPath, [file, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    env: { PATH: process.env.PATH, NETRA_API_KEY: "fake-key", NETRA_OTLP_ENDPOINT: "http://127.0.0.1:9", ...env },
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
  const warnings = (args: string[]) => run(bundle("existing-exporter"), args).stderr.split(WARNING).length - 1;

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

describe("a CommonJS copy of the SDK loaded before the app initializes the ES module copy", () => {
  const NOTICE = "A calling service sent a user";
  let built: string;

  beforeAll(() => {
    built = join(outDir, "sdk");
    execFileSync(join(process.cwd(), "node_modules", ".bin", "tsup"), ["--no-dts", "--no-clean", "--out-dir", built, "--silent"]);
    writeFileSync(join(built, "package.json"), '{"type":"module"}');
  }, 60_000);

  function runBothCopies(env: Record<string, string>) {
    const { stdout, stderr } = run(bundle("two-copies"), [built], env);
    return { ...JSON.parse(stdout.split("RESULT ")[1]), notices: stderr.split(NOTICE).length - 1 };
  }

  it("uses the sharing settings of the copy that was initialized", () => {
    const result = runBothCopies({ NETRA_PROPAGATE_BAGGAGE_HOSTS: "localhost", NETRA_TRUST_INBOUND_BAGGAGE: "true" });
    expect(result).toEqual({
      recorded: ["bob", "bob"],
      sent: ["user_id=bob,tenant_id=acme", "user_id=bob,tenant_id=acme"],
      notices: 0,
    });
  }, 90_000);

  it("shares nothing by default and says so once", () => {
    expect(runBothCopies({})).toEqual({ recorded: [null, null], sent: [null, null], notices: 1 });
  }, 90_000);
});
