/**
 * Runs one of everything that can record content, each holding `WORD`, so the
 * same calls can be checked with content tracing on and off (spec section 6).
 */
import http from "node:http";
import { trace } from "@opentelemetry/api";
import { PineconeInstrumentation } from "@traceloop/instrumentation-pinecone";
import { QdrantInstrumentation } from "@traceloop/instrumentation-qdrant";
import OpenAI from "openai";

import { workflow } from "../decorators";
import { ConversationType, Netra } from "../index";
import { queryWrapper } from "../instrumentation/typeorm/wrappers";
import { sendJSON, startMockServer } from "./llm-test-utils";

export const WORD = "xylophone";

export const TOOLS = [
  {
    type: "mcp",
    server_label: "gh",
    server_description: "GitHub search",
    server_url: "https://user:TOOLSECRET@mcp.example/s/TOOLSECRET?token=TOOLSECRET",
    headers: { Authorization: "Bearer TOOLSECRET" },
    authorization: "TOOLSECRET",
  },
  {
    type: "function",
    name: "lookup",
    description: "Finds a record",
    parameters: { type: "object", properties: { api_key: { type: "string", description: "Which key" } } },
  },
];

const RESPONSE = {
  id: "resp_1",
  object: "response",
  created_at: 1,
  status: "completed",
  model: "gpt-test",
  output: [
    { type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: `reply ${WORD}`, annotations: [] }] },
  ],
  usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
};

class FakePineconeIndex {
  async query(_options: unknown): Promise<unknown> {
    return {
      namespace: "ns",
      usage: { readUnits: 6 },
      matches: [{ id: "vec-1", score: 0.9, values: [0.1], sparseValues: { indices: [1], values: [0.2] }, metadata: { diagnosis: WORD } }],
    };
  }
  async upsert() {}
  async deleteAll() {}
  async deleteMany() {}
  async deleteOne() {}
}

class FakeQdrantClient {
  async search(..._args: unknown[]): Promise<unknown> {
    return [{ id: "point-1", score: 0.8, vector: [0.3], payload: { diagnosis: WORD } }];
  }
  async upsert(..._args: unknown[]) {}
  async retrieve(..._args: unknown[]) {}
  async delete(..._args: unknown[]) {}
}

const httpGet = (url: string) =>
  new Promise<void>((resolve, reject) => {
    http.get(url, (res) => {
      res.resume();
      res.on("end", () => resolve());
    }).on("error", reject);
  });

export async function recordContent(): Promise<void> {
  const server = await startMockServer();
  server.handle((req, res) => sendJSON(res, 200, req.method === "POST" ? RESPONSE : {}));
  try {
    const diagnose = workflow(async function diagnose(note: string) {
      return `result ${note}`;
    });
    await diagnose(WORD);

    const openai = new OpenAI({ apiKey: "test", baseURL: server.url });
    await openai.responses.create({ model: "gpt-test", instructions: WORD, input: WORD, tools: TOOLS as never });

    await Netra.startActiveSpan("root-span", async () => {
      Netra.setRootInput(WORD);
      Netra.setRootOutput(WORD);
      await Netra.startActiveSpan("setters", async (span) => {
        Netra.setInput(WORD);
        Netra.setOutput(WORD);
        Netra.addConversation(ConversationType.INPUT, "user", WORD);
        span.setPrompt(WORD);
        span.setNegativePrompt(WORD);
        span.setModel("gpt-test");
        Netra.setCustomAttributes("tier", "gold");
        Netra.setCustomEvent("feedback", { rating: "5" });
        Netra.setCustomEvent("reserved", { "gen_ai.prompt": WORD, note: "kept" });
      });
    });
    Netra.startSpan("start-attributes", { attributes: { input: WORD, "netra.prompt": WORD, "db.statement": WORD, team: "a" } }).end();

    const tracer = trace.getTracer("test");
    await queryWrapper(tracer)(
      async () => [{ id: 1 }, { id: 2 }],
      {},
      ["SELECT * FROM patients WHERE name = $1 -- " + WORD, [WORD]],
    );
    tracer.startSpan("other-sql", { attributes: { "db.query.text": WORD, "db.operation.name": "SELECT" } }).end();

    await httpGet(`${server.url}/search?q=${WORD}`);
    await (await fetch(`${server.url}/find?q=${WORD}`)).text();

    const pinecone = new PineconeInstrumentation();
    pinecone.manuallyInstrument({ Index: FakePineconeIndex } as never);
    await new FakePineconeIndex().query({ topK: 3, id: "query-id", vector: [0.7123], filter: { name: WORD }, includeMetadata: true });
    const qdrant = new QdrantInstrumentation({ traceContent: true });
    qdrant.manuallyInstrument({ QdrantClient: FakeQdrantClient } as never);
    await new FakeQdrantClient().search("patients", { vector: [0.7123], limit: 4, filter: { name: WORD }, with_payload: true });

    // Delete by filter, and a key a later version of a vector database library could add.
    tracer
      .startSpan("vector-delete", {
        attributes: { "db.vector.delete.selector": WORD, "db.vector.delete.count": 2, "db.vector.new.documents": WORD, "db.vector.get.selector": '["id-1"]' },
      })
      .end();

    // Tool definitions as Traceloop's integrations write them.
    tracer
      .startSpan("traceloop-tools", {
        attributes: {
          "gen_ai.tool.definitions": JSON.stringify(TOOLS),
          "llm.request.functions.0.name": "lookup",
          "llm.request.functions.0.description": "Finds a record",
          "llm.request.functions.0.arguments": JSON.stringify({ ...TOOLS[1].parameters, authorization: "TOOLSECRET", endpoint: "https://h/TOOLSECRET?token=TOOLSECRET" }),
        },
      })
      .end();

    // Request headers as the Vercel AI SDK writes them: at the start, or later.
    tracer
      .startSpan("vercel", {
        attributes: { "ai.request.headers.authorization": "Bearer HEADERSECRET", "ai.request.headers.x-trace": "t1" },
      })
      .setAttribute("ai.request.headers.x-api-key", "HEADERSECRET")
      .setAttributes({ "ai.request.headers.Cookie": "HEADERSECRET", "ai.request.headers.user-agent": "ua" })
      .end();

    // Traceloop's LangChain handler passes undefined when it finds no model name.
    await Netra.startActiveSpan("unnamed-model-root", async () => {
      tracer.startSpan("unnamed-model").setAttributes({ "gen_ai.request.model": undefined }).end();
    });

    const failing = workflow(async function failing() {
      throw new Error("lookup failed");
    });
    await failing().catch(() => {});
  } finally {
    await server.close();
  }
}
