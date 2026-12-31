/** Apps that set up OpenTelemetry, or load another copy of the SDK, before Netra. Separate processes, because both are registered once per process. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildSdk, bundleFixture, makeOutDir, runScript } from "./__fixtures__/built-sdk";

const outDir = makeOutDir();
afterAll(() => outDir.remove());

const bundle = (name: string) => bundleFixture(name, outDir.path);
const run = (file: string, args: string[] = [], env: Record<string, string> = {}) =>
  runScript(file, args, { NETRA_API_KEY: "fake-key", NETRA_OTLP_ENDPOINT: "http://127.0.0.1:9", ...env });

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
    built = buildSdk(outDir.path);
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
