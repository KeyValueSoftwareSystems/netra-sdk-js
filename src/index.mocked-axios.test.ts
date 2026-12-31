/**
 * An app's tests often replace axios with `jest.mock("axios", () => ({ get: jest.fn() }))`,
 * and the SDK then gets the same object. Importing the SDK must still work. Checked on
 * the CommonJS build, in a separate process.
 */
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";

const run = promisify(execFile);
const root = process.cwd();
let outDir: string;

beforeAll(async () => {
  // Inside node_modules, so that the build finds the SDK's dependencies.
  outDir = mkdtempSync(join(root, "node_modules", ".netra-mocked-axios-"));
  await run(join(root, "node_modules", ".bin", "tsup"), ["--format", "cjs", "--no-dts", "--out-dir", outDir]);
}, 60_000);

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it.each([
  "{ get() {} }",
  "{ __esModule: true, default: { get() {} } }",
])("the SDK can be imported when axios is mocked as %s", async (mock) => {
  const script = `
    const Module = require("node:module");
    const load = Module._load;
    Module._load = (name, ...rest) => (name === "axios" ? ${mock} : load(name, ...rest));
    const { Netra, Simulation } = require(${JSON.stringify(join(outDir, "index.cjs"))});
    new Simulation({ otlpEndpoint: "http://127.0.0.1:9", headers: {} });
    console.log("imported", typeof Netra.init);`;
  const { stdout } = await run(process.execPath, ["-e", script], { env: { PATH: process.env.PATH } });
  expect(stdout).toContain("imported function");
}, 60_000);
