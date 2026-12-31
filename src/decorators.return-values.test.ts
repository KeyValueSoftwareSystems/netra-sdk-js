/** What a decorated function returns, and what its span records (C-11 of the audit spec). */
import { SpanStatusCode, trace } from "@opentelemetry/api";
import OpenAI from "openai";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { captureUnhandledRejections, settle, setupTracing } from "./__fixtures__/llm-test-utils";
import { workflow } from "./decorators";

let tracing: ReturnType<typeof setupTracing>;

beforeAll(() => {
  vi.stubEnv("TRACELOOP_TRACE_CONTENT", "true");
  tracing = setupTracing();
  trace.setGlobalTracerProvider(tracing.provider);
});
afterAll(async () => {
  await tracing.teardown();
  trace.disable();
  vi.unstubAllEnvs();
});
beforeEach(() => tracing.exporter.reset());

const call = <T>(returned: T): T => workflow(() => returned)();
const spans = () =>
  tracing.exporter.getFinishedSpans().map((span) => ({
    status: span.status.code,
    output: span.attributes.output,
    exceptions: span.events.filter((event) => event.name === "exception").length,
  }));

/** A promise in the style of Bluebird: work already runs, `then` gives its own class, and it reports unhandled rejections itself. */
class LibraryPromise {
  static unhandled: unknown[] = [];
  thenCalls = 0;
  constructor(private readonly inner: Promise<unknown>) {
    inner.catch((error) => setTimeout(() => this.thenCalls === 0 && LibraryPromise.unhandled.push(error), 5));
  }
  isPending = () => false;
  isRejected = () => false;
  then(onFulfilled?: (value: unknown) => unknown, onRejected?: (error: unknown) => unknown): LibraryPromise {
    this.thenCalls++;
    return new LibraryPromise(this.inner.then(onFulfilled, onRejected));
  }
}

/** A query builder: `then` runs the query. */
class Query {
  runs = 0;
  then(resolve: (rows: unknown[]) => void): void {
    this.runs++;
    resolve([]);
  }
}
class IterableQuery extends Query {
  async *[Symbol.asyncIterator]() {
    this.runs++;
    yield 1;
  }
}

// C-AC11
describe("a decorated function that returns", () => {
  it("a promise: the span ends when it settles, with the output", async () => {
    let resolve!: (value: string) => void;
    const result = call(new Promise<string>((r) => (resolve = r)));
    expect(spans()).toEqual([]);
    resolve("done");
    expect(await result).toBe("done");
    expect(spans()).toEqual([{ status: SpanStatusCode.UNSET, output: "done", exceptions: 0 }]);
  });

  it("a promise that rejects: ERROR with an exception event", async () => {
    await expect(call(Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(spans()).toEqual([{ status: SpanStatusCode.ERROR, output: undefined, exceptions: 1 }]);
  });

  describe("OpenAI's own promises", () => {
    const client = new OpenAI({
      apiKey: "k",
      baseURL: "http://openai.test/v1",
      fetch: async () => new Response(JSON.stringify({ object: "list", data: [{ id: "a" }, { id: "b" }] }), { headers: { "content-type": "application/json" } }),
    });

    it("the page promise can be awaited, and the page keeps its methods", async () => {
      const page = await call(client.models.list());
      expect(page.data.map((m) => m.id)).toEqual(["a", "b"]);
      expect(page.hasNextPage()).toBe(false);
      expect(spans()).toMatchObject([{ status: SpanStatusCode.UNSET, exceptions: 0 }]);
      expect(String(spans()[0].output)).toContain('"id":"a"');
    });

    it("the page promise can be iterated", async () => {
      const ids: string[] = [];
      for await (const model of call(client.models.list())) ids.push(model.id);
      expect(ids).toEqual(["a", "b"]);
      expect(spans()).toHaveLength(1);
      expect(String(spans()[0].output)).toContain('"id":"a"');
    });

    it("withResponse() stays available", async () => {
      const { data, response } = await call(client.models.retrieve("a")).withResponse();
      expect(response.status).toBe(200);
      expect(data).toMatchObject({ object: "list" });
      expect(spans()).toHaveLength(1);
    });
  });

  describe("a running promise of another library", () => {
    beforeEach(() => void (LibraryPromise.unhandled = []));

    it("the span ends when it settles, and the app gets the same kind of promise", async () => {
      const original = new LibraryPromise(settle(20).then(() => "done"));
      const result = call(original);
      expect(result).toBeInstanceOf(LibraryPromise);
      expect(spans()).toEqual([]);
      expect(await result).toBe("done");
      expect(original.thenCalls).toBe(1);
      expect(spans()).toEqual([{ status: SpanStatusCode.UNSET, output: "done", exceptions: 0 }]);
    });

    it("that rejects: ERROR with an exception event, and a handled one is not reported", async () => {
      const seen: unknown[] = [];
      call(new LibraryPromise(Promise.reject(new Error("no")))).then(undefined, (error) => void seen.push(error));
      await settle();
      expect(seen).toEqual([new Error("no")]);
      expect(spans()).toEqual([{ status: SpanStatusCode.ERROR, output: undefined, exceptions: 1 }]);
      expect(LibraryPromise.unhandled).toEqual([]);
    });

    it("that rejects and is not handled: still reported as unhandled", async () => {
      call(new LibraryPromise(Promise.reject(new Error("no"))));
      await settle();
      expect(spans()).toMatchObject([{ status: SpanStatusCode.ERROR }]);
      expect(LibraryPromise.unhandled).toEqual([new Error("no")]);
    });
  });

  it.each([
    ["a query builder", new Query()],
    ["a query builder that can be iterated", new IterableQuery()],
  ])("%s: the same object, never run, and a span without output or status", async (_label, query) => {
    expect(call(query)).toBe(query);
    await settle();
    expect(query.runs).toBe(0);
    expect(spans()).toEqual([{ status: SpanStatusCode.UNSET, output: undefined, exceptions: 0 }]);
  });
});

/** Each case runs without and with Netra. The app must see the same number of unhandled rejections. */
describe("unhandled rejections are the same as without Netra when the app", () => {
  const failure = () => new Error("no");
  const client = new OpenAI({
    apiKey: "k", baseURL: "http://openai.test/v1", maxRetries: 0,
    fetch: async () => new Response(JSON.stringify({ error: { message: "no" } }), { status: 400, headers: { "content-type": "application/json" } }),
  });
  class Cancellable<T> extends Promise<T> {
    cancel() {}
  }
  const sources: Record<string, () => any> = {
    "a plain promise": () => Promise.reject(failure()),
    "an OpenAI promise": () => client.models.retrieve("a"),
    "an OpenAI page promise": () => client.models.list(),
    "a promise subclass": () => new Cancellable((_resolve, reject) => setTimeout(() => reject(failure()), 5)),
  };
  const uses: Record<string, (promise: any) => unknown> = {
    "ignores the result": () => {},
    "awaits it": (p) => (async () => { try { await p; } catch { /* expected */ } })(),
    "catches it": (p) => void p.catch(() => {}),
    "chains without a catch": (p) => void p.then(() => {}),
    "uses finally only": (p) => void p.finally(() => {}),
    "calls a method that returns nothing": (p) => void p.cancel?.(),
    "uses withResponse() and catches": (p) => void (p.withResponse?.() ?? p).catch(() => {}),
    "uses asResponse() and ignores the error": (p) => void p.asResponse?.(),
    "iterates and catches": (p) => (async () => { try { for await (const _ of p); } catch { /* expected */ } })(),
  };
  const count = async (run: () => unknown) => {
    const rejections = captureUnhandledRejections();
    await run();
    await settle(40);
    rejections.stop();
    return rejections.seen.length;
  };
  const cases = Object.keys(uses).flatMap((use) => Object.keys(sources).map((source) => [use, source] as const));

  it.each(cases)("%s of %s", async (use, source) => {
    const raw = await count(() => uses[use](sources[source]()));
    const traced = await count(() => uses[use](workflow(() => sources[source]())()));
    expect(traced).toBe(raw);
    expect(spans()).toMatchObject([{ status: SpanStatusCode.ERROR, exceptions: 1 }]);
  });

  it.each<[string, () => AsyncIterable<unknown>, (stream: any) => unknown]>([
    ["leaves a stream early", () => (async function* () { yield 1; throw failure(); })(), async (s) => { for await (const _ of s) break; }],
    ["ignores a failing read", () => (async function* () { throw failure(); yield 1; })(), (s) => void s.next()],
    ["drops a stream unread", () => (async function* () { throw failure(); yield 1; })(), () => {}],
    ["cancels a stream whose cancel fails", () => new ReadableStream({ cancel: () => { throw failure(); } }) as never, (s) => void s.cancel()],
    ["cancels a web stream", () => new ReadableStream({ start: (c) => c.enqueue(1) }) as never, (s) => s.cancel()],
    ["catches a failing read", () => (async function* () { throw failure(); yield 1; })(), (s) => void s.next().catch(() => {})],
  ])("%s", async (_label, source, use) => {
    const raw = await count(() => use(source()));
    expect(await count(() => use(workflow(() => source())()))).toBe(raw);
  });
});
