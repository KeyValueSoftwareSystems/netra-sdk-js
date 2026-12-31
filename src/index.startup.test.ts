/** How the SDK loads, starts and stops. Separate processes, because loading happens once per process. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildSdk, bundleFixture, makeOutDir, runScript } from "./__fixtures__/built-sdk";

const outDir = makeOutDir();
afterAll(() => outDir.remove());

const run = (file: string, args: string[] = [], env: Record<string, string> = {}) => {
  const { stdout, stderr } = runScript(file, args, { NETRA_API_KEY: "fake-key", ...env });
  return { result: JSON.parse(stdout.split("RESULT ")[1]), stderr };
};

// C-AC8
describe("an app bundled into one ES module file, in a folder without node_modules", () => {
  let folder: string;
  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), "netra-bundle-"));
  });
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  function bundleWithDependencies(name: string, ...options: string[]): string {
    const outfile = join(folder, `${name}.mjs`);
    execFileSync(join(process.cwd(), "node_modules", ".bin", "esbuild"), [
      join(process.cwd(), "src", "__fixtures__", "bundled-app.ts"),
      "--bundle",
      "--format=esm",
      "--platform=node",
      "--log-level=error",
      // OpenTelemetry's CommonJS packages require Node's own modules.
      "--banner:js=import { createRequire as createBundleRequire } from 'node:module'; const require = createBundleRequire(import.meta.url);",
      ...options,
      `--outfile=${outfile}`,
    ]);
    return outfile;
  }

  it("starts and exports a span", () => {
    const { result, stderr } = run(bundleWithDependencies("complete"));
    expect(result).toEqual({ spans: 1 });
    expect(stderr).not.toContain("Tracing is off");
  }, 120_000);

  it("keeps running with one error when Traceloop is missing", () => {
    const { result, stderr } = run(bundleWithDependencies("without-traceloop", "--external:@traceloop/node-server-sdk"));
    expect(result).toEqual({ spans: 0 });
    expect(stderr.match(/^\[Netra\].*$/gm)).toEqual([expect.stringContaining("Tracing is off, because @traceloop/node-server-sdk can't be loaded")]);
  }, 120_000);
});

// C-AC9
it("importing the SDK registers no propagator and does not load Traceloop, and a span started right after an un-awaited init() is exported", () => {
  const { result } = run(bundleFixture("sdk-import", outDir.path), [buildSdk(outDir.path)]);
  expect(result).toEqual({ afterImport: { propagatorFields: [], traceloop: 0 }, spans: 1 });
}, 120_000);

it("a finished process that never calls shutdown() is not kept alive by retries to an endpoint that refuses connections", () => {
  const start = Date.now();
  runScript(bundleFixture("unreachable-endpoint", outDir.path), [], { NETRA_API_KEY: "fake-key", NETRA_OTLP_ENDPOINT: "http://127.0.0.1:9/telemetry" });
  expect(Date.now() - start).toBeLessThan(10_000);
}, 60_000);

// C-AC10
it.each([["each span at once", ""], ["batches", "1"]])(
  "the process ends within 7 s of shutdown() when the endpoint hangs, exporting %s",
  async (_label, BATCH) => {
    const server = createServer(() => {});
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { result } = run(bundleFixture("hung-endpoint", outDir.path), [], {
        BATCH,
        NETRA_OTLP_ENDPOINT: `http://127.0.0.1:${(server.address() as AddressInfo).port}/telemetry`,
      });
      expect(result).toBeGreaterThan(4_500);
      expect(result).toBeLessThan(7_000);
    } finally {
      server.close();
    }
  },
  120_000,
);
