/**
 * How the span of a stream ends, for every library. OpenAI, Groq, Anthropic and
 * LangGraph run their real client against a local server. Mistral and the two
 * Google SDKs are not installed here, so they get streams of the same shape.
 */
import * as v8 from "node:v8";
import * as vm from "node:vm";
import { ServerResponse } from "node:http";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import Anthropic from "@anthropic-ai/sdk";
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import Groq from "groq-sdk";
import OpenAI from "openai";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { captureUnhandledRejections, MockServer, sendSSE, settle, setupTracing, startMockServer } from "../__fixtures__/llm-test-utils";
import { workflow } from "../decorators";
import { NetraLogger } from "../netraLogger";
import { NetraAnthropicInstrumentor } from "./anthropic";
import { chatStreamWrapper as googleGenAIStream } from "./google-genai/wrappers";
import { chatStreamWrapper as googleGenerativeAIStream } from "./google-generative-ai/wrappers";
import { NetraGroqInstrumentor } from "./groq";
import { NetraLanggraphInstrumentor } from "./langgraph";
import { chatStreamWrapper as mistralStream } from "./mistralai/wrappers";
import { NetraOpenAIInstrumentor } from "./openai";

v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;

/** What the provider sends: pieces of text, then a finish reason, then possibly an open or broken connection. */
interface Reply {
  texts: string[];
  finished?: boolean;
  then?: "end" | "wait" | "break";
}

interface Library {
  name: string;
  spanName: string;
  /** The provider's stream, as the app gets it. */
  open(reply: Reply, signal?: AbortSignal): Promise<AsyncIterable<unknown>>;
  /** Chunks that arrive before the finish reason: some libraries send the finish reason with a chunk of its own. */
  chunksToFinish: number;
  okStatus: SpanStatusCode;
  /** Whether the text received is in the span. */
  recordsText: boolean;
}

const messages = [{ role: "user" as const, content: "Hi" }];
let server: MockServer;
let tracing: ReturnType<typeof setupTracing>;
let openai: OpenAI;
let groq: Groq;
let anthropic: Anthropic;
const instrumentors = [new NetraOpenAIInstrumentor(), new NetraGroqInstrumentor(), new NetraAnthropicInstrumentor(), new NetraLanggraphInstrumentor()];

function finishResponse(res: ServerResponse, reply: Reply): void {
  if (reply.then === "break") setTimeout(() => res.destroy(), 30);
  else if (reply.then !== "wait") res.end();
}

const chatChunk = (delta: object, finish_reason: string | null = null) => ({
  data: { id: "1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason }] },
});

function serveChat(reply: Reply): void {
  server.handle((_req, res) => {
    const events: Array<{ data: unknown }> = reply.texts.map((content) => chatChunk({ role: "assistant", content }));
    if (reply.finished) events.push(chatChunk({}, "stop"));
    if (reply.finished && reply.then === undefined) events.push({ data: "[DONE]" });
    sendSSE(res, events, { end: false });
    finishResponse(res, reply);
  });
}

function serveResponses(reply: Reply): void {
  server.handle((_req, res) => {
    const events: Array<{ event: string; data: unknown }> = reply.texts.map((delta) => ({
      event: "response.output_text.delta",
      data: { type: "response.output_text.delta", output_index: 0, content_index: 0, delta },
    }));
    if (reply.finished) {
      const output = [{ type: "message", content: [{ type: "output_text", text: reply.texts.join("") }] }];
      events.push({ event: "response.completed", data: { type: "response.completed", response: { id: "r", model: "m", status: "completed", output, usage: {} } } });
    }
    sendSSE(res, events, { end: false });
    finishResponse(res, reply);
  });
}

function serveAnthropic(reply: Reply): void {
  const message = { id: "msg", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } };
  server.handle((_req, res) => {
    const events: any[] = [
      { type: "message_start", message },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      ...reply.texts.map((text) => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })),
    ];
    if (reply.finished) {
      events.push({ type: "content_block_stop", index: 0 });
      events.push({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } });
      events.push({ type: "message_stop" });
    }
    sendSSE(res, events.map((data) => ({ event: data.type, data })), { end: false });
    finishResponse(res, reply);
  });
}

/** An async generator that behaves like the streams of Mistral and Google. */
async function* generate<T>(chunks: T[], reply: Reply, signal?: AbortSignal): AsyncGenerator<T> {
  const aborted = new Promise<never>((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(new DOMException("This operation was aborted", "AbortError")));
  });
  aborted.catch(() => {});
  for (const chunk of chunks) yield chunk;
  if (reply.then === "wait") await aborted;
  if (reply.then === "break") throw new Error("connection lost");
}

const LIBRARIES: Library[] = [
  {
    name: "OpenAI chat",
    spanName: "openai.chat",
    chunksToFinish: 3,
    okStatus: SpanStatusCode.OK,
    recordsText: true,
    open: async (reply, signal) => {
      serveChat(reply);
      return openai.chat.completions.create({ model: "m", messages, stream: true }, { signal });
    },
  },
  {
    name: "OpenAI responses",
    spanName: "openai.response",
    chunksToFinish: 3,
    okStatus: SpanStatusCode.OK,
    recordsText: true,
    open: async (reply, signal) => {
      serveResponses(reply);
      return openai.responses.create({ model: "m", input: "Hi", stream: true }, { signal });
    },
  },
  {
    name: "Groq",
    spanName: "groq.chat",
    chunksToFinish: 3,
    okStatus: SpanStatusCode.OK,
    recordsText: true,
    open: async (reply, signal) => {
      serveChat(reply);
      return groq.chat.completions.create({ model: "m", messages, stream: true }, { signal });
    },
  },
  {
    name: "Anthropic create()",
    spanName: "anthropic.chat",
    chunksToFinish: 6,
    okStatus: SpanStatusCode.OK,
    recordsText: true,
    open: async (reply, signal) => {
      serveAnthropic(reply);
      return anthropic.messages.create({ model: "m", max_tokens: 9, messages, stream: true }, { signal });
    },
  },
  {
    name: "Anthropic stream()",
    spanName: "anthropic.stream",
    chunksToFinish: 6,
    okStatus: SpanStatusCode.OK,
    recordsText: true,
    open: async (reply, signal) => {
      serveAnthropic(reply);
      return anthropic.messages.stream({ model: "m", max_tokens: 9, messages }, { signal });
    },
  },
  {
    name: "Mistral",
    spanName: "mistralai.chat",
    chunksToFinish: 3,
    okStatus: SpanStatusCode.OK,
    recordsText: true,
    open: async (reply, signal) => {
      const event = (delta: object, finishReason: string | null = null) => ({ data: { model: "m", choices: [{ index: 0, delta, finishReason }] } });
      const chunks = [...reply.texts.map((content) => event({ content })), ...(reply.finished ? [event({}, "stop")] : [])];
      const call = mistralStream(tracing.provider.getTracer("mistral"));
      return call(async () => generate(chunks, reply, signal), {}, [{}, { fetchOptions: { signal } }] as never, { model: "m", messages }) as Promise<AsyncIterable<unknown>>;
    },
  },
  {
    name: "Google GenAI",
    spanName: "google_genai.chat",
    chunksToFinish: 3,
    okStatus: SpanStatusCode.OK,
    recordsText: true,
    open: async (reply, signal) => {
      const chunks = [
        ...reply.texts.map((text) => ({ text, candidates: [{}] })),
        ...(reply.finished ? [{ text: "", candidates: [{ finishReason: "STOP" }] }] : []),
      ];
      const call = googleGenAIStream(tracing.provider.getTracer("genai"))(async (_params: unknown) => generate(chunks, reply, signal));
      return call.call({}, { model: "m", contents: "Hi", config: { abortSignal: signal } });
    },
  },
  {
    name: "Google Generative AI",
    spanName: "google_generative_ai.chat",
    chunksToFinish: 3,
    okStatus: SpanStatusCode.OK,
    recordsText: true,
    open: async (reply, signal) => {
      const chunk = (text: string, finishReason?: string) => ({ text: () => text, candidates: [{ finishReason, content: { parts: [{ text }] } }] });
      const chunks = [...reply.texts.map((text) => chunk(text)), ...(reply.finished ? [chunk("", "STOP")] : [])];
      const complete = chunk(reply.texts.join(""), "STOP");
      const call = googleGenerativeAIStream(tracing.provider.getTracer("google"))(async (..._args: unknown[]) => ({
        stream: generate(chunks, reply, signal),
        response: reply.then ? new Promise(() => {}) : Promise.resolve(complete),
      }));
      return (await call.call({ model: "models/m" }, "Hi", { signal })).stream as AsyncIterable<unknown>;
    },
  },
  {
    name: "LangGraph",
    spanName: "Langgraph.workflow",
    // Graphs have no finish reason.
    chunksToFinish: 0,
    okStatus: SpanStatusCode.OK,
    recordsText: true,
    open: async (reply, signal) => {
      const State = Annotation.Root({ text: Annotation<string> });
      const graph = new StateGraph(State)
        .addNode("first", async () => ({ text: reply.texts[0] }))
        .addNode("second", async () => {
          if (reply.then === "break") throw new Error("connection lost");
          if (reply.then === "wait") {
            await new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted by the app"))));
          }
          return { text: reply.texts[1] };
        })
        .addEdge(START, "first")
        .addEdge("first", "second")
        .addEdge("second", END)
        .compile();
      return graph.stream({ text: "" }, { signal });
    },
  },
  {
    name: "a decorated function",
    spanName: "produce",
    chunksToFinish: 0,
    okStatus: SpanStatusCode.UNSET,
    recordsText: false,
    open: async (reply, signal) => {
      const produce = () => generate(reply.texts, reply, signal);
      return workflow(produce)();
    },
  },
];

const TEXTS = ["Hel", "lo"];

beforeAll(async () => {
  vi.stubEnv("TRACELOOP_TRACE_CONTENT", "true");
  tracing = setupTracing();
  trace.setGlobalTracerProvider(tracing.provider);
  server = await startMockServer();
  for (const instrumentor of instrumentors) await instrumentor.instrument({ tracerProvider: tracing.provider });
  openai = new OpenAI({ apiKey: "test", baseURL: server.url, maxRetries: 0 });
  groq = new Groq({ apiKey: "test", baseURL: server.url, maxRetries: 0 });
  anthropic = new Anthropic({ apiKey: "test", baseURL: server.url, maxRetries: 0 });
});

afterAll(async () => {
  for (const instrumentor of instrumentors) await instrumentor.uninstrument();
  await server.close();
  await tracing.teardown();
  trace.disable();
  vi.unstubAllEnvs();
});

beforeEach(() => tracing.exporter.reset());

// C-AC12
describe.each(LIBRARIES)("a stream of $name", (library) => {
  /** The library's only span; waits for it, because some end after the app's loop. */
  async function span() {
    for (let i = 0; i < 100 && tracing.spans(library.spanName).length === 0; i++) await settle(10);
    await settle(20);
    expect(tracing.spans(library.spanName)).toHaveLength(1);
    const [only] = tracing.spans(library.spanName);
    return {
      status: only.status.code,
      cancelled: only.attributes["netra.entity.cancelled"],
      exceptions: only.events.filter((event) => event.name === "exception").length,
      chunkEvents: only.events.filter((event) => event.name !== "exception").length,
      text: JSON.stringify([only.attributes.output, only.attributes["netra.entity.output"]]),
    };
  }
  const cancelled = { status: SpanStatusCode.UNSET, cancelled: true, exceptions: 0 };
  const ok = { status: library.okStatus, cancelled: undefined, exceptions: 0, chunkEvents: 0 };

  async function read(stream: AsyncIterable<unknown>, limit = Infinity): Promise<void> {
    let count = 0;
    for await (const _ of stream) if (++count === limit) break;
  }

  it("read to the end is OK", async () => {
    await read(await library.open({ texts: TEXTS, finished: true }));
    const result = await span();
    expect(result).toMatchObject(ok);
    if (library.recordsText) expect(result.text).toMatch(/Hello|"lo|\blo/);
  });

  it("stopped early is cancelled, with what was received", async () => {
    const first = library.name.startsWith("Anthropic") ? 3 : 1;
    await read(await library.open({ texts: TEXTS, then: "wait" }), first);
    const result = await span();
    expect(result).toMatchObject(cancelled);
    if (library.recordsText) expect(result.text).toContain("Hel");
  });

  it.runIf(library.chunksToFinish)("stopped after the finish reason is OK", async () => {
    await read(await library.open({ texts: TEXTS, finished: true, then: "wait" }), library.chunksToFinish);
    expect(await span()).toMatchObject(ok);
  });

  it("that fails while it is read is an ERROR with an exception event", async () => {
    await expect(library.open({ texts: TEXTS, then: "break" }).then((stream) => read(stream))).rejects.toThrow();
    const result = await span();
    expect(result).toMatchObject({ status: SpanStatusCode.ERROR, cancelled: undefined, exceptions: 1 });
    if (library.recordsText) expect(result.text).toContain("Hel");
  });

  it("that the app aborts is cancelled", async () => {
    const abort = new AbortController();
    const stream = await library.open({ texts: TEXTS, then: "wait" }, abort.signal);
    setTimeout(() => abort.abort(), 50);
    await read(stream).catch(() => {});
    expect(await span()).toMatchObject(cancelled);
  });

  // Anthropic's stream() reads by itself; see below.
  it.skipIf(library.name === "Anthropic stream()")("that the app drops without reading is cancelled", async () => {
    await (async () => void (await library.open({ texts: TEXTS, then: "wait" })))();
    for (let i = 0; i < 50 && tracing.spans(library.spanName).length === 0; i++) {
      gc();
      await settle(10);
    }
    expect(await span()).toMatchObject(cancelled);
  });

  it("records an event for each chunk only in debug mode", async () => {
    if (library.name === "LangGraph" || library.name === "a decorated function" || library.name === "Google Generative AI") return;
    vi.spyOn(NetraLogger, "isDebugMode").mockReturnValue(true);
    for (const method of ["debug", "info", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => {});
    try {
      await read(await library.open({ texts: TEXTS, finished: true }));
      expect((await span()).chunkEvents).toBeGreaterThan(0);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

it("an OpenAI response read to the end has its text once", async () => {
  serveResponses({ texts: TEXTS, finished: true });
  for await (const _ of await openai.responses.create({ model: "m", input: "Hi", stream: true }));
  expect(JSON.parse(String(tracing.spans("openai.response")[0].attributes.output))).toMatchObject([{ role: "assistant", content: "Hello" }]);
});

describe("OpenAI streams", () => {
  const spanOf = () => tracing.spans("openai.chat").map((s) => [s.status.code, s.attributes["netra.entity.cancelled"]]);
  const create = (reply: Reply) => {
    serveChat(reply);
    return openai.chat.completions.create({ model: "m", messages, stream: true });
  };

  // C-AC12: the SDK ends the loop silently after this.
  it("controller.abort() is cancelled, and OK when the finish reason had arrived", async () => {
    const stream = await create({ texts: TEXTS, then: "wait" });
    setTimeout(() => stream.controller.abort(), 50);
    for await (const _ of stream);
    expect(spanOf()).toEqual([[SpanStatusCode.UNSET, true]]);

    tracing.exporter.reset();
    const finished = await create({ texts: TEXTS, finished: true, then: "wait" });
    setTimeout(() => finished.controller.abort(), 50);
    for await (const _ of finished);
    expect(spanOf()).toEqual([[SpanStatusCode.OK, undefined]]);
  });

  // C-AC12
  it("asResponse() is OK as soon as the call returns", async () => {
    const response = await create({ texts: TEXTS, finished: true }).asResponse();
    await settle();
    expect(spanOf()).toEqual([[SpanStatusCode.OK, undefined]]);
    expect(await response.text()).toContain("Hel");
  });

  it("withResponse() keeps the span open until the stream is read", async () => {
    const { data, response } = await create({ texts: TEXTS, finished: true }).withResponse();
    await settle();
    expect(response.status).toBe(200);
    expect(spanOf()).toEqual([]);
    for await (const _ of data);
    expect(spanOf()).toEqual([[SpanStatusCode.OK, undefined]]);
  });

  it("a promise the app never awaits is cancelled", async () => {
    (() => void create({ texts: TEXTS, then: "wait" }))();
    await settle(100);
    for (let i = 0; i < 50 && spanOf().length === 0; i++) {
      gc();
      await settle(10);
    }
    expect(spanOf()).toEqual([[SpanStatusCode.UNSET, true]]);
  });
});

describe("Anthropic messages.stream()", () => {
  const params = { model: "m", max_tokens: 9, messages };
  const spans = () => tracing.spans("anthropic.stream");
  let rejections: ReturnType<typeof captureUnhandledRejections>;
  beforeEach(() => void (rejections = captureUnhandledRejections()));

  it("reads by itself, so without a reader it is OK with the whole reply", async () => {
    serveAnthropic({ texts: TEXTS, finished: true });
    anthropic.messages.stream(params);
    await settle(100);
    rejections.stop();
    expect(spans().map((s) => s.status.code)).toEqual([SpanStatusCode.OK]);
    expect(String(spans()[0].attributes.output)).toContain("Hello");
  });

  it("abort() is cancelled with what was received, and the SDK still reports it as unhandled", async () => {
    serveAnthropic({ texts: TEXTS, then: "wait" });
    const stream = anthropic.messages.stream(params);
    await settle(100);
    stream.abort();
    await settle(50);
    rejections.stop();
    expect(spans().map((s) => [s.status.code, s.attributes["netra.entity.cancelled"]])).toEqual([[SpanStatusCode.UNSET, true]]);
    expect(String(spans()[0].attributes.output)).toContain("Hello");
    expect(rejections.seen).toHaveLength(1);
  });
});

// C-AC13
describe("after tee()", () => {
  const OPEN: Array<[string, string, (then?: Reply["then"]) => Promise<any>]> = [
    [
      "an OpenAI stream",
      "openai.chat",
      async (then) => {
        serveChat({ texts: TEXTS, finished: then === undefined, then });
        return openai.chat.completions.create({ model: "m", messages, stream: true });
      },
    ],
    ["a LangGraph stream", "Langgraph.workflow", (then) => LIBRARIES.find((l) => l.name === "LangGraph")!.open({ texts: TEXTS, then }) as Promise<any>],
  ];
  const output = (name: string) => {
    const { attributes } = tracing.spans(name)[0];
    return String(attributes.output ?? attributes["netra.entity.output"]);
  };

  it.each(OPEN)("the span of %s is open until a branch ends, and has the output once", async (_label, name, open) => {
    const [left, right] = (await open()).tee();
    const slow = right[Symbol.asyncIterator]();
    await slow.next();
    const fast = left[Symbol.asyncIterator]();
    await fast.next();
    expect(tracing.spans(name)).toEqual([]);

    while (!(await fast.next()).done);
    expect(tracing.spans(name)).toHaveLength(1);
    expect(tracing.spans(name)[0].status.code).toBe(SpanStatusCode.OK);
    expect(output(name).split(name === "openai.chat" ? "Hello" : '"lo"')).toHaveLength(2);

    while (!(await slow.next()).done);
    expect(tracing.spans(name)).toHaveLength(1);
  });

  it.each(OPEN)("cancelling both branches of %s is cancelled, one is not", async (_label, name, open) => {
    const [left, right] = (await open("wait")).tee();
    const readers = [left[Symbol.asyncIterator](), right[Symbol.asyncIterator]()];
    for (const reader of readers) await reader.next();
    void readers[0].return?.();
    await settle();
    expect(tracing.spans(name)).toEqual([]);
    void readers[1].return?.();
    await settle();
    expect(tracing.spans(name).map((s) => [s.status.code, s.attributes["netra.entity.cancelled"]])).toEqual([[SpanStatusCode.UNSET, true]]);
  });
});

it("a LangGraph stream that is piped is read to the end", async () => {
  const stream = (await LIBRARIES.find((l) => l.name === "LangGraph")!.open({ texts: TEXTS })) as unknown as ReadableStream;
  const seen: unknown[] = [];
  await stream.pipeThrough(new TransformStream()).pipeTo(new WritableStream({ write: (chunk) => void seen.push(chunk) }));
  expect(seen).toEqual([{ first: { text: "Hel" } }, { second: { text: "lo" } }]);
  expect(tracing.spans("Langgraph.workflow").map((s) => s.status.code)).toEqual([SpanStatusCode.OK]);
});

describe("work the app awaits through a method, with garbage collection during the call", () => {
  let collecting: ReturnType<typeof setInterval>;
  beforeEach(() => void (collecting = setInterval(gc, 3)));
  afterEach(() => clearInterval(collecting));
  const ends = (name: string) => tracing.spans(name).map((s) => [s.status.code, s.attributes["netra.entity.cancelled"]]);

  /** Two tool calls, then the answer. */
  function serveToolRun(): () => number {
    let requests = 0;
    server.handle((_req, res) => {
      const last = ++requests === 3;
      const content = last ? [{ type: "text", text: "done" }] : [{ type: "tool_use", id: `t${requests}`, name: "w", input: {} }];
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "m", type: "message", role: "assistant", model: "m", content, stop_reason: last ? "end_turn" : "tool_use", usage: { input_tokens: 1, output_tokens: 1 } }));
      }, 40);
    });
    return () => requests;
  }
  const createRunner = () =>
    anthropic.beta.messages.toolRunner({
      model: "m", max_tokens: 9, messages,
      tools: [{ name: "w", description: "", input_schema: { type: "object" }, run: async () => "ok", parse: (x: unknown) => x } as never],
    });

  it.each<[string, () => Promise<unknown>]>([
    ["runUntilDone()", () => createRunner().runUntilDone()],
    ["await", async () => await createRunner()],
  ])("an Anthropic tool runner read with %s is OK and covers every request", async (_label, run) => {
    const requests = serveToolRun();
    let endedAfter = 0;
    const waiting = setInterval(() => (endedAfter ||= tracing.spans("anthropic.beta.tool.runner").length && requests()), 1);
    await run();
    await settle(20);
    clearInterval(waiting);
    expect(ends("anthropic.beta.tool.runner")).toEqual([[SpanStatusCode.OK, undefined]]);
    expect(endedAfter).toBe(3);
  });

  it("a failed tool run is an ERROR", async () => {
    server.handle((_req, res) => res.writeHead(400).end("{}"));
    await expect(createRunner().runUntilDone()).rejects.toThrow();
    expect(ends("anthropic.beta.tool.runner")).toEqual([[SpanStatusCode.ERROR, undefined]]);
  });

  it.each<[string, () => { read(): Promise<unknown>; child: string }]>([
    ["Anthropic's messages.stream()", () => {
      serveAnthropic({ texts: TEXTS, finished: true });
      const helper = () => anthropic.messages.stream({ model: "m", max_tokens: 9, messages });
      return { read: () => workflow(helper)().finalMessage(), child: "anthropic.stream" };
    }],
    ["OpenAI's chat.completions.stream()", () => {
      serveChat({ texts: TEXTS, finished: true });
      const helper = () => openai.chat.completions.stream({ model: "m", messages });
      return { read: () => workflow(helper)().finalContent(), child: "openai.chat" };
    }],
  ])("a decorated function that returns %s ends after its LLM call and is not cancelled", async (_label, start) => {
    const { read, child } = start();
    await read();
    await settle(20);
    expect(ends("helper")).toEqual([[SpanStatusCode.UNSET, undefined]]);
    const names = tracing.spans().map((s) => s.name).filter((name) => name === "helper" || name === child);
    expect(names).toEqual([child, "helper"]);
  });
});
