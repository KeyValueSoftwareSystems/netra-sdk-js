/** What scrubbing hides by name, through the real processors and the exporter's view of the span (C-15 to C-21). */
import { trace } from "@opentelemetry/api";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import OpenAI from "openai";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { SpanWrapper } from "../span-wrapper";
import { classifyName } from "../utils/secret-names";
import { NetraOpenAIInstrumentor } from "../instrumentation/openai";
import { ScrubbingSpanProcessor } from "./scrubbing-span-processor";
import { SerializationSpanProcessor } from "./serialization-span-processor";
import { SpanIOProcessor } from "./span-io-processor";

const HIDDEN = "[SCRUBBED]";
const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({
  spanProcessors: [new ScrubbingSpanProcessor(), new SerializationSpanProcessor(), new SpanIOProcessor(true), new SimpleSpanProcessor(exporter)],
});
const tracer = provider.getTracer("t");

beforeEach(() => exporter.reset());
afterAll(() => provider.shutdown());

/** The value as exported from each place it can be recorded. Values in JSON are parsed back. */
function record(name: string, value: unknown) {
  const span = tracer.startSpan("s", { attributes: { [name]: value as string } });
  span.addEvent("e", { [name]: value as string });
  span.setAttribute("other", "x");
  span.setAttribute(name, value as string);
  span.setAttribute("input", JSON.stringify({ nested: { [name]: value } }));
  span.setAttribute("output", JSON.stringify([{ role: "tool", content: JSON.stringify({ [name]: value }) }]));
  span.end();
  const { attributes, events } = exporter.getFinishedSpans()[0];
  return {
    attribute: attributes[name],
    event: events[0].attributes?.[name],
    input: JSON.parse(String(attributes.input)).nested[name],
    output: JSON.parse(JSON.parse(String(attributes.output))[0].content)[name],
  };
}
const everywhere = (value: unknown) => ({ attribute: value, event: value, input: value, output: value });

// C-AC16
describe("scrubbing by name", () => {
  it.each(["key", "token", "stripe_key", "ssh_key", "openai.key", "github_token", "accessToken", "dbPassword", "client_secret", "auth", "auth.sort_key", "passwords",
    "password1", "db.password2", "api_key1", "OPENAI_KEY2", "oauth", "oauth_verifier", "oauth2", "authcode", "passwordhash", "privatekeypem", "clientsecrets", "setcookie", "access_tokens2",
    "basicauth", "httpauth", "proxyauth", "userauth", "sessioncookie", "sessioncookies", "dbpwd", "proxyauthorization",
  ])(
    "hides the value of %s",
    (name) => expect(record(name, "abc")).toEqual(everywhere(HIDDEN)),
  );

  it.each([
    "author", "keyword", "sort_key", "next_page_token", "monkey", "netra.span.type",
    "primary_key", "answer_key", "db.row_key", "token_type", "code", "sig", "pass", "monkeys",
    "secretary", "sort_key1", "tokenizer", "authority", "userauthor", "authuser", "cookieconsent", "keyboard2",
  ])("keeps the value of %s", (name) => expect(record(name, "abc")).toEqual(everywhere("abc")));
});

// The upgrade note promises this: only a secret word at the start or in the middle of a longer word stopped counting.
it.each([
  "password", "passwd", "pwd", "secret", "key", "api_key", "auth", "authorization", "bearer", "credential", "private_key",
  "access_token", "refresh_token", "session_token", "x-api-key", "x-auth-token", "cookie", "set-cookie",
])("a name that ends in %s is hidden, joined to another word or not, as before this release", (word) => {
  for (const name of [word, `my${word}`, `my_${word}`, `my.${word}2`]) expect(classifyName(name), name).toBe("secret");
});

it.each([
  ["capital letters", "A".repeat(100_000)],
  ["digits before a letter", `${"1".repeat(100_000)}a`],
  ["capital and lower-case letters", "Ab".repeat(50_000)],
  ["separators", "_".repeat(100_000)],
  ["the word tokens", "tokens".repeat(16_000)],
])("a key of 100,000 characters with %s is handled quickly", (_label, key) => {
  classifyName(key.slice(0, 100)); // compiles the patterns
  const start = process.cpuUsage();
  classifyName(key);
  const { user, system } = process.cpuUsage(start);
  expect((user + system) / 1000).toBeLessThan(200);
});

// C-AC17
describe("token counts", () => {
  const COUNTS = ["gen_ai.usage.prompt_tokens", "gen_ai.usage.completion_tokens", "llm.usage.total_tokens", "gen_ai.request.max_tokens", "gen_ai.performance.time_to_first_token", "token_count", "llm.token_count.prompt", "time_per_output_token"];

  it.each(COUNTS)("a number is kept under %s, a string is hidden", (name) => {
    expect(record(name, 42)).toEqual(everywhere(42));
    exporter.reset();
    expect(record(name, "abc")).toEqual(everywhere(HIDDEN));
  });

  it("a number that looks like a phone number is kept, one as long as a card number is hidden", () => {
    expect(record("total_tokens", 1234567890)).toEqual(everywhere(1234567890));
    exporter.reset();
    expect(record("total_tokens", 4111111111111111)).toEqual(everywhere(HIDDEN));
  });

  it.each(["token", "otp_tokens", "access_tokens", "one_time_tokens", "secret.tokens", "sessionTokens"])("a number is hidden under %s", (name) => {
    expect(record(name, 482913)).toEqual(everywhere(HIDDEN));
  });

  it("the string abc is hidden under api_tokens", () => {
    expect(record("api_tokens", "abc")).toEqual(everywhere(HIDDEN));
  });

  it("an OpenAI call exports every count as a number", async () => {
    trace.setGlobalTracerProvider(provider);
    const instrumentor = new NetraOpenAIInstrumentor();
    await instrumentor.instrument({ tracerProvider: provider });
    const chunk = (delta: object, finish_reason: string | null, usage?: object) =>
      `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta, finish_reason }], usage })}\n\n`;
    const body = chunk({ content: "Hi" }, "stop", {
      prompt_tokens: 11, completion_tokens: 22, total_tokens: 33, prompt_tokens_details: { cached_tokens: 4 }, completion_tokens_details: { reasoning_tokens: 5 },
    });
    const client = new OpenAI({
      apiKey: "k", baseURL: "http://openai.test/v1",
      fetch: async () => new Response(`${body}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } }),
    });
    try {
      const stream = await client.chat.completions.create({ model: "m", max_tokens: 99, messages: [{ role: "user", content: "Hi" }], stream: true });
      for await (const _ of stream);
    } finally {
      await instrumentor.uninstrument();
      trace.disable();
    }
    const { attributes } = exporter.getFinishedSpans()[0];
    const counts = Object.entries(attributes).filter(([name]) => /tokens|time_to_first_token/.test(name));
    expect(Object.fromEntries(counts)).toMatchObject({
      "gen_ai.usage.prompt_tokens": 11, "gen_ai.usage.completion_tokens": 22, "llm.usage.total_tokens": 33, "gen_ai.request.max_tokens": 99,
    });
    for (const [name, value] of counts) expect(typeof value, name).toBe("number");
  });
});

// C-AC22
describe("lists under a secret name", () => {
  it.each([
    ["access_tokens", ["abc"], [HIDDEN]],
    ["api_key", ["abc", "def"], [HIDDEN, HIDDEN]],
    ["stripe_keys", ["abc"], [HIDDEN]],
    ["otp_tokens", [482913], [HIDDEN]],
  ])("each item of %s is hidden", (name, value, hidden) => {
    expect(record(name, value)).toEqual(everywhere(hidden));
  });

  it("items of a nested list are hidden", () => {
    const { attribute, input, output } = record("api_keys", [["abc"], ["def", null]]);
    // OpenTelemetry has no nested arrays, so as an attribute it is JSON.
    expect(JSON.parse(String(attribute))).toEqual([[HIDDEN], [HIDDEN, null]]);
    expect([input, output]).toEqual([[[HIDDEN], [HIDDEN, null]], [[HIDDEN], [HIDDEN, null]]]);
  });

  it("numbers under a count name are kept, everything else is hidden", () => {
    expect(record("total_tokens", [1, 2])).toEqual(everywhere([1, 2]));
    exporter.reset();
    const mixed = record("total_tokens", [1, "abc"]);
    expect(JSON.parse(String(mixed.attribute))).toEqual([1, HIDDEN]);
    // An event attribute holds one type only.
    expect(mixed.event).toEqual(["1", HIDDEN]);
    expect([mixed.input, mixed.output]).toEqual([[1, HIDDEN], [1, HIDDEN]]);
  });

  it("null stays null in JSON, and an object in a list is scrubbed by its own keys", () => {
    const { input } = record("api_keys", [null, { id: 7, secret: "abc", label: "main" }]);
    expect(input).toEqual([null, { id: 7, secret: HIDDEN, label: "main" }]);
    exporter.reset();
    expect(record("api_key", null).input).toBeNull();
  });
});

// C-AC18
describe("other places", () => {
  it("scrubs start attributes, events, exceptions, status and names", () => {
    const span = tracer.startSpan("user a@example.com", { attributes: { password: "hunter2" } });
    span.addEvent("mail b@example.com", { api_key: "hunter2" });
    span.recordException(new Error("c@example.com"));
    span.setStatus({ code: 2, message: "d@example.com" });
    span.updateName("user e@example.com");
    span.end();
    const { name, attributes, events, status } = exporter.getFinishedSpans()[0];
    expect(JSON.stringify([name, attributes, events, status])).not.toMatch(/example|hunter2/);
    expect(name).toBe(`user ${HIDDEN}`);
    expect(events[1].name).toBe("exception");
  });

  it("an event keeps the time passed as a Date, with and without attributes", () => {
    const time = new Date("2020-01-02T03:04:05.678Z");
    const span = tracer.startSpan("s");
    span.addEvent("bare", time);
    span.addEvent("full", { note: "x" }, time);
    span.end();
    const seconds = Math.floor(time.getTime() / 1000);
    expect(exporter.getFinishedSpans()[0].events.map((event) => event.time)).toEqual([[seconds, 678_000_000], [seconds, 678_000_000]]);
  });

  it("records [SCRUBBED] when scrubbing a name or status fails", () => {
    const replace = vi.spyOn(String.prototype, "replace").mockImplementation(() => {
      throw new Error("boom");
    });
    const span = tracer.startSpan("secret name");
    span.setStatus({ code: 2, message: "secret status" });
    span.setAttribute("note", "secret note");
    replace.mockRestore();
    span.end();
    const { name, status, attributes } = exporter.getFinishedSpans()[0];
    expect([name, status.message, attributes.note]).toEqual([HIDDEN, HIDDEN, HIDDEN]);
  });
});

// C-AC24
it("netra.usage keeps long units and costs and stays valid JSON, and a secret in another field is hidden", () => {
  const usage = [{ model: "gpt a@example.com", usage_type: "tokens", units_used: 1234567890123, cost_in_usd: 0.0012345678901, api_key: "hunter2", note: 4111111111111111 }];
  new SpanWrapper("usage", {}, "t", undefined, tracer).start().setUsage(usage as never).end();
  const recorded = String(exporter.getFinishedSpans()[0].attributes["netra.usage"]);
  expect(recorded).toContain("1234567890123");
  expect(recorded).toContain("0.0012345678901");
  expect(JSON.parse(recorded)).toEqual([
    { model: `gpt ${HIDDEN}`, usage_type: "tokens", units_used: 1234567890123, cost_in_usd: 0.0012345678901, api_key: HIDDEN, note: HIDDEN },
  ]);
});
