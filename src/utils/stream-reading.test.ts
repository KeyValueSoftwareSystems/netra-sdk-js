/**
 * A wrapped stream behaves as the raw one, however the app reads it, and its
 * span says "cancelled" only when the app stopped early. Garbage collection is
 * forced throughout, because an unreferenced wrapper used to end its span.
 */
import * as v8 from "node:v8";
import * as vm from "node:vm";
import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SpanStatusCode, trace } from "@opentelemetry/api";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";

import { captureUnhandledRejections } from "../__fixtures__/llm-test-utils";
import { Netra } from "../index";
import { ResponseCallbacks, wrapAsyncIterable } from "./response-handler";

v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

let collecting: ReturnType<typeof setInterval>;
beforeEach(() => void (collecting = setInterval(gc, 3)));
afterEach(() => clearInterval(collecting));

/** In its own function: the callbacks must not reach the stream, or it would never be collected. */
function recorder() {
  const seen = { ends: [] as string[], errors: [] as unknown[], chunks: [] as unknown[] };
  const callbacks: ResponseCallbacks = {
    withContext: (fn) => fn(),
    onChunk: (chunk) => seen.chunks.push(chunk),
    onError: (error) => seen.errors.push(error),
    finalize: (end) => seen.ends.push(end),
  };
  return { seen, callbacks };
}
function observe(source: unknown) {
  const { seen, callbacks } = recorder();
  return { seen, stream: () => wrapAsyncIterable(source as AsyncIterable<unknown>, callbacks) };
}

/** Garbage collection and a busy machine make the end arrive late. */
const untilEnded = async (seen: { ends: string[] }) => {
  for (let i = 0; i < 200 && seen.ends.length === 0; i++) await tick();
  await tick(20); // a second end would show here
};

const webStream = (count = 4, failAt = -1) => {
  let i = 0;
  return new ReadableStream<string>(
    {
      async pull(controller) {
        await tick();
        if (i === failAt) controller.error(new Error("lost"));
        else if (i < count) controller.enqueue(`w${i++}`);
        else controller.close();
      },
    },
    { highWaterMark: 0 },
  );
};
async function* generate(count = 4) {
  for (let i = 0; i < count; i++) {
    await tick();
    yield `w${i}`;
  }
}
const read = async (stream: AsyncIterable<unknown>, limit = Infinity) => {
  const items: unknown[] = [];
  for await (const item of stream) if (items.push(item) === limit) break;
  return items;
};
const ALL = ["w0", "w1", "w2", "w3"];

describe("a web stream with preventCancel", () => {
  it.each(["values", "asyncIterator"])("read with %s and left early can be read to the end later", async (method) => {
    const { stream, seen } = observe(webStream());
    const wrapped = stream();
    const iterate = () => wrapped[method === "values" ? "values" : Symbol.asyncIterator]({ preventCancel: true });
    expect(await read(iterate(), 1)).toEqual(["w0"]);
    expect(seen.ends).toEqual([]);
    expect(await read(iterate())).toEqual(["w1", "w2", "w3"]);
    expect(seen).toEqual({ ends: ["ok"], errors: [], chunks: ALL });
  });

  it("piped to a destination that fails can be read on, as without Netra", async () => {
    const pipe = async (stream: ReadableStream) => {
      const failing = new WritableStream({ write: (chunk) => { if (chunk === "w1") throw new Error("full"); } });
      await expect(stream.pipeTo(failing, { preventCancel: true })).rejects.toThrow("full");
      return read(stream as unknown as AsyncIterable<unknown>);
    };
    const { stream, seen } = observe(webStream());
    expect(await pipe(stream())).toEqual(await pipe(webStream()));
    expect(seen.ends).toEqual(["ok"]);
  });

  it("without the option, leaving early cancels the source", async () => {
    const { stream, seen } = observe(webStream());
    const wrapped = stream();
    expect(await read(wrapped.values(), 1)).toEqual(["w0"]);
    expect(await read(wrapped.values())).toEqual([]);
    expect(seen.ends).toEqual(["cancelled"]);
  });
});

describe("a stream read to the end is not cancelled when", () => {
  /** Each way of reading holds nothing but its own result. */
  const WAYS: Array<[string, () => unknown, (stream: any) => Promise<unknown>]> = [
    ["a Node stream is piped", () => Readable.from(generate()), async (s) => read(s.pipe(new PassThrough({ objectMode: true })))],
    ["a Node stream is read with toArray()", () => Readable.from(generate()), (s) => s.toArray()],
    ["a Node stream is read with listeners", () => Readable.from(generate()), (s) => new Promise((resolve) => {
      const items: unknown[] = [];
      s.on("data", (item: unknown) => items.push(item)).on("end", () => resolve(items));
    })],
    ["a web stream is piped", webStream, async (s) => {
      const items: unknown[] = [];
      await s.pipeThrough(new TransformStream()).pipeTo(new WritableStream({ write: (item) => void items.push(item) }));
      return items;
    }],
    ["a generator is read with a detached next()", () => generate(), async (s) => {
      const next = s.next;
      s = undefined;
      const items: unknown[] = [];
      for (let item = await next(); !item.done; item = await next()) items.push(item.value);
      return items;
    }],
  ];
  it.each(WAYS)("%s", async (_label, source, readAll) => {
    const { stream, seen } = observe(source());
    expect(await readAll(stream())).toEqual(ALL);
    await untilEnded(seen);
    expect(seen.ends).toEqual(["ok"]);
  });

  it("a web stream is read with Readable.fromWeb(), where some Node versions read past the wrapper", async () => {
    const seen = await (async () => {
      const observed = observe(webStream());
      expect(await read(Readable.fromWeb(observed.stream(), { objectMode: true }))).toEqual(ALL);
      return observed.seen;
    })();
    await untilEnded(seen);
    expect(seen.ends).toHaveLength(1);
    expect(["ok", "unknown"]).toContain(seen.ends[0]);
  });

  it("a method Netra doesn't know reads it: no claim is made", async () => {
    class Custom {
      async *[Symbol.asyncIterator]() { yield 1; }
      async readSomehow() { await tick(30); return "text"; }
    }
    const seen = await (async () => {
      const observed = observe(new Custom());
      expect(await observed.stream().readSomehow()).toBe("text");
      return observed.seen;
    })();
    await untilEnded(seen);
    expect(seen.ends).toEqual(["unknown"]);
  });
});

it.each([
  ["read in a way Netra can't see", (s: any) => void s.readSomehow(), { code: SpanStatusCode.UNSET, status: undefined, cancelled: undefined }],
  ["dropped unread", () => {}, { code: SpanStatusCode.UNSET, status: "cancelled", cancelled: true }],
])("Netra.startActiveSpan claims no success for a stream that is %s", async (_label, use, expected) => {
  const memory = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(memory)] });
  trace.setGlobalTracerProvider(provider);
  (() => use(Netra.startActiveSpan("stream", () => ({ async *[Symbol.asyncIterator]() { yield 1; }, readSomehow() {} }))))();
  for (let i = 0; i < 200 && memory.getFinishedSpans().length === 0; i++) await tick();
  trace.disable();
  const [{ status, attributes }] = memory.getFinishedSpans();
  expect({ code: status.code, status: attributes["netra.status"], cancelled: attributes["netra.entity.cancelled"] }).toEqual(expected);
});

describe("a Node stream", () => {
  it("that fails while it is piped is an error, and the app's process still sees the error", async () => {
    const source = new Readable({ objectMode: true, read() { setTimeout(() => this.destroy(new Error("lost")), 10); } });
    const { stream, seen } = observe(source);
    const uncaught = vi.fn();
    stream().on("error", uncaught).resume();
    await tick(40);
    expect(uncaught).toHaveBeenCalledWith(new Error("lost"));
    expect(seen).toMatchObject({ ends: ["error"], errors: [new Error("lost")] });
    // With no listener of the app, Node must throw it.
    expect(() => observe(new Readable({ read() {} })).stream().emit("error", new Error("unheard"))).toThrow("unheard");
  });

  it("that the app destroys early is cancelled", async () => {
    const { stream, seen } = observe(Readable.from(generate()));
    stream().destroy();
    await untilEnded(seen);
    expect(seen.ends).toEqual(["cancelled"]);
  });

  it("is not started by Netra", async () => {
    const reads = vi.fn();
    const { stream } = observe(new Readable({ read: reads }));
    const held = stream();
    await tick(20);
    expect(reads).not.toHaveBeenCalled();
    expect(held.readableFlowing).toBeNull();
  });
});

describe("a stream helper that reads by itself", () => {
  /** The events and fields that the helpers of the OpenAI and Anthropic SDKs share. */
  class Helper {
    ended = false; errored = false; aborted = false;
    private readonly onEnd: Array<() => void> = [];
    private readonly result: Promise<string>;
    constructor(outcome: "text" | "error" | "abort") {
      this.result = tick(30).then(() => {
        this.errored = outcome === "error";
        this.aborted = outcome === "abort";
        setTimeout(() => { this.ended = true; this.onEnd.forEach((listener) => listener()); }, 0);
        if (outcome !== "text") throw Object.assign(new Error("lost"), outcome === "abort" && { name: "AbortError" });
        return "text";
      });
      this.result.catch(() => {});
    }
    on(event: string, listener: () => void) { if (event === "end") this.onEnd.push(listener); return this; }
    finalContent() { return this.result; }
    async *[Symbol.asyncIterator]() { yield await this.result; }
  }

  it.each([["text", "ok", 0], ["error", "error", 1], ["abort", "cancelled", 0]] as const)(
    "and gives %s through finalContent() ends as %s",
    async (outcome, end, errors) => {
      const { stream, seen } = observe(new Helper(outcome));
      const settled = await stream().finalContent().then((text: string) => text, (error: Error) => error.message);
      expect(settled).toBe(outcome === "text" ? "text" : "lost");
      await untilEnded(seen);
      expect(seen.ends).toEqual([end]);
      expect(seen.errors).toHaveLength(errors);
    },
  );

  it.each([["text", "ok"], ["error", "error"], ["abort", "cancelled"]] as const)("and gives %s to nobody ends as %s", async (outcome, end) => {
    const rejections = captureUnhandledRejections();
    const { stream, seen } = observe(new Helper(outcome));
    stream().on("text", () => {});
    await untilEnded(seen);
    rejections.stop();
    expect(seen.ends).toEqual([end]);
  });
});
