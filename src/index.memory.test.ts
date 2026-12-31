/** Spans that never end must not stay in memory. A separate process, which can start the garbage collector. */
import { afterAll, expect, it } from "vitest";

import { bundleFixture, makeOutDir, runScript } from "./__fixtures__/built-sdk";

const outDir = makeOutDir();
afterAll(() => outDir.remove());

// C-AC25
it("2,000 dropped spans that never end are freed, also inside a running decorated function, and a root in use keeps its input and output", () => {
  const file = bundleFixture("unended-spans", outDir.path);
  const { stdout } = runScript("--expose-gc", [file], { NETRA_API_KEY: "fake-key" });
  const result = JSON.parse(stdout.split("RESULT ")[1]);
  // The engine may keep the last one or two on its stack.
  expect(result.outside).toBeLessThan(10);
  expect(result.inside).toBeLessThan(10);
  expect(result.root).toEqual([1, 1, 1]);
}, 60_000);
