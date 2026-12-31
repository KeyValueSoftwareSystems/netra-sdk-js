/** An app that registers its own OpenTelemetry provider before Netra. Separate processes, because it is registered once per process. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { bundleFixture, makeOutDir, runScript } from "./__fixtures__/built-sdk";

const outDir = makeOutDir();
let fixture: string;
beforeAll(() => {
  fixture = bundleFixture("app-provider", outDir.path);
}, 60_000);
afterAll(() => outDir.remove());

function run(env: Record<string, string>) {
  const { stdout, stderr } = runScript(fixture, [], { NETRA_API_KEY: "fake-key", ...env });
  return { ...JSON.parse(stdout.split("RESULT ")[1]), warnings: stderr.split("can't take span processors").length - 1 };
}

describe.each([["each span at once", ""], ["in batches", "1"]])("exporting %s", (_label, BATCH) => {
  // C-AC5, C-AC7
  it("sends spans on an app-owned provider once to Netra and once to the app's exporter, scrubbed in both", () => {
    expect(run({ PROVIDER: "app", BATCH })).toEqual({
      netra: { app: 1, llm: 1, password: 0 },
      app: { app: 1, llm: 1, password: false },
      serviceName: { app: true, netra: false },
      afterShutdown: true,
      warnings: 0,
    });
  }, 60_000);

  it("does the same for a provider of OpenTelemetry 1", () => {
    expect(run({ PROVIDER: "otel1", BATCH })).toMatchObject({
      netra: { app: 1, llm: 1, password: 0 },
      app: { app: 1, llm: 1, password: false },
      warnings: 0,
    });
  }, 60_000);

  // C-AC7
  it("sends each span once after init and shutdown were called four times", () => {
    expect(run({ PROVIDER: "netra", BATCH }).netra).toEqual({ app: 1, llm: 1, password: 0 });
  }, 60_000);
});

// C-AC6
it("warns on each init, and the app keeps running, when the provider can't take span processors", () => {
  const result = run({ PROVIDER: "closed" });
  expect(result.netra).toEqual({ app: 0, llm: 0, password: 0 });
  expect(result.app).toMatchObject({ app: 1, llm: 1 });
  expect(result.warnings).toBe(4);
}, 60_000);
