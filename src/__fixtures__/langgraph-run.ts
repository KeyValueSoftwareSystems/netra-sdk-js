/**
 * Fixture: an app that runs a LangGraph agent with a tool, through
 * `Netra.init()`. Arguments: the folder of the built SDK, `esm` or `cjs`, and
 * optionally the instruments to turn on. Prints one JSON line with the spans.
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const [built, format, instruments] = process.argv.slice(2);
const require = createRequire(import.meta.url);
const load = <T>(id: string): Promise<T> => (format === "cjs" ? Promise.resolve(require(id) as T) : (import(id) as Promise<T>));

const spans: Record<string, any>[] = [];
// Without an endpoint, Netra prints the spans to the console, after all filtering.
console.dir = (span: Record<string, any>) => void spans.push(span);

const { Netra } = await load<typeof import("../index")>(
  format === "cjs" ? `${built}/index.cjs` : pathToFileURL(`${built}/index.js`).href,
);
await Netra.init({
  registerShutdownHooks: false,
  disableBatch: true,
  ...(instruments && { instruments: new Set(instruments.split(",")) as never }),
});

const { MessagesAnnotation, START, END, StateGraph } =
  await load<typeof import("@langchain/langgraph")>("@langchain/langgraph");
const { ToolNode } = await load<typeof import("@langchain/langgraph/prebuilt")>("@langchain/langgraph/prebuilt");
const { AIMessage } = await load<typeof import("@langchain/core/messages")>("@langchain/core/messages");
const { tool } = await load<typeof import("@langchain/core/tools")>("@langchain/core/tools");
const { BaseChatModel } = await load<typeof import("@langchain/core/language_models/chat_models")>(
  "@langchain/core/language_models/chat_models",
);

class FakeModel extends BaseChatModel {
  _llmType() {
    return "fake";
  }
  async _generate() {
    const call = (id: string, name: string) => ({ id, name, args: { name: "xylophone" } });
    const message = new AIMessage({ content: "", tool_calls: [call("1", "lookup"), call("2", "broken")] });
    return {
      generations: [{ text: "", message }],
      llmOutput: { model_name: "fake-model", tokenUsage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 } },
    };
  }
}
const model = new FakeModel({});
const schema = {
  type: "object" as const,
  properties: { name: { type: "string" as const } },
  required: ["name"],
};
const lookup = tool(async () => "found", { name: "lookup", description: "Finds a record", schema });
const broken = tool(
  async (): Promise<string> => {
    throw new Error("no record");
  },
  { name: "broken", description: "Fails", schema },
);

await Netra.startActiveSpan("root", async () => {
  await new StateGraph(MessagesAnnotation)
    .addNode("model", async (state, config) => ({ messages: [await model.invoke(state.messages, config)] }))
    .addNode("tools", new ToolNode([lookup, broken]))
    .addEdge(START, "model")
    .addEdge("model", "tools")
    .addEdge("tools", END)
    .compile()
    .invoke({ messages: [{ role: "user", content: "hi" }] });
});
await lookup.invoke({ name: "xylophone" });
await Netra.shutdown();
const result = JSON.stringify(spans.map(({ name, attributes, events, status }) => ({ name, attributes, events, status })));
// Exit only once it is written: a pipe takes 8 KB at a time.
process.stdout.write(`RESULT ${result}\n`, () => process.exit(0));
