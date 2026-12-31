# Netra SDK for TypeScript/JavaScript

🚀 **Netra SDK** is a comprehensive TypeScript/JavaScript library for AI application observability that provides OpenTelemetry-based monitoring and tracing for LLM applications. It enables easy instrumentation, session tracking, and analysis for AI systems.

## ✨ Key Features

- 🔍 **Comprehensive AI Observability**: Monitor LLM calls, vector database operations, and HTTP requests
- 📊 **OpenTelemetry Integration**: Industry-standard tracing and metrics built on top of Traceloop
- 🎯 **Decorator Support**: Easy instrumentation with `@workflow`, `@agent`, and `@task` decorators
- 🔧 **Multi-Provider Support**: Works with OpenAI, Google GenAI, Mistral, Anthropic, and more
- 📈 **Session Management**: Track user sessions and custom attributes
- 🌐 **Automatic Instrumentation**: Zero-code instrumentation for popular frameworks and libraries
- ⚡ **Opt-in Read Caching**: In-memory TTL caching for read-heavy SDK calls (`getPrompt`, `getModelPricing`)

## 📦 Installation

Install the SDK via npm:

```bash
npm install netra-sdk
```

## 🚀 Quick Start

### Set the Endpoint and API Key

Set these before you call `Netra.init()`, wherever your app runs (your shell, Docker containers, CI jobs). Without `NETRA_OTLP_ENDPOINT`, the SDK prints spans to the console instead of sending them to Netra, and your dashboard stays empty.

```bash
# US region
export NETRA_OTLP_ENDPOINT="https://api.getnetra.ai/telemetry"
# EU region: export NETRA_OTLP_ENDPOINT="https://api.eu.getnetra.ai/telemetry"
export NETRA_API_KEY="your-api-key-here"
```

### Basic Setup

Initialize the Netra SDK at the start of your application (entry point). The `init()` method is async and waits for all instrumentations to be ready before returning:

```typescript
import { Netra, NetraInstruments } from "netra-sdk";

await Netra.init({
  appName: "my-ai-app",
  headers: `x-api-key=${process.env.NETRA_API_KEY}`,
  environment: "production",
  // Optional: Select specific instruments
  instruments: new Set([NetraInstruments.OPENAI, NetraInstruments.LANGCHAIN]),
});
```

> **Note**: Always `await` the `init()` call to ensure all instrumentations (like OpenAI, Anthropic, LangGraph) are fully patched before your application starts using them. This is especially important in frameworks like NestJS where modules are loaded after initialization.

#### Shutdown

By default, `init()` flushes pending spans (for up to 5 seconds) when the process receives `SIGINT`/`SIGTERM`, crashes, or exits naturally. If your app handles these events itself, it stays in control; otherwise Node's default behaviour applies after the flush. To manage shutdown yourself, opt out and call `Netra.shutdown()`:

```typescript
await Netra.init({ appName: "my-ai-app", registerShutdownHooks: false });

process.on("SIGTERM", async () => {
  await new Promise((resolve) => server.close(resolve));
  await Netra.shutdown(); // flush pending spans
  process.exit(0);
});
```

`Netra.shutdown()` is safe to call more than once or from several places at the same time.

> **Notes**
> - If your app has its own `uncaughtException` handler, the SDK leaves crashes to it and does not flush; call `Netra.shutdown()` there before exiting.
> - If a library keeps a permanent signal listener (e.g. via `signal-exit`), `SIGTERM` may not stop the process. Use `registerShutdownHooks: false` and call `Netra.shutdown()` yourself.
> - With `registerShutdownHooks: false`, a running simulation still listens for these events briefly so an interrupted run is marked `failed`.

## 🎯 Decorators

Use decorators to automatically trace your functions and classes. 

> **Note**: You must enable `experimentalDecorators` in your `tsconfig.json`.

```json
{
  "compilerOptions": {
    "experimentalDecorators": true
  }
}
```

### Usage

```typescript
import { agent, task, workflow } from "netra-sdk";

@agent
class SupportAgent {
  @task
  async handleRequest(query: string) {
    return await this.process(query);
  }

  @task({ name: "process-query" })
  async process(query: string) {
    // ... logic ...
  }
}

@workflow
async function mainWorkflow(input: any) {
    await new SupportAgent().handleRequest(input);
}
```

## 🔍 Supported Instrumentations

The SDK supports automatic instrumentation for various providers and frameworks:

### 🤖 LLM Providers
- OpenAI
- Anthropic Claude
- Google Gemini (Vertex AI & AI Studio)
- Mistral AI
- Groq
- Together AI
- TypeSafe (Jev) - `systemOne` calls via the `@typesafe-ai/sdk` client
- Ollama
- Bedrock (AWS)

### 🛠 AI Frameworks
- LangChain
- LangGraph
- LlamaIndex

### 💾 Vector Databases
- Pinecone
- Qdrant
- ChromaDB
- Weaviate

### 🌐 HTTP & Web
- Express
- Fastify
- NestJS
- HTTP / HTTPS / Fetch

### 🗄️ Databases
- Prisma
- TypeORM
- MongoDB
- Postgres / MySQL / Redis

To configure specific instruments, use `NetraInstruments`:

```typescript
import { Netra, NetraInstruments } from "netra-sdk";

await Netra.init({
    instruments: new Set([
        NetraInstruments.OPENAI,
        NetraInstruments.EXPRESS
    ])
});
```

## 📊 Context and Event Logging

Track user sessions and add custom context to your traces.

```typescript
import { Netra } from "netra-sdk";

// Set identity for the rest of the current request
Netra.setUserId("user-123");
Netra.setSessionId("session-abc");
Netra.setTenantId("tenant-xyz");

// Or set identity for one block of work
await Netra.withSession({ userId: "user-123", sessionId: "session-abc" }, async () => {
    // everything traced in here is recorded for user-123 / session-abc
});

// Add Custom Attributes
Netra.setCustomAttributes("customer_tier", "premium");
Netra.setCustomAttributes("region", "us-east");

// Record Custom Events
Netra.setCustomEvent("user_feedback", {
    rating: 5,
    comment: "Great response!",
    category: "positive"
});
```

Call these after `Netra.init()`.

**In a web server**, call the setters while handling a request, for example in middleware or at the start of the route handler. The values apply to every span started later in that request, wherever you set them: in middleware, an awaited helper, a NestJS guard or a traced function. Values set at startup do not apply to requests. Parallel branches of one request share the values, so use `Netra.withSession()` for a branch that needs its own user.

This needs the HTTP instrument with `@opentelemetry/instrumentation-http` installed. **Without it, a user set in one request can be recorded on other requests** (seen on Node 20 and 22). In that case, add `app.use(netraExpressMiddleware())` before your own middleware, or wrap the handling of each request in `Netra.withSession()`.

**In background jobs, queue workers or scripts**, use `Netra.withSession()` for each job, so every job is recorded under its own user and session:

```typescript
for (const job of jobs) {
    await Netra.withSession({ userId: job.userId, sessionId: job.sessionId }, () => handle(job));
}

// Jobs running at the same time
await Promise.all(jobs.map((job) => Netra.withSession({ userId: job.userId }, () => handle(job))));
```

In `Netra.withSession()`, a field you leave out keeps the outer value, and `""` means no value. Setters called inside the callback don't affect the code outside it. `Netra.clearSession()` removes all three values from the current request or callback.

Outside a request and `Netra.withSession()`, a setter applies only to the current async flow, and a value set inside an awaited helper is lost when the helper returns. Work that outlives a request, such as a timer started while handling it, keeps that request's values, so wrap it in `Netra.withSession()` too.

If your app sets up its own OpenTelemetry context manager, use `Netra.withSession()` everywhere.

### Sharing sessions across your services

By default, the user, session and tenant are recorded only in the service that sets them. If one request passes through several of your services and you want them all recorded under the same session, turn on sharing with two environment variables.

| Variable | Set it on | What it does |
|---|---|---|
| `NETRA_PROPAGATE_BAGGAGE_HOSTS` | the service making the call | Comma-separated hosts that should receive the user, session and tenant, for example `orders.internal,corp.net`. Use host names only, without a scheme or port. Subdomains are included. Covers calls made with `http`, `https` and `fetch`, and needs the HTTP instrument enabled with `@opentelemetry/instrumentation-http` installed (plus `@opentelemetry/instrumentation-undici` for `fetch`). |
| `NETRA_TRUST_INBOUND_BAGGAGE=true` | the service receiving the call | Records requests under the user, session and tenant sent by the calling service. Only turn this on for internal services that the public can't call directly. |

If calls go through a proxy and your app sends the whole URL to the proxy itself, list the proxy's host. With Node's own `NODE_USE_ENV_PROXY`, list the target host as usual.

Set both, or the session breaks at the second service. Values that the receiving service sets itself win over the caller's. The Python SDK uses the same variables, so Python and TypeScript services can share a session.

If your app registers its own OpenTelemetry propagator, do it before `Netra.init()`. Netra then wraps it and keeps its headers working. The wrapped propagator must support the `baggage` header to share a session.

## 🔒 Turning content tracing off

With `Netra.init({ traceContent: false })` or `NETRA_TRACE_CONTENT=false`, Netra records how your app runs without what was said or stored:

| Not recorded | Still recorded |
|---|---|
| Prompts, replies, instructions, reasoning text | Model, token counts, cost, timings, finish reasons, ids |
| Inputs and outputs of decorated functions, LangGraph graphs and nodes | Function, agent, graph and tool names |
| Tool-call arguments and results, MCP data, OpenAI Agents custom span data | Tool definitions, with credentials hidden (except those of Together AI and the Vercel AI SDK), and stop sequences |
| Values passed to `setInput`, `setOutput`, `setRootInput`, `setRootOutput`, `addConversation`, `setPrompt`, `setNegativePrompt` | Custom attributes and custom events, unless they use a key the SDK reserves for content |
| SQL text and SQL parameters | Database system, name, operation and row count |
| URL query strings | HTTP method, status, host and path. **Private values in the path are still sent** |
| | Request headers that the Vercel AI SDK records, with credentials hidden. **Private values in other headers are still sent** |
| Vector database query vectors, filters, documents, metadata and result values | Table name, namespace, counts, `top_k`, ids and scores |
| OpenAI Agents `error.data` | Error messages and stack traces. **An error that quotes user data, SQL or a full URL still sends it** |
| | The metadata your application attaches to an OpenAI Agents run (`netra.agents.metadata`) |

- **Evaluations and simulations** always send a task's output to Netra, because that is their purpose.
- **Other exporters:** if your app adds its own OpenTelemetry exporter before `Netra.init()`, that exporter may still receive content. Netra warns once when it finds one.

With content tracing on or off, credentials in tool definitions and in the Vercel AI SDK's recorded request headers become `[REDACTED]`, and `user:pass@` and secret parameters in URLs (such as `api_key`, `token`, `code` and `sig`) become `REDACTED`.

## 🔄 Custom Span Tracking

You can manually track spans for fine-grained observability using `startSpan`.

```typescript
import { Netra, SpanType } from "netra-sdk";

async function generateContent(prompt: string) {
  // Start a span
  const span = Netra.startSpan("generate-content", { 
      asType: SpanType.GENERATION,
      attributes: { model: "gpt-4" }
  });

  span.setPrompt(prompt);
  span.setLlmSystem("openai");

  try {
    // ... perform operation ...
    const result = "AI Generated Content";
    
    span.setSuccess();
    return result;
  } catch (error) {
    span.setError(error.message);
    throw error;
  } finally {
    // Always end the span!
    span.end();
  }
}
```

## 📝 Prompts API

Fetch prompt versions from Prompt Studio via `Netra.prompts.getPrompt()`. Caching is **opt-in per call** — omit `useCache` (or set it to `false`) to always hit the API.

Default TTL is **60 seconds** (`PROMPT_CACHE_TTL_SECONDS`). Override TTL for a single call with `cacheTtl`.

```typescript
import { Netra } from "netra-sdk";

await Netra.init({
  appName: "my-ai-app",
});

// Always fetches from the API (default)
const prompt = await Netra.prompts.getPrompt({ name: "my-prompt" });

// Cached for 60s (default TTL)
const cached = await Netra.prompts.getPrompt({
  name: "my-prompt",
  useCache: true,
});

// Cached for 30s for this call only
const shortLived = await Netra.prompts.getPrompt({
  name: "my-prompt",
  label: "production", // default label when omitted
  useCache: true,
  cacheTtl: 30,
});
```

> **Note**: Cached prompts may be stale for up to the TTL after dashboard edits. Use `useCache: false` when you need the latest version immediately. `Netra.shutdown()` clears in-memory caches.

## 💰 Models API

Fetch model pricing via `Netra.models.getModelPricing()`. Caching is **opt-in per call** — omit `useCache` (or set it to `false`) to always hit the API.

Default TTL is **300 seconds** (`MODEL_PRICING_CACHE_TTL_SECONDS`). Override TTL for a single call with `cacheTtl`.

```typescript
import { Netra } from "netra-sdk";

await Netra.init({
  appName: "my-ai-app",
});

// Always fetches from the API (default)
const pricing = await Netra.models.getModelPricing();

// Optional name filter
const gptPricing = await Netra.models.getModelPricing({ name: "gpt-4o" });

// Cached for 300s (default TTL)
const cached = await Netra.models.getModelPricing({
  useCache: true,
});

// Cached for 60s for this call only
const shortLived = await Netra.models.getModelPricing({
  name: "gpt-4o",
  useCache: true,
  cacheTtl: 60,
});
```

> **Note**: Cached pricing may be stale for up to the TTL after dashboard edits. Use `useCache: false` when you need the latest values immediately. `Netra.shutdown()` clears in-memory caches.

## 🎭 Simulations

`Netra.simulation.runSimulation()` plays the scenarios of a dataset against your agent. A conversation that has not stopped after `maxTurns` turns (default: 50) fails:

```typescript
const result = await Netra.simulation.runSimulation({
  name: "Refund flow",
  datasetId: "dataset-id",
  task: new MyAgentTask(), // extends BaseTask
  maxTurns: 100,
});
```

A lower turn limit set in the scenario still applies.

Attachments are downloaded only over `https` and from public addresses. To allow a host that uses `http` or a private address, list it in `NETRA_SIMULATION_ALLOWED_FILE_HOSTS`. The host in `NETRA_OTLP_ENDPOINT` is always allowed.

Simulation calls and downloads use the proxy in `HTTP_PROXY` and `HTTPS_PROXY`, but not the settings of your app's global `axios`. A name that local DNS can't resolve is passed to the proxy, which resolves it. If the proxy resolves a name to a different address than local DNS does, the SDK can't check that address, so block internal addresses in the proxy as well.

## 🔧 Environment Variables

You can configure the SDK using environment variables:

| Variable | Description |
|----------|-------------|
| `NETRA_OTLP_ENDPOINT` | Netra endpoint: `https://api.getnetra.ai/telemetry` (US) or `https://api.eu.getnetra.ai/telemetry` (EU). Required to send traces to Netra; falls back to `OTEL_EXPORTER_OTLP_ENDPOINT`, and if neither is set, spans are printed to the console |
| `NETRA_API_KEY` | API Key for Netra Platform. Sent to the endpoint in `NETRA_OTLP_ENDPOINT`. An endpoint that comes only from `OTEL_EXPORTER_OTLP_ENDPOINT` gets it only if it is a Netra host (`getnetra.ai` or a subdomain) |
| `NETRA_APP_NAME` | Name of your application |
| `NETRA_ENV` | Environment (e.g., prod, dev) |
| `NETRA_TRACE_CONTENT` | Record prompts, replies, SQL and other content (default: true). See [Turning content tracing off](#-turning-content-tracing-off) |
| `NETRA_PROPAGATE_BAGGAGE_HOSTS` | Your internal hosts that should receive the user, session and tenant (default: none) |
| `NETRA_TRUST_INBOUND_BAGGAGE` | Use the user, session and tenant sent by your other services (default: false) |
| `NETRA_TRACE_DB_PARAMETERS` | Record database query parameter values on TypeORM spans (default: false). Takes effect only while content capture is on; otherwise only the parameter count is recorded |
| `OTEL_EXPORTER_OTLP_TRACES_TIMEOUT` | Time limit in ms for sending one batch of spans, retries included (default: 10000; falls back to `OTEL_EXPORTER_OTLP_TIMEOUT`) |
| `NETRA_SIMULATION_ALLOWED_FILE_HOSTS` | Comma-separated hosts from which simulation attachments may be downloaded over `http` or from a private address. Each entry is a hostname or IP address, without scheme or port. Subdomains are included (default: empty) |
| `NETRA_SIMULATION_MAX_FILE_BYTES` | Largest simulation attachment, in bytes (default: 52428800, which is 50 MiB) |
| `NETRA_SIMULATION_FILE_DOWNLOAD_TIMEOUT` | Time limit for downloading one simulation attachment, in seconds (default: 30) |
| `NETRA_SIMULATION_TIMEOUT` | Time limit for one simulation API call, in seconds (default: 10) |
| `NETRA_EVALUATION_TIMEOUT` | Time limit for one evaluation API call, in seconds (default: 10, and 60 for `getDataset`) |

## 🔭 Apps With Their Own OpenTelemetry Setup

If your app registers its own `TracerProvider` before `Netra.init()`, Netra uses it: it adds its span processors, and then its exporter, so your spans also go to Netra. Remove any exporter you added yourself to send them there.

- **Your own spans change.** They get Netra's attributes, content rules and scrubbing, in your app's other exporters as well.
- **Your resource and sampler stay.** `appName` and `resourceAttributes` have no effect.
- **Shutdown.** `Netra.shutdown()` flushes the provider and does not shut it down.
- **Unsupported providers.** If Netra can't add span processors to the provider, it prints a warning and receives no spans.

## 🧹 Scrubbing

`Netra.init({ enableScrubbing: true })` replaces emails, phone and card numbers, keys and similar values with `[SCRUBBED]`, in attributes, events, status messages and span names. It also hides every value whose name says that it is secret, such as `stripe_key`, `accessToken` or `db.password`, and each item of a list under such a name. An ordinary list called `keys` is hidden too. Token counts such as `max_tokens` are kept.

An object under a secret name is scrubbed by its own keys: in `{"password": {"value": "abc"}}`, `abc` stays visible.

## 🔒 Security Notes

**Pin patched OpenTelemetry packages in your app.** `@traceloop/node-server-sdk` (a dependency of this SDK) still depends on `@opentelemetry/sdk-node` 0.203, which brings in OpenTelemetry packages with published advisories. npm does not apply a library's own `overrides` to your install, so add them to your application's `package.json`:

```json
{
  "overrides": {
    "@opentelemetry/sdk-node": "^0.222.0",
    "@opentelemetry/core": "^2.11.0",
    "@opentelemetry/propagator-jaeger": "^2.11.0",
    "@opentelemetry/exporter-prometheus": "^0.222.0"
  }
}
```

**OpenAI Agents native tracing.** By default (`netra-strict`), Netra replaces the Agents SDK's trace processors so traces are not also sent to OpenAI. Processors your app adds with `addTraceProcessor()` before `Netra.init()` are replaced too; add them after `Netra.init()`, or set `NATIVE_TRACING_MODE=netra` or `both` to keep them.

## 🤝 License

Apache-2.0
