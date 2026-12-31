/** Helpers for tests that need their own process, or the built SDK in both module formats. */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const bin = (name: string) => join(process.cwd(), "node_modules", ".bin", name);

/** A temporary folder inside node_modules, so that the SDK's dependencies resolve from there. */
export function makeOutDir(): { path: string; remove(): void } {
  const cache = join(process.cwd(), "node_modules", ".cache");
  mkdirSync(cache, { recursive: true });
  const path = mkdtempSync(join(cache, "netra-test-"));
  return { path, remove: () => rmSync(path, { recursive: true, force: true }) };
}

/** Bundles a fixture of this folder and returns the script's path. */
export function bundleFixture(name: string, outDir: string): string {
  const outfile = join(outDir, `${name}.mjs`);
  execFileSync(bin("esbuild"), [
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

/** Builds the SDK as it is published and returns the folder with `index.js` and `index.cjs`. */
export function buildSdk(outDir: string): string {
  const built = join(outDir, "sdk");
  execFileSync(bin("tsup"), ["--no-dts", "--no-clean", "--out-dir", built, "--silent"]);
  writeFileSync(join(built, "package.json"), '{"type":"module"}');
  return built;
}

/** Runs a script with only `env` set, and throws when it fails. */
export function runScript(file: string, args: string[], env: Record<string, string>) {
  const { stdout, stderr, status } = spawnSync(process.execPath, [file, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    env: { PATH: process.env.PATH, ...env },
  });
  if (status !== 0) throw new Error(`${file} ended with ${status}: ${stderr}`);
  return { stdout, stderr };
}
