/**
 * LangGraph tool spans through `Netra.init()`, where Traceloop's LangChain
 * handler is active too (JS-SEC-004). In separate processes with the built SDK,
 * because LangChain's ES module and CommonJS copies are patched separately.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildSdk, bundleFixture, makeOutDir, runScript } from "./__fixtures__/built-sdk";

const outDir = makeOutDir();
let built: string;
let script: string;

beforeAll(() => {
  built = buildSdk(outDir.path);
  script = bundleFixture("langgraph-run", outDir.path);
}, 60_000);
afterAll(() => outDir.remove());

interface RecordedSpan {
  name: string;
  attributes: Record<string, unknown>;
  status: { code: number };
}

function recordedSpans(args: string[], traceContent: string): RecordedSpan[] {
  const { stdout } = runScript(script, [built, ...args], { NETRA_TRACE_CONTENT: traceContent });
  return JSON.parse(stdout.split("RESULT ")[1]);
}

describe("LangGraph through Netra.init()", () => {
  // AC-17
  it.each([
    ["ES modules, content on", ["esm"], "true"],
    ["ES modules, content off", ["esm"], "false"],
    ["CommonJS, content on", ["cjs"], "true"],
    ["CommonJS, content off", ["cjs"], "false"],
    ["only the LangGraph instrument", ["esm", "langgraph"], "true"],
  ])("records one span per tool call, named after the tool: %s", (_label, args, traceContent) => {
    const spans = recordedSpans(args, traceContent);
    const tools = spans.filter((s) => /tool/i.test(s.name) && !s.name.startsWith("workflow"));
    expect(tools.map((s) => [s.name, s.status.code]).sort()).toEqual([
      ["broken.tool", 2],
      // Called outside a graph, so it keeps the name of the LangChain integration.
      ["execute_tool DynamicStructuredTool", 1],
      ["lookup.tool", 1],
    ]);
    expect(spans.map((s) => s.name).join()).not.toContain("xylophone");
    if (traceContent === "false") expect(JSON.stringify(spans)).not.toContain("xylophone");

    // The model call is recorded once, with its tokens.
    const tokens = spans.flatMap((s) => Object.entries(s.attributes).filter(([key]) => /total_tokens$/.test(key)));
    expect(tokens).toEqual([[expect.any(String), 8]]);
  }, 60_000);
});
