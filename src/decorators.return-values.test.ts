/** What a decorated function returns, and what its span records (C-11 of the audit spec). */
import { SpanStatusCode, trace } from "@opentelemetry/api";
import OpenAI from "openai";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { settle, setupTracing } from "./__fixtures__/llm-test-utils";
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
