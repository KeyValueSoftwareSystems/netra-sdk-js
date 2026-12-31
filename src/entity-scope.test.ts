/**
 * JS-SEC-018 / JS-MEM-005 regression tests.
 *
 * - SEC-018: concurrent decorated calls must keep their own workflow, agent
 *   and task names; entity scopes are per call, not a shared global stack.
 * - MEM-005: spans that never end must not stay reachable from module-level
 *   state (root-span map).
 */
import { context, ROOT_CONTEXT, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { agent, task, workflow } from "./decorators";
import { RootSpanProcessor } from "./processors/root-span-processor";
import { SessionSpanProcessor } from "./processors/session-span-processor";
import { SessionManager } from "./session-manager";

const named = <T extends (...args: any[]) => any>(name: string, fn: T): T =>
  Object.defineProperty(fn, "name", { value: name });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("entity scopes", () => {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new SessionSpanProcessor(), new RootSpanProcessor(), new SimpleSpanProcessor(exporter)],
  });
  const spans = (re: RegExp) => exporter.getFinishedSpans().filter((s) => re.test(s.name));

  beforeAll(() => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    trace.setGlobalTracerProvider(provider);
  });

  afterAll(async () => {
    trace.disable();
    context.disable();
    await provider.shutdown();
  });

  beforeEach(() => exporter.reset());

  // C-AC15
  it("SEC-018: concurrent requests keep their own workflow, agent and task names", async () => {
    const handle = (i: number) => {
      const step = task(named(`lookup-${i}`, async () => { await sleep((i * 13) % 25); return i; }));
      const ag = agent(named(`agent-${i}`, async () => { await sleep((i * 7) % 20); return step(); }));
      return workflow(named(`checkout-${i}`, async () => { await sleep((i * 5) % 15); return ag(); }))();
    };
    await Promise.all(Array.from({ length: 50 }, (_, i) => handle(i)));

    const lookups = spans(/^lookup-/);
    expect(lookups).toHaveLength(50);
    for (const s of lookups) {
      const i = s.name.split("-")[1];
      expect(s.attributes["netra.workflow.name"]).toBe(`checkout-${i}`);
      expect(s.attributes["netra.agent.name"]).toBe(`agent-${i}`);
      expect(s.attributes["netra.task.name"]).toBe(`lookup-${i}`);
    }
  });

  it("SEC-018: a decorated span carries its own entity name, and the caller's scope is untouched", async () => {
    await workflow(named("outer", async () => {
      await task(named("inner", async () => "ok"))();
      // After the nested task returns, its name is gone from this scope.
      expect(SessionManager.getCurrentEntityAttributes()["netra.task.name"]).toBeUndefined();
      expect(SessionManager.getCurrentEntityAttributes()["netra.workflow.name"]).toBe("outer");
    }))();
    expect(SessionManager.getCurrentEntityAttributes()).toEqual({});
    expect(spans(/^outer$/)[0].attributes["netra.workflow.name"]).toBe("outer");
    expect(spans(/^inner$/)[0].attributes["netra.workflow.name"]).toBe("outer");
  });

  it("spans created while a decorated generator is read keep its names, also in a nested one and for an async function", async () => {
    const tracer = provider.getTracer("llm");
    const inner = agent(named("inner-agent", async function* () {
      await sleep(1);
      tracer.startSpan("llm-inner").end();
      yield "inner";
    }));
    async function* body() {
      tracer.startSpan("llm-outer").end();
      yield* inner();
      tracer.startSpan("llm-after").end();
    }
    for (const outer of [workflow(named("chat", body)), workflow(named("chat", async () => body()))]) {
      exporter.reset();
      const items: string[] = [];
      for await (const item of await outer()) items.push(item);
      expect(items).toEqual(["inner"]);
      const names = (name: string) => {
        const { attributes } = spans(new RegExp(`^${name}$`))[0];
        return [attributes["netra.workflow.name"], attributes["netra.agent.name"]];
      };
      expect(names("llm-outer")).toEqual(["chat", undefined]);
      expect(names("llm-inner")).toEqual(["chat", "inner-agent"]);
      expect(names("inner-agent")).toEqual(["chat", "inner-agent"]);
      expect(names("llm-after")).toEqual(["chat", undefined]);
      expect(SessionManager.getCurrentEntityAttributes()).toEqual({});
    }
  });

  it("SEC-018: a failing call does not leave its name behind for the next one", async () => {
    const boom = workflow(named("failing", async () => { throw new Error("x"); }));
    await expect(boom()).rejects.toThrow("x");
    await task(named("after-failure", async () => "ok"))();
    expect(spans(/^after-failure$/)[0].attributes["netra.workflow.name"]).toBeUndefined();
  });

  it("MEM-005: roots that never end are capped", () => {
    const rootSpans = (RootSpanProcessor as any)._rootSpans as Map<string, unknown>;
    const tracer = provider.getTracer("t");
    for (let i = 0; i < RootSpanProcessor.MAX_TRACKED_ROOTS + 50; i++) tracer.startSpan(`never-ended-${i}`);
    expect(rootSpans.size).toBeLessThanOrEqual(RootSpanProcessor.MAX_TRACKED_ROOTS);
    new RootSpanProcessor().shutdown();
  });

  it("MEM-005: never-ended roots that share one trace are capped too", () => {
    const rootSpans = (RootSpanProcessor as any)._rootSpans as Map<string, Set<unknown>>;
    const tracer = provider.getTracer("t");
    const traceId = "0af7651916cd43dd8448eb211c80319c";
    const remoteParent = trace.setSpanContext(ROOT_CONTEXT, {
      traceId, spanId: "b7ad6b7169203331", traceFlags: 1, isRemote: true,
    });
    for (let i = 0; i < RootSpanProcessor.MAX_TRACKED_ROOTS + 50; i++) tracer.startSpan("never-ended", {}, remoteParent);
    expect(rootSpans.get(traceId)?.size).toBe(RootSpanProcessor.MAX_TRACKED_ROOTS);
    new RootSpanProcessor().shutdown();
  });
});
