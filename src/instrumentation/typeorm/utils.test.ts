/** JS-SEC-016: TypeORM query parameter values are opt-in. */
import { afterEach, describe, expect, it, vi } from "vitest";

import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";

import { FilteringSpanExporter } from "../../exporters";
import { SpanIOProcessor } from "../../processors";
import { setTraceContentEnabled } from "../utils";
import { setQueryAttributes } from "./utils";
import { queryWrapper } from "./wrappers";

function record(sql: string, parameters?: any[]) {
  const attrs: Record<string, unknown> = {};
  const span: any = { setAttribute: (k: string, v: unknown) => { attrs[k] = v; } };
  setQueryAttributes(span, sql, parameters);
  return attrs;
}

describe("TypeORM query attributes", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    setTraceContentEnabled(undefined);
  });

  const SQL = "UPDATE users SET reset_token = $1 WHERE email = $2";
  const PARAMS = ["tok_SECRET", "alice@example.com"];

  it("records the statement and parameter count, not the values, by default", () => {
    setTraceContentEnabled(true);
    const attrs = record(SQL, PARAMS);
    expect(attrs["db.statement"]).toBe(SQL);
    expect(attrs["db.statement.parameters.count"]).toBe(2);
    expect(attrs["db.statement.parameters"]).toBeUndefined();
    expect(JSON.stringify(attrs)).not.toMatch(/SECRET|alice/);
  });

  it("records values only with NETRA_TRACE_DB_PARAMETERS=true and content tracing on", () => {
    vi.stubEnv("NETRA_TRACE_DB_PARAMETERS", "true");
    setTraceContentEnabled(true);
    expect(record(SQL, PARAMS)["db.statement.parameters"]).toBe(JSON.stringify(PARAMS));

    setTraceContentEnabled(false);
    expect(record(SQL, PARAMS)["db.statement.parameters"]).toBeUndefined();
  });

  // C-AC19
  it.each([
    ["by default", undefined, true, { statement: SQL, parameters: undefined }],
    ["with NETRA_TRACE_DB_PARAMETERS=true", "true", true, { statement: SQL, parameters: JSON.stringify(PARAMS) }],
    ["with content off as well", "true", false, { statement: undefined, parameters: undefined }],
  ])("a TypeORM query exports its parameter count and, %s, the rest", async (_label, setting, traceContent, expected) => {
    vi.stubEnv("NETRA_TRACE_DB_PARAMETERS", setting);
    setTraceContentEnabled(traceContent);
    const memory = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SpanIOProcessor(traceContent), new SimpleSpanProcessor(new FilteringSpanExporter(memory, []))],
    });
    await queryWrapper(provider.getTracer("typeorm"))(async () => [{ id: 1 }], {}, [SQL, PARAMS]);

    const { attributes } = memory.getFinishedSpans()[0];
    expect(attributes["db.statement.parameters.count"]).toBe(2);
    expect({ statement: attributes["db.statement"], parameters: attributes["db.statement.parameters"] }).toEqual(expected);
    if (!expected.parameters) expect(JSON.stringify(attributes)).not.toMatch(/SECRET|alice/);
    if (!traceContent) expect(JSON.stringify(attributes)).not.toContain("reset_token");
    await provider.shutdown();
  });
});
