/**
 * Audit finding INST-2: graph.stream() yielded `{ done, value }` objects
 * instead of chunks, and the workflow context leaked into the caller through
 * AsyncLocalStorage.enterWith(), so later graph calls in the same request were
 * not traced. These run a real LangGraph graph.
 */
import { context, trace } from "@opentelemetry/api";
import { AIMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { Annotation, END, MessagesAnnotation, START, StateGraph } from "@langchain/langgraph";
import { ToolNode } from "@langchain/langgraph/prebuilt";
import { Span } from "@opentelemetry/api";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { setupTracing } from "../../__fixtures__/llm-test-utils";
import { serializeAttribute } from "../../utils/serialization";
import { NetraLanggraphInstrumentor } from "./index";
import { setLlmRequestAttributes, setToolAttributes } from "./utils";

const WORKFLOW = "Langgraph.workflow";

const State = Annotation.Root({
  question: Annotation<string>,
  answer: Annotation<string>,
});

async function collect(iterable: AsyncIterable<any>): Promise<any[]> {
  const out: any[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

describe("LangGraph instrumentation", () => {
  let tracing: ReturnType<typeof setupTracing>;
  const instrumentor = new NetraLanggraphInstrumentor();
  // Span id active inside the node on each run.
  let nodeSpanIds: Array<string | undefined>;

  const graph = new StateGraph(State)
    .addNode("respond", async (state) => {
      nodeSpanIds.push(trace.getSpan(context.active())?.spanContext().spanId);
      return { answer: `answer to ${state.question}` };
    })
    .addEdge(START, "respond")
    .addEdge("respond", END)
    .compile();

  beforeAll(async () => {
    tracing = setupTracing();
    await instrumentor.instrument({ tracerProvider: tracing.provider });
  });

  afterAll(async () => {
    await instrumentor.uninstrument();
    await tracing.teardown();
  });

  beforeEach(() => {
    vi.stubEnv("TRACELOOP_TRACE_CONTENT", "true");
    tracing.exporter.reset();
    nodeSpanIds = [];
    vi.stubEnv("TRACELOOP_TRACE_CONTENT", "true");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("stream() yields LangGraph's own chunks", async () => {
    const chunks = await collect(await graph.stream({ question: "2+2" }));

    expect(chunks).toEqual([{ respond: { answer: "answer to 2+2" } }]);
    const [span] = tracing.spans(WORKFLOW);
    expect(span.attributes["netra.entity.output"]).toContain("answer to 2+2");
  });

  // C-AC14
  it("records a question of 200,000 characters as valid JSON", async () => {
    await graph.invoke({ question: "x".repeat(200_000) });

    const [span] = tracing.spans(WORKFLOW);
    for (const key of ["netra.entity.input", "netra.entity.output"]) {
      const recorded = String(span.attributes[key]);
      expect(recorded.length).toBeLessThanOrEqual(60_000);
      expect(JSON.stringify(JSON.parse(recorded))).toContain("xxxxxxxxxx");
      // What the serialization processor then exports.
      const exported = String(serializeAttribute(recorded, 30_000));
      expect(exported.length).toBeLessThanOrEqual(30_000);
      expect(JSON.stringify(JSON.parse(exported))).toContain("xxxxxxxxxx");
    }
  });

  it("stream() returns LangGraph's stream, so getReader() still works", async () => {
    const stream: any = await graph.stream({ question: "2+2" });
    const reader = stream.getReader();

    expect((await reader.read()).value).toEqual({ respond: { answer: "answer to 2+2" } });
    await reader.cancel();
  });

  it("nodes run inside the workflow span for both stream() and invoke()", async () => {
    await collect(await graph.stream({ question: "a" }));
    await graph.invoke({ question: "b" });

    const workflowIds = tracing.spans(WORKFLOW).map((s) => s.spanContext().spanId);
    expect(workflowIds).toHaveLength(2);
    expect(nodeSpanIds).toEqual(workflowIds);
  });

  it("traces every graph call in the same async flow", async () => {
    await collect(await graph.stream({ question: "first" }));
    await collect(await graph.stream({ question: "second" }));
    for (const question of ["x", "y", "z"]) await graph.invoke({ question });

    expect(tracing.spans(WORKFLOW)).toHaveLength(5);
  });

  it("leaves the caller's context as it was", async () => {
    const tracer = tracing.provider.getTracer("test");
    await tracer.startActiveSpan("request", async (request) => {
      await graph.invoke({ question: "a" });
      await collect(await graph.stream({ question: "b" }));

      expect(trace.getSpan(context.active())).toBe(request);
      request.end();
    });

    const requestId = tracing.spans("request")[0].spanContext().spanId;
    for (const span of tracing.spans(WORKFLOW)) {
      expect(span.parentSpanContext?.spanId).toBe(requestId);
    }
  });

  // JS-SEC-004: traceContent: false must keep graph state out of the trace.
  it("records no graph input or output when content tracing is off", async () => {
    vi.stubEnv("TRACELOOP_TRACE_CONTENT", "false");
    await graph.invoke({ question: "SECRET-INVOKE" });
    await collect(await graph.stream({ question: "SECRET-STREAM" }));

    const spans = tracing.exporter.getFinishedSpans();
    expect(tracing.spans(WORKFLOW)).toHaveLength(2);
    for (const span of spans) {
      expect(JSON.stringify(span.attributes)).not.toContain("SECRET");
    }
  });

  // JS-MEM-003: reading through getReader() or cancelling never iterated the
  // stream, so the workflow span was never ended or exported.
  it("ends the span when the stream is read through getReader()", async () => {
    const stream: any = await graph.stream({ question: "reader" });
    const reader = stream.getReader();
    for (let r = await reader.read(); !r.done; r = await reader.read()) { /* drain */ }

    expect(tracing.spans(WORKFLOW)).toHaveLength(1);
  });

  it("ends the span when a reader is cancelled", async () => {
    const stream: any = await graph.stream({ question: "reader-cancel" });
    const reader = stream.getReader();
    await reader.read();
    await reader.cancel();

    expect(tracing.spans(WORKFLOW)).toHaveLength(1);
  });

  it("ends the span when the stream is cancelled without being read", async () => {
    const stream: any = await graph.stream({ question: "cancel" });
    await stream.cancel();

    expect(tracing.spans(WORKFLOW)).toHaveLength(1);
  });

  it("records no graph input or output with content tracing off", async () => {
    vi.stubEnv("TRACELOOP_TRACE_CONTENT", "false");
    await graph.invoke({ question: "secret question" });
    const chunks = await collect(await graph.stream({ question: "secret question" }));

    expect(chunks).toEqual([{ respond: { answer: "answer to secret question" } }]);
    expect(tracing.spans(WORKFLOW)).toHaveLength(2);
    for (const span of tracing.exporter.getFinishedSpans()) {
      expect(JSON.stringify(span.attributes)).not.toContain("secret question");
    }
  });
});

// JS-SEC-004: a tool argument called `name` used to become the span name.
describe("LangGraph tool span names", () => {
  const WORD = "xylophone";
  let tracing: ReturnType<typeof setupTracing>;
  const instrumentor = new NetraLanggraphInstrumentor();

  beforeAll(async () => {
    tracing = setupTracing();
    await instrumentor.instrument({ tracerProvider: tracing.provider });
  });

  afterAll(async () => {
    await instrumentor.uninstrument();
    await tracing.teardown();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    tracing.exporter.reset();
  });

  /** A graph whose fake model asks for the tool `lookup` once, with `{ name: WORD }`. */
  async function runLookup(run: () => string): Promise<void> {
    const lookup = tool(run, {
      name: "lookup",
      description: "Finds a record",
      schema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    });
    await new StateGraph(MessagesAnnotation)
      .addNode("model", async () => ({
        messages: [new AIMessage({ content: "", tool_calls: [{ id: "c1", name: "lookup", args: { name: WORD } }] })],
      }))
      .addNode("tools", new ToolNode([lookup]))
      .addEdge(START, "model")
      .addEdge("model", "tools")
      .addEdge("tools", END)
      .compile()
      .invoke({ messages: [] });
  }

  // AC-17
  it.each([
    ["on success, content on", "true", () => "found"],
    ["on success, content off", "false", () => "found"],
    ["on error, content on", "true", () => { throw new Error("no record"); }],
    ["on error, content off", "false", () => { throw new Error("no record"); }],
  ])("use the tool's name, not its input: %s", async (_label, traceContent, run) => {
    vi.stubEnv("TRACELOOP_TRACE_CONTENT", traceContent);
    await runLookup(run);

    const names = tracing.exporter.getFinishedSpans().map((s) => s.name);
    expect(names.filter((name) => name.endsWith(".tool"))).toEqual(["lookup.tool"]);
    expect(names.join()).not.toContain(WORD);
    if (traceContent === "false") {
      const recorded = tracing.exporter.getFinishedSpans().map((s) => [s.attributes, s.events, s.status]);
      expect(JSON.stringify(recorded)).not.toContain(WORD);
    }
  });
});

describe("LangGraph LLM and tool spans with content tracing off", () => {
  function capture(write: (span: Span) => void): Record<string, unknown> {
    const attributes: Record<string, unknown> = {};
    const span = {
      setAttribute(key: string, value: unknown) {
        attributes[key] = value;
        return span;
      },
    } as unknown as Span;
    write(span);
    return attributes;
  }

  beforeEach(() => {
    vi.stubEnv("TRACELOOP_TRACE_CONTENT", "false");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("records the model but not the prompts", () => {
    const attributes = capture((span) =>
      setLlmRequestAttributes(span, { ls_model_name: "gpt-test" }, ["Human: secret prompt"], {}),
    );

    expect(attributes).toEqual({ "gen_ai.request.model": "gpt-test" });
  });

  it("records the span type but not the tool input or output", () => {
    const attributes = capture((span) =>
      setToolAttributes(span, "lookup", { query: "secret" }, "secret result", { thread: "t1" }, ["tag"]),
    );

    expect(attributes).toEqual({ "netra.span.type": "TOOL" });
  });
});
