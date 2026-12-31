# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Upgrading

- **The Netra key is no longer sent to an endpoint set only with `OTEL_EXPORTER_OTLP_ENDPOINT`, unless it is a `getnetra.ai` host.** Self-hosted Netra: set `NETRA_OTLP_ENDPOINT`. Otherwise traces and API calls are rejected.
- **Simulated conversations stop after 50 turns.** Before, there was no limit. A scenario that needs more must pass `maxTurns` to `Netra.simulation.runSimulation()`.
- **SQL parameter values are no longer recorded.** Set `NETRA_TRACE_DB_PARAMETERS=true` to keep them.
- **Attachments on a private address or plain `http` are refused.** List the host in `NETRA_SIMULATION_ALLOWED_FILE_HOSTS`. The host in `NETRA_OTLP_ENDPOINT` is always allowed.
- **If your app has its own OpenTelemetry provider, its spans now also go to Netra.** Remove any exporter you added yourself to send them there, or they are sent twice.
- **Streams stopped early are marked cancelled instead of successful.** Their span has no status and `netra.entity.cancelled` set to `true`.
- **Scrubbing hides more places and uses a new name rule.** Events, status messages and span names are scrubbed too, and token counts stay visible. Some attributes that were hidden are now recorded: names in which a secret word is only the start or middle of a longer word, such as `keyword`, `author`, `keyid` and `authuser`, ordinary words such as `hotkey`, and names such as `sort_key`, `page_token`, `primary_key`, `foreign_key`, `object_key`, `row_key` and `answer_key`. If you keep a secret under such a name, rename it, for example to `user_auth`.
- **Scrubbing hides lists under secret names.** Any list called `keys` is hidden too.
- **A traced function that returns a query builder gets it back untouched**, and its span has no output. Before, the SDK ran the query early.
- **`safeStringify(value)` now cuts long results.** Without `maxLength`, the exported `safeStringify` returns at most twice `NETRA_SPAN_ATTRIBUTE_MAX_SIZE`, which is 60,000 characters by default. Before, it had no limit. Pass a larger `maxLength` to raise the limit, or `Infinity` for none.
- **Time limits now include receiving the data.** Before, they ended when the response started. If large responses or files need longer on your network, raise the limit: `NETRA_EVALUATION_TIMEOUT` for evaluation calls (default: 10 s, and 60 s for `getDataset`), `NETRA_SIMULATION_TIMEOUT` for simulation calls (default: 10 s) and `NETRA_SIMULATION_FILE_DOWNLOAD_TIMEOUT` for each attachment (default: 30 s). All three are in seconds.
- **Simulations no longer use your app's axios settings.** Default headers, interceptors, agents and a proxy set on the global `axios` don't apply to simulation calls and attachment downloads. For a proxy, set `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY`. For a private certificate authority, set `NODE_EXTRA_CA_CERTS`.
- **Identity crosses services only by opt-in on both sides.** The calling service must list the receiver in `NETRA_PROPAGATE_BAGGAGE_HOSTS`, and the receiving service must set `NETRA_TRUST_INBOUND_BAGGAGE=true`. Until both are set, the session breaks at the second service. Older versions ignore both variables, so set them before upgrading.
- **A tenant or user set once at startup no longer applies to every request.** Set it in middleware, for each request. There is no automatic fallback, because a process-wide value is what recorded requests under the wrong customer.
- **In jobs, workers and scripts, wrap each job in `Netra.withSession()`.** Otherwise jobs that run in parallel can pick up each other's identity. The same goes for requests when HTTP tracing is off: without `netraExpressMiddleware()`, a user set in one request can be recorded on others, so add the middleware or wrap each request in `Netra.withSession()`.
- **A value set anywhere in a request now applies to the rest of that request**, also when it is set inside an awaited helper or a traced function. Parallel branches of one request share it. Use `withSession` for a branch with its own user.
- **`traceContent: false` removes more**: SQL, URL query strings, vector database content, `setPrompt` / `setNegativePrompt`, and anything passed to `setInput`, `setOutput`, `setRootInput`, `setRootOutput` or `addConversation`.
- **Secrets in recorded URLs are replaced with `REDACTED`**, with content on or off.
- **LangGraph tool spans are named after the tool.** Most were called `execute_tool DynamicStructuredTool`, or `custom.tool`. Update `blockedSpans` patterns that match the old name.
- **Call the identity setters after `Netra.init()`.** `setSessionId`, `setUserId` and `setTenantId` called before `Netra.init()` now apply only to the current span, and Netra prints a one-time warning.
- **Set `NETRA_TRACE_CONTENT=true` if you use `SpanIOProcessor` or `FilteringSpanExporter` without `Netra.init()`.** On your own OpenTelemetry provider, with no content setting, these classes now remove content.
- **Baggage named `session_id`, `user_id`, `tenant_id`, `custom_keys` or `custom.*`** is now treated as Netra identity: it is sent only to hosts in `NETRA_PROPAGATE_BAGGAGE_HOSTS`, and the values sent by a calling service are used only with `NETRA_TRUST_INBOUND_BAGGAGE=true`. `custom.<key>` entries listed in `custom_keys` are still recorded as `netra.custom.<key>`. Other baggage is passed on unchanged.

### Added

- **`Netra.withSession()`**: Runs a callback with the given user, session and tenant. Everything traced inside it is recorded under those values.
- **`Netra.clearSession()`**: Clears the user, session and tenant for the current request or `Netra.withSession()` callback.
- **Warning About Other Exporters**: With `traceContent: false`, Netra warns once if your app added its own OpenTelemetry exporter before `Netra.init()`, because that exporter may still receive content.
- **`NETRA_PROPAGATE_BAGGAGE_HOSTS`**: Comma-separated hosts, and their subdomains, that receive the user, session and tenant on calls made with `http`, `https` and `fetch`. Requires the HTTP instrument; Netra warns at startup if it is set while HTTP tracing is off.
- **`NETRA_TRUST_INBOUND_BAGGAGE`**: Records requests under the user, session and tenant sent by the calling service. Only turn this on for internal services that the public can't call directly.
- **`maxTurns` for Simulations**: `Netra.simulation.runSimulation({ maxTurns })` sets the most turns one conversation may take (default: 50). A conversation that passes it fails, and the `after` hooks still run. A value that is not a positive whole number logs an error and returns `null` before a run is created.
- **Attachment Settings**: `NETRA_SIMULATION_ALLOWED_FILE_HOSTS` lists the hosts from which attachments may be downloaded over `http` or from a private address. `NETRA_SIMULATION_MAX_FILE_BYTES` sets the largest attachment (default: 50 MiB).

### Removed

- **Breaking: Indexed `gen_ai.prompt.N.*` / `gen_ai.completion.N.*` Attributes**: Each span carries its conversation only as JSON arrays of `{role, content}` messages in `input` and `output`. The indexed attributes (and `gen_ai.response.completion.N.*` for tool calls) are no longer exported, including ones written by third-party instrumentations such as Traceloop's: their fields are folded into the lists when the span ends. Evaluator mappings and dashboards that read them must read the span's `input` / `output` instead, for example `metadata."gen_ai.completion.0.content"` becomes `output[0].content` and `metadata."gen_ai.prompt.1.content"` becomes `input[1].content`. Requires a Netra platform release that reads span `input`/`output`.

### Changed

- **Long Conversations Stay Valid JSON**: When `input`/`output` exceed `NETRA_SPAN_ATTRIBUTE_MAX_SIZE`, long contents are shortened and marked `__truncated__`, every message keeping its place, so a long system prompt no longer pushes the user message out of the list. When that isn't enough, the oldest messages are dropped.
- **One Shape for Tool Calls**: A tool call is recorded as an assistant entry whose `content` is `{"name", "arguments"}`, and a tool result as a `tool` entry; both carry the call id as `tool_call_id` when there is one. Exceptions: `@google/genai` requests record earlier function calls and responses in `contents` as JSON text inside the message, and `@google/generative-ai` requests record only the text parts of earlier turns. Before, tool calls in `output` were `tool` entries without the id, assistant tool-call messages in a Chat Completions request were dropped, and Anthropic tool results held `{tool_use_id, content, is_error}`. A Chat Completions choice's `finish_reason` is recorded on its last entry.
- **Mistral Inline Images and Documents**: Base64 images and documents in Mistral message chunks are recorded as `[image]` / `[file]`, as on OpenAI decision spans.
- **Requests From Other Services Are Their Own Root**: When a request arrives from another traced service, its first span here is now the root of that request. `setRootInput`, `setRootOutput` and the LLM-call marker now work for these requests, and two requests arriving on the same trace each keep their own root.
- **Content Tracing Off Covers Every Integration**: With `traceContent: false`, prompts, completions, tool arguments and results, and function inputs and outputs are kept out of traces for every integration, including LangGraph, OpenAI Agents and Vercel AI SDK telemetry. So are SQL, URL query strings, vector database filters, documents and metadata, content in span events, and the `data` of an OpenAI Agents error. Tool definitions are still recorded, with their credentials hidden. See "Turning content tracing off" in the README.
- **No Prompt Requests to Traceloop**: The SDK no longer fetches prompts from Traceloop's prompt registry. Use `Netra.prompts.getPrompt()` for prompts.
- **An Existing Propagator Is Kept**: If your app registers an OpenTelemetry propagator before `Netra.init()`, Netra now wraps it, so its headers keep working and Netra's identity rules apply too. Before, Netra's own propagator was not installed in that case.
- **Dependencies**: `p-limit` is no longer a dependency.
- **Database Query Parameters Are Opt-In**: TypeORM spans no longer record query parameter values such as emails and reset tokens. They record `db.statement.parameters.count` instead. Set `NETRA_TRACE_DB_PARAMETERS=true` to record the values; it takes effect only while content capture is on (JS-SEC-016).
- **The API Key Only Goes to Netra**: Whether an endpoint belongs to Netra is now decided by its host (`getnetra.ai` and its subdomains), not by `getnetra` appearing anywhere in the URL. When the endpoint comes only from `OTEL_EXPORTER_OTLP_ENDPOINT` and is not a Netra host, `NETRA_API_KEY` is no longer sent to it, by the span exporter or the API clients, and a warning says so. Any host in `NETRA_OTLP_ENDPOINT`, such as a self-hosted Netra, receives the key both as `x-api-key` and as `Authorization: Bearer`. A header your app sets itself is never replaced (JS-SEC-006).
- **No Secrets or Shared Settings in `process.env`**: `Netra.init()` no longer copies the API key, the export headers or the endpoint into `TRACELOOP_API_KEY`, `TRACELOOP_HEADERS` and `TRACELOOP_BASE_URL`, which every child process inherited, and no longer overwrites `TRACELOOP_TRACE_CONTENT`. `OTEL_RESOURCE_ATTRIBUTES` is set only while the tracer starts and is then restored. The `headers` object passed to `Netra.init()` is no longer modified (JS-SEC-007, JS-SEC-022).
- **Clean Keys and Headers**: Spaces and line breaks around `NETRA_API_KEY` and around header names and values are removed. A key or header that still contains a line break is not used, and a message names it without its value. Before, every export failed.
- **Span Uploads Are Bounded and Retried**: Sending a batch has a time limit of 10 s, retries included and waiting excluded, set with `OTEL_EXPORTER_OTLP_TRACES_TIMEOUT` or `OTEL_EXPORTER_OTLP_TIMEOUT`. Connection errors, timeouts, 408, 429 and 502/503/504 are retried up to 5 times with jittered backoff, honouring `Retry-After`. At most 16 uploads run at once; further batches wait in a queue of up to 1,024 and are dropped only when it is full. Lost batches give at most one warning in 10 s, with the number of spans lost since the last one, and `Netra.shutdown()` reports the rest. Only the first 64 KiB of an error response is read (JS-MEM-002, JS-PERF-006).
- **Only `QUOTA_EXCEEDED` Pauses Uploads**: The 15-minute export pause now starts only when the backend reports exhausted quota (`errorCode: "QUOTA_EXCEEDED"`, or a "usage quota exceeded" message). An ordinary 429 rate limit is retried instead. Trace ids remembered during a pause now expire after 30 minutes, at most 10,000 are kept, and they are cleared on shutdown (JS-MEM-004).
- **Faster Startup**: The Traceloop SDK and its dependency tree now load on `Netra.init()` instead of when `netra-sdk` is imported. An app bundled into one ES module file must `await Netra.init()` before it starts spans or calls `Netra.shutdown()`, because Traceloop is loaded asynchronously there. If Traceloop can't be loaded, `Netra.init()` logs an error and the app runs without tracing. Loading the package took about 610 ms and now takes about 140 ms (JS-PERF-007).
- **Nothing Global Until `Netra.init()`**: Importing the SDK no longer registers a global propagator. Netra's propagator is registered when tracing starts (JS-SEC-011).
- **An App's Own Provider Is Used**: If your app registers a `TracerProvider` before `Netra.init()`, Netra adds its span processors and its exporter to it, so your spans reach Netra. They also get Netra's attributes, content rules and scrubbing in your app's other exporters. Your resource and sampler stay as they are, so `appName` and `resourceAttributes` have no effect. `Netra.shutdown()` flushes the provider and does not shut it down. If the provider can't take span processors, Netra prints a warning and receives no spans.
- **Lazy Query Builders Are Not Run Early**: A traced function that returns an object with a `then` method that is not a running promise, such as a Knex, Prisma or Mongoose query builder, gets it back untouched; the SDK no longer calls `then()`, which ran the query early and outside the caller's transaction. Such spans end without an output (JS-SEC-010).
- **Promises Keep Their Class**: A traced function that returns the promise of another library, such as Bluebird, returns a promise of that library, and a rejection is recorded as an error. A rejection your app doesn't handle is still reported as unhandled. A page promise of the OpenAI SDK can still be both awaited and iterated.
- **Streams Stopped Early Are Cancelled**: When the app breaks out of a stream, cancels or aborts it, or drops it unread, its span has no status and `netra.entity.cancelled` set to `true`, as in Python. A stream stopped after its finish reason arrived is still a success. This applies to OpenAI, Groq, Mistral, Anthropic, Google, LangGraph and streams returned by traced functions. What was received is recorded in every case, also after an error. When the app reads a stream in a way Netra can't follow, the span has neither a status nor the marker. A LangGraph stream that fails now has the `ERROR` status.
- **Scrubbing Covers More**: With `enableScrubbing`, attributes passed when a span starts, span events (including recorded exceptions), status messages and span names are scrubbed too. The email pattern no longer backtracks on crafted input or long base64 and hex values, which could block the app (JS-SEC-009, JS-SEC-021).
- **One Rule for Secret Names**: Attributes and keys inside JSON are hidden by the same rule: a name is secret when one of its parts is or ends in `key`, `token`, `secret` or `password`, or is a word such as `auth`, `cookie`, `credentials` or `jwt`. Parts are split at separators and camelCase, so `stripe_key`, `github_token` and `dbPassword` are hidden and `author` and `keyword` are kept. Names such as `sort_key`, `page_token` and `primary_key` are kept.
- **Scrubbing Keeps Token Counts**: Numbers under names such as `gen_ai.usage.prompt_tokens`, `max_tokens` and `time_to_first_token` are kept. Any other value there is hidden, and so are numbers under names such as `otp_tokens` or `access_tokens`. Units and costs in `netra.usage` are kept, however long they are.
- **Scrubbing Hides Lists**: Each item of a list under a secret name is hidden, in attributes and in JSON.
- **Per-Chunk Stream Events Only in Debug Mode**: OpenAI, Groq and Mistral streams record an `llm.content.completion.chunk` event per chunk only in debug mode, as Anthropic and Google GenAI already did (JS-PERF-014).
- **Smaller Package and Dependency Upkeep**: The published package no longer includes source maps (765 kB to 255 kB packed). A CI workflow type-checks, tests and builds every change, checks that `require("netra-sdk")` works on Node 18, 20.18 and 22.11, and reports `npm audit` results; Dependabot keeps dependencies and actions current (JS-SEC-020, JS-SEC-026).

### Fixed

- **Scrubbing Fails Closed**: When scrubbing an attribute fails, the attribute is recorded as `[SCRUBBED]` instead of its unscrubbed value.
- **Scrubbing Keeps JSON Valid**: An attribute holding a JSON object or array, such as `input` / `output`, is scrubbed value by value, so it stays valid JSON and a secret at the end of one message no longer swallows the next. Keys inside it are scrubbed too, and the value of a credential key, such as `password`, `api_key` or `accessToken`, is replaced, including inside tool-call arguments (`"password": "hunter2"`). JSON that can't be parsed, or is nested too deep, is scrubbed as plain text.
- **Content Tracing Off for OpenAI Agents and LangGraph**: With `traceContent: false`, OpenAI Agents and LangGraph spans no longer record prompts, replies, graph and node inputs/outputs, or tool arguments and results. Model, usage, names and errors are still recorded.
- **OpenAI Agents Tool Call IDs**: Function calls and results in an Agents SDK span's input now keep their `tool_call_id`; the SDK names the field `callId`, which was not read before.
- **Streamed Tool Calls Recorded**: OpenAI, Groq and Mistral chat streams record one tool-call entry per call in `output`. OpenAI Responses API streams record replies that are tool calls, and the output and usage of incomplete responses (for example, cut at `max_output_tokens`); before, both left `output` empty.
- **Tool Calls Without Arguments**: A tool call that comes without arguments, as a Gemini call to a tool without parameters can, is recorded with `"arguments": {}`, so it still reads as a tool call and not as the assistant's reply.
- **Failed Dataset Writes Return `null`**: `evaluation.createDataset` and `evaluation.addDatasetItem` return `null` when the request fails (HTTP error, network error or timeout), when the client is not initialized, or when the response has no `data`. Before, they returned an object with empty fields such as `id: ""`, which looked like a success. HTTP errors and responses without `data` are now logged too.
- **Identity Stays With Its Request**: A user, session or tenant set while handling one request no longer applies to later requests that set none. Test items and simulated conversations that run in parallel each keep their own.
- **Credentials Hidden in Tool Definitions**: Recorded tool definitions hide credentials under keys such as `headers`, `authorization`, `*_token`, `*_secret` and `*_password`, `*_api_key`, `*_access_key`, `*_secret_key` and `*_private_key`, and their plurals. Other names ending in `_key`, such as `signing_key`, are recorded as they are. Token counts such as `max_tokens` are kept. URLs keep only their scheme and host, so tokens in a URL's path or query are not recorded.
- **Secrets Hidden in URLs**: `user:pass@` and the values of secret parameters such as `api_key`, `token`, `code` and `sig` are recorded as `REDACTED` in the URLs of incoming and outgoing `http`, `https` and `fetch` requests.
- **Credentials Hidden in Vercel AI SDK Headers**: The values of headers such as `authorization` and `x-api-key` in `ai.request.headers.*` are recorded as `[REDACTED]`.
- **LangGraph Tool Span Names**: A tool span is named `<tool name>.tool`. Before, a tool argument called `name` could become the span's name.
- **Content Filter Fails Closed**: If the content filter fails on a span, that span is exported without attributes and events, and the rest of the batch is unchanged.
- **Test Runs Link to Their Session**: Test-run items are linked to the session set with `Netra.setSessionId()` or `Netra.withSession()`.
- **Span Blocking Stays Local**: `withBlockedSpansLocal` blocks spans only in the service that calls it.
- **CommonJS on Older Node Versions**: Loading the SDK with `require()` no longer fails on Node 18, Node 20 before 20.19 and Node 22 before 22.12.
- **Concurrent Requests No Longer Share Workflow, Agent and Task Names**: Decorated functions pushed their names onto one process-wide stack, so under concurrency spans got another request's `netra.workflow.name`, `netra.agent.name` and `netra.task.name`. Each decorated call now runs in its own entity scope (JS-SEC-018).
- **Unfinished Spans No Longer Stay in Memory**: Spans that never end, such as those from `Netra.startSpan()` without `end()`, are freed once your app no longer uses them. At most 10,000 unfinished root spans are tracked (JS-MEM-005).
- **Scripts Exit When Netra Hangs**: When the flush in `Netra.shutdown()` does not finish within 5 s, uploads still in flight are aborted and batches still waiting are dropped without being sent, so an endpoint that accepts connections but never answers no longer keeps a finished script, job or serverless handler running (JS-PERF-003).
- **Streams Read Other Ways End Their Span**: The span of an Anthropic `create({ stream: true })` call now ends when the stream comes from `.withResponse()`, and when the raw response is read through `.asResponse()`. A LangGraph `stream()` read with `getReader()`, or cancelled, ends its span too. A stream the app drops without reading or cancelling has its span ended once the stream is garbage-collected. These spans were never exported and stayed in memory (JS-MEM-003).
- **`%` in `OTEL_RESOURCE_ATTRIBUTES` No Longer Breaks `init()`**: A raw `%`, as in `team=R%D`, made `Netra.init()` throw `URIError`. The value is now kept as written (JS-PERF-008).
- **Long Chat Histories No Longer Block the App**: Each prompt or completion message used to rebuild and re-stringify the whole history; a 1,000-message prompt took about 2.7 s and over 3,700 `JSON.stringify` calls. The history is now rebuilt once, and each stored message is cut to `NETRA_SPAN_ATTRIBUTE_MAX_SIZE` (JS-PERF-002, JS-MEM-006).
- **Large Inputs Are Not Serialized in Full**: Traced function arguments and results, and LangGraph state, are read only up to twice the attribute size limit. What is left out is marked `[TRUNCATED]`, and the recorded value stays valid JSON. Buffers and typed arrays are recorded as `[Buffer N bytes]` instead of an array with one number per byte (JS-MEM-007, JS-PERF-012).
- **Recording Never Breaks the App's Call**: LangGraph state, Groq and Mistral requests, and request `reasoning` settings that cannot be turned into JSON (circular, `BigInt`) no longer make the call fail (JS-PERF-005).
- **Re-initializing Replaces Netra's Processors and Exporter**: Each `Netra.init()` after `Netra.shutdown()` added another full set of span processors. The previous set is now replaced, and the new endpoint, headers and `blockedSpans` apply (JS-MEM-008).
- **Bounded Streamed Choices**: A streamed `choice.index` of 128 or more, or an invalid one, is ignored instead of growing the choices array up to it (JS-MEM-009).
- **Google GenAI Chat History Read Only With Content Tracing**: `Chat.getHistory()`, which may copy the whole history, is no longer called when content tracing is off (JS-PERF-013).
- **Safe Export Error Logs**: Error text from the trace endpoint is capped at 200 characters and its control characters are escaped, so a collector cannot inject or flood log lines (JS-SEC-024).
- **Fewer Side Effects in Other Libraries**: The filter that removes Traceloop's LangChain callback is installed only when Traceloop patched LangChain, and the Mistral instrumentation no longer passes the app's `MISTRAL_API_KEY` to the throwaway client it builds to find constructors (JS-SEC-025).
- **API Time Limit Covers the Whole Call**: The time limit of an API call now includes reading the response and following redirects, so a response that never ends no longer hangs the app. The same goes for a simulation attachment. A failed call leaves no timer that keeps the process alive.
- **API Reads Are Retried**: `GET` requests are tried up to 3 times, within the time limit, after network errors and the statuses 429, 502, 503 and 504. `POST` requests are still sent once.
- **Evaluators Respect `maxConcurrency`**: `evaluation.runTestSuite` evaluates at most `maxConcurrency` items at once. Evaluators have their own limit next to the tasks, so up to twice `maxConcurrency` operations run. Waiting for an item's span does not count. Before, evaluators had no limit.
- **Session Statistics Stop Paging**: `dashboard.iterSessionStats` stops with a warning when a page reports more results without a new cursor. Before, it requested the same page forever.
- **Prompt Cache**: Prompt names and labels that contain `:` no longer share a cache entry, and concurrent requests for a prompt that is not cached yet share one API call.
- **Invalid Endpoint**: With an endpoint that is not a URL, API calls return their normal failure value instead of throwing.

### Security

- **Netra Key No Longer Sent to Traceloop**: If `NETRA_API_KEY` was set but no endpoint was, `Netra.init()` made the Traceloop library, which the SDK uses internally, request prompts from `api.traceloop.com` with your Netra API key in the `Authorization` header. If that request failed, the app got an unhandled rejection. The SDK no longer makes this request, whatever `TRACELOOP_SYNC_ENABLED` is set to. If you ran the SDK with `NETRA_API_KEY` set and without `NETRA_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_ENDPOINT`, create a new Netra API key and delete the old one.
- **API Key Stays on the Netra Host**: API calls follow a redirect only on the same origin, or from `http` to `https` on the same host, and at most 3 times. Before, API calls sent `x-api-key` to any host a redirect named, including dataset, prompt and simulation calls.
- **Simulation Attachments Are Checked**: Attachments are downloaded only from public addresses over `https`, unless the host is allowed. The address is checked again when connecting and for each redirect. URLs with credentials are refused. Internal IP addresses are not included in the failure sent to Netra.
- **App Credentials Stay in the App**: Default headers and interceptors that your app sets on the global `axios` are no longer applied to simulation calls and attachment downloads. Before, an `Authorization` header set there was also sent to the file host.
- **No Credentials in Logs**: API calls, including simulations, with an endpoint such as `https://user:password@host` fail without printing the password, and debug mode prints the endpoint without it. An endpoint that is not a valid `http` or `https` URL gives one error at startup, which does not print it.
- **Response Size Limit**: API responses over 50 MiB are refused.

## [1.14.0] - 2026-12-02

### Added

- **Dataset Item Names and Tags**: `DatasetItem` has a new optional `name`, which Netra shows as the test case name. `evaluation.addDatasetItem` sends it in the item's metadata as `scenarioName`, and `runTestSuite` does the same for local items (items without a dataset item ID). Items fetched from a dataset are sent by ID, so their name comes from the dataset itself. A `scenarioName` already set in `metadata` wins over `name`, and the caller's `metadata` object is never changed. Items without a name are sent exactly as before. `evaluation.getDataset` now also reads each item's `name` and `tags`, so `DatasetRecord` has a `name` (`undefined` when missing) and `tags` (an empty array when missing). Backends that do not return these fields are still supported, and a name or tag that is not a string is ignored.

### Changed

- **`addDatasetItem` Sends Only Accepted Fields**: `evaluation.addDatasetItem` now accepts a `DatasetItem` as well as a `DatasetEntry`, so `metadata`, `tags` and `name` can be passed. It sends only `input`, `expectedOutput`, `metadata` and `tags`. Other keys, such as a `DatasetEntry`'s or fetched record's `id` and `datasetId`, are no longer sent, because the backend rejects them. A record fetched with `getDataset` can be added to another dataset as it is, keeping its name and tags.

## [1.13.0] - 2026-11-24

### Added

- **OpenAI Decisions API**: Calls to `client.decisions.create` (openai `>=7.30.0`) are traced as one `openai.decision` span with `llm.request.type` set to `decision`. The `input` attribute is a JSON array of the input items followed by the questions as the last entry. A string input becomes one user message, function and custom tool calls become `assistant` entries holding `{name, arguments}`, and their outputs become `tool` entries; both carry the call's `tool_call_id`. The answers are recorded as the `output` attribute. Model, token usage and duration are recorded as on other OpenAI spans. On older openai versions the patch is skipped without a warning.
- **Gemini Decisions API**: Calls to `client.decisions.create` in `@google/genai` (`>=3.6`) are traced as one `google_genai.decision` span, with the same `input` / `output` shape as OpenAI decision spans. The `models/` prefix is removed from the model name, which is recorded as both the request and response model. Token usage is recorded from the `total_input_tokens`, `total_output_tokens` (plus `total_thought_tokens`), `total_tokens` and `total_cached_tokens` fields. When Gemini blocks the input, `prompt_feedback.block_reason` is recorded as `llm.response.finish_reason`. Older `@google/genai` versions without the Decisions API keep working and are not patched.
- **TypeSafe (Jev) Instrumentation**: `TypeSafeClient.systemOne` calls from `@typesafe-ai/sdk` (`>=0.7.0`, an optional peer dependency) are traced as one `typesafe.system_one` span with `gen_ai.system` set to `TypeSafe` and `llm.request.type` set to `decision`. The span records the request and response model, token usage, duration, the state and questions as `input`, and the answers as `output`. On failure it records `error.type`, the exception and an `ERROR` status. It is enabled by default as `NetraInstruments.TYPESAFE` and can be turned off with `blockInstruments`. The SDK's own `APIPromise` is returned unchanged, so `.withResponse()`, `.asResponse()` and `.map()` keep working.
- **Decision Content Limits**: For all three decision spans, content attributes are recorded only when content tracing is on. They stay within `NETRA_SPAN_ATTRIBUTE_MAX_SIZE` and are always valid JSON: the questions take at most half of `input`, the rest of the input is cut to the room left, and answers that do not fit are dropped whole. Inline base64 images and files are replaced with placeholders such as `[image]` and `[file]`. A failure while recording an attribute is logged and never fails the call.

### Changed

- **openai 7 Supported**: The `openai` peer dependency range now includes `^7.0.0`.
- **Un-Awaited Failing Calls**: An OpenAI, Groq or Anthropic call that is never awaited and fails no longer raises `unhandledRejection` while Netra is installed; the error is recorded on the span instead. Do not rely on `unhandledRejection` alerts for these calls.

### Fixed

- **SDK Return Objects Kept Intact**: The OpenAI and Groq instrumentations now return the SDK's own `APIPromise`, so `.withResponse()`, `.asResponse()`, `.parse()` and the stream helpers no longer throw. OpenAI, Groq and Mistral streams are the SDK's own stream objects again, keeping `controller`, `tee()` and `toReadableStream()`. Breaking out of a stream now closes the connection and exports the span. A stream read only through `tee()`, `toReadableStream()` or `getReader()` works, but its span is not ended.
- **LangGraph Streams**: `graph.stream()` yields the graph's chunks again instead of `{done, value}` objects. The workflow context no longer leaks into the caller, so later graph calls in the same request are traced.
- **Anthropic Crash on Caught Errors**: An API error that the app caught through `.withResponse()` no longer becomes an unhandled rejection that crashes the process.
- **Base64 Embedding Dimensions**: `llm.response.embedding_dimensions` is now also recorded for base64-encoded embeddings, the OpenAI SDK default.

## [1.12.2] - 2026-11-04

### Changed

- **Problems You Have to Fix Are Logged Outside Debug Mode**: Messages that say the app is misconfigured or a call failed are now printed whether or not debug mode is on, through `console.warn` or `console.error` with the `[Netra]` prefix. They cover: `NETRA_OTLP_ENDPOINT` not set (spans fall back to the console exporter and Netra API calls are disabled), `NETRA_API_KEY` missing for a Netra endpoint, span batches that were dropped (debug mode only in `1.12.1`), an unparsable `NETRA_RESOURCE_ATTRS`, `rootInstruments=ALL` contradicted by `blockInstruments=ALL`, `Netra.init()` called more than once, invalid arguments to public methods (`setSessionId`, `setUserId`, `setTenantId`, and the dashboard, evaluation, simulation, usage, prompts and models clients), and failed calls to the Netra APIs. A missing endpoint used to print `NETRA_OTLP_ENDPOINT is required for API calls` once per API client; it is now one message at init.
- **Internal Errors Print Only in Debug Mode**: Before, every internal error was printed with `console.error`, even with debug mode off. Errors the developer cannot act on, such as a failure while uninstrumenting or flushing during `shutdown()`, are now printed only in debug mode (`debugMode: true` or `NETRA_DEBUG=true`). Problems the developer has to fix are still printed, as described above.

### Fixed

- **No False Missing-API-Key Error When the Key Is Sent as a Header**: The missing `NETRA_API_KEY` error was printed even when the key was already passed as an `x-api-key` header through `headers` or `NETRA_HEADERS`. Such a header now counts as a key; the header name is matched case-insensitively.

## [1.12.1] - 2026-11-02

### Changed

- **Protobuf Span Export**: The OTLP exporter now sends spans as Protobuf (`application/x-protobuf`) instead of JSON, which makes each export request smaller.

### Fixed

- **Export Failures Are Logged**: In debug mode (`debugMode: true` or `NETRA_DEBUG=true`), a batch that is not exported now logs a warning. The warning gives the HTTP status, the backend's error message (or the start of the response body), and the number and size of the dropped spans. A `413 Payload Too Large` response also suggests lowering `OTEL_BSP_MAX_EXPORT_BATCH_SIZE` or reducing large span attributes. Network errors that return no response (connection refused, DNS, TLS, socket reset) are logged the same way. Failed batches are still not retried. Before this change, they were dropped without any log.

## [1.12.0] - 2026-10-29

### Added

- **`registerShutdownHooks` Option**: `Netra.init({ registerShutdownHooks: false })` skips the SDK's `SIGINT`, `SIGTERM`, `uncaughtException` and `beforeExit` hooks, so the application can manage shutdown itself and call `Netra.shutdown()`. Defaults to `true`. A running simulation still registers short-lived hooks of its own so an interrupted run is marked `failed`.

### Changed

- **Shutdown Hooks No Longer Exit the Process**: The signal and crash hooks flush pending spans (for up to 5 seconds) and then hand control back instead of calling `process.exit()`. An application that handles the event itself stays in control and is no longer cut off mid-drain. Otherwise Node's default applies: `SIGTERM`/`SIGINT` now end the process by that signal (exit code 143/130) instead of exit code 0, and an uncaught exception exits with code 1. If the application has its own `uncaughtException` handler, the SDK leaves crashes to it and does not flush.
- **Signal Hand-Back**: If the application handles a signal, removes its handler and re-sends the same signal (as NestJS `enableShutdownHooks()` does), the SDK finishes its flush before the process exits. A different signal, or the same signal sent again after that, exits immediately. Because a re-sent signal cannot be told apart from a user pressing Ctrl+C twice, an application whose handler removes itself (e.g. `process.once`) waits for the flush on a second identical signal.
- **`Netra.shutdown()` Lifecycle**: Repeated or overlapping calls share one shutdown, and the returned promise also waits for other SDK exit work, such as a simulation marking its run `failed`. `Netra.init()` waits for an in-flight shutdown before re-initializing. `Netra.shutdown()` now flushes the tracer provider without shutting it down, so a later `Netra.init()` in the same process keeps exporting spans.
- **LangGraph Uses the Application's `@langchain/core`**: `@langchain/core` is no longer bundled. The LangGraph instrumentation builds on the application's own copy, declared as an optional peer dependency (`>=1.0.0 <2.0.0`), and is skipped with a warning when it is not installed. `@langchain/langgraph` is now an optional peer dependency.
- **CommonJS Type Declarations**: `require` consumers now resolve their own declarations (`dist/index.d.cts`), so TypeScript picks the correct types for both `import` and `require` under `node16`/`nodenext` module resolution.
- **Dependencies**: `@traceloop/instrumentation-langchain` (`^0.27.0`) is now a direct dependency. `@langchain/ollama`, `@opentelemetry/instrumentation-http`, `@opentelemetry/instrumentation-express` and `@opentelemetry/instrumentation-undici` are no longer declared as peer dependencies; the HTTP, Express and undici instrumentations are still enabled when those packages are installed.

### Fixed

- **Spans Flushed on Shutdown**: `Netra.shutdown()` and the shutdown hooks now flush the real tracer provider. Previously they looked for `forceFlush()` on OpenTelemetry's global proxy provider, which does not have one, so spans still buffered when the process stopped were lost.
- **Faster Natural Exit**: A process that finishes on its own no longer stays alive for up to 5 seconds after the flush completes.
- **No Hang When a Signal Listener Is Removed**: If a signal listener that existed when the SDK installed its hooks (for example a transient `signal-exit` hook) is removed before the signal arrives, the SDK now re-raises the signal instead of leaving the process running until `SIGKILL`.
- **Simulation Status on Interruption**: Marking an interrupted simulation run `failed` is coordinated with the span flush, so the status update is no longer cut short. A crash or rejection that the application handles and recovers from no longer marks a healthy run `failed` or disarms the SDK's hooks.

### Security

- **API Path Encoding**: IDs interpolated into API paths (sessions, tenants, traces, spans, datasets, evaluation runs and simulation items) are percent-encoded as a single path segment, so a value containing `/`, `?`, `#` or `%` can no longer change which endpoint is called. Empty, `.` and `..` values are rejected: the call fails and an error is logged.
- **Cache Isolation**: The prompts and models caches store and return deep copies, so mutating a returned object (for example, appending messages to a prompt) no longer changes what later callers receive.

## [1.11.0] - 2026-10-27

### Added

- **OpenAI Cache-Write TTL Breakdown**: OpenAI usage payloads that split cache writes by TTL (`cache_write_tokens_details.ttl_30m_tokens` / `ttl_12h_tokens` under `prompt_tokens_details` or `input_tokens_details`) are now recorded as `gen_ai.usage.cache_creation_input_tokens_30m` and `gen_ai.usage.cache_creation_input_tokens_12h`, since each tier is billed at a different rate. Captured by both the OpenAI and OpenAI Agents instrumentations (span usage and Responses API usage). A tier reported as `0` is recorded; a missing or non-numeric tier is skipped. Exposed as `SpanAttributes.LLM_USAGE_CACHE_CREATION_INPUT_TOKENS_30M` and `SpanAttributes.LLM_USAGE_CACHE_CREATION_INPUT_TOKENS_12H`.

## [1.10.1] - 2026-10-07

### Changed

- **Dependency Updates**: Bumped runtime dependencies — `@opentelemetry/core` to `^2.11.0`, `@opentelemetry/otlp-transformer` to `^0.222.0`, `@opentelemetry/instrumentation-undici` to `^0.32.0`, `@traceloop/node-server-sdk` to `^0.27.0`, and `axios` to `^1.20.0`. The `@opentelemetry/instrumentation-undici` peer dependency range moved from `^0.6.0` to `^0.32.0`, so applications that install it directly need a compatible version.

## [1.10.0] - 2026-09-21

### Added

- **Models API**: New `Netra.models` client. `Netra.models.getModelPricing({ name?, useCache?, cacheTtl? })` fetches model pricing from `/sdk/models` (optional `name` filter), returning `ModelPricing[]` or `null` on failure. Request timeout is configurable via `NETRA_MODELS_TIMEOUT` (default 10s). New exported surface: `Models`, `MODEL_PRICING_CACHE_TTL_SECONDS`, and the types `ModelPricing`, `ModelPrice`, `GetModelPricingParams`.
- **Opt-in Prompt Caching**: `Netra.prompts.getPrompt()` accepts `useCache` and `cacheTtl`. When `useCache` is true, responses are served from an in-memory TTL cache keyed by prompt name and label; default TTL is `PROMPT_CACHE_TTL_SECONDS` (60 seconds). Caching stays off unless `useCache` is set, so existing callers are unaffected.
- **Opt-in Model Pricing Caching**: `getModelPricing()` uses the same opt-in pattern, with default TTL `MODEL_PRICING_CACHE_TTL_SECONDS` (300 seconds). Only successful responses are cached; `null` results are not.
- **Cache Lifecycle**: `Netra.shutdown()` clears the prompts and models in-memory caches, and `clearCache()` is available on each client for manual invalidation.
- **Exported Cache Constants**: `PROMPT_CACHE_TTL_SECONDS` and `MODEL_PRICING_CACHE_TTL_SECONDS` are public exports, so callers can reason about default TTLs without hardcoding them.

### Changed

- **Test Runner**: `npm test` now runs `vitest run` (previously a placeholder that exited 1), with unit coverage for the TTL cache, the prompts and models clients, and cache clearing on shutdown. Dev-only change — the published package still ships `dist/` alone.

## [1.9.0] - 2026-08-23

### Added

- **Session Details API**: Added `Netra.dashboard.getSessionDetails(sessionId)`, returning a per-trace breakdown for a session — start/end times, latency, input/output, token counts (prompt, completion, cached, cache-creation, total), the matching cost breakdown, models used, and per-tool call counts. Returns `null` and logs an error when `sessionId` is empty. New exported types: `SessionDetailsResponse`, `SessionDetailsTrace`, `SessionDetailsToolCall`.
- **Trace Origin Label**: Root spans created by evaluation test runs (`Evaluation`) and multi-turn simulations (`Simulation`) now carry `netra.trace.origin = "evaluation"`, so the backend can distinguish them from normal production traces and exclude them from online evaluation, auto-evaluation, and insights enrichment. Exposed as `Config.TRACE_ORIGIN_KEY` and `Config.TRACE_ORIGIN_EVALUATION`.
- **OpenAI Cache-Write Tokens**: `setUsageAttributes` now falls back to `prompt_tokens_details.cache_write_tokens` (or `input_tokens_details.cache_write_tokens`) when the Anthropic-style `cache_creation_input_tokens` is absent, so cache-write usage is captured for OpenAI-shaped usage payloads instead of being dropped.

### Fixed

- **`db.statement` Mapped to Span Input**: `SpanIOProcessor` now maps `db.statement` onto the span's `input` attribute for DB instrumentations (TypeORM and other OTel dbapi-style instrumentations), which previously produced spans with empty Input/Output in the UI even when SQL was present. `db.statement` itself is preserved, `input` is written only when it is currently empty and not locked by root/user ownership, and `output` is never populated from DB attributes since query parameters and result rows are user data.

### Removed

- **`enableRootSpan` Configuration** (**breaking**): Removed the `enableRootSpan` init option, the `NETRA_ENABLE_ROOT_SPAN` environment variable, and the `Netra.runWithRootSpan()` helper. OpenTelemetry for JavaScript has no persistent `context.attach()` (`context.with()` is callback-scoped), so the Netra root span could never parent the inbound HTTP span, which is created before any handler callback runs. With Express instrumentation this produced split traces (the handler subtree and the Express span exported as separate traces). Use `rootInstruments` to control which instrumentations are allowed to produce root spans.

## [1.8.0] - 2026-08-03

### Added

- **Postscript Failed Status**: After-hook failures (`after`, `afterEach`, `afterAll`) on otherwise successful scenarios are now reported as `postscript_failed` instead of being logged and ignored. Existing failure statuses (`failed` / `prescript_failed`) are never overwritten. `after` and `afterEach` always both attempt to run; `afterAll` failure marks only successfully completed scenarios.

## [1.7.0] - 2026-07-27

### Added

- **Simulation Lifecycle Hooks**: Added prescript/postscript support for multi-turn simulations via `SimulationHooks` (`beforeAll`, `beforeEach`, `before`, `after`, `afterEach`, `afterAll`). Hooks can return setup context passed into `BaseTask.run`, and the run uses a two-phase initialize / first-turn flow so hooks execute before any LLM spend. Execution order is `beforeAll` → `beforeEach` → item-specific `before` → task → item-specific `after` → `afterEach` → `afterAll`. `beforeAll` failure aborts the run as `prescript_failed`; item `before` failure marks only that scenario; `after`, `afterEach`, and `afterAll` failures are logged and do not affect status.

## [1.6.0] - 2026-07-17

### Added

- **Reparent Children of Blocked Root Instruments**: When a root-instrument span is blocked, its children are no longer dropped along with the subtree. Instead they are reparented onto the blocked span's parent (a true root's children become the new roots), and the peel repeats for promoted spans that are themselves blocked. 
### Changed

- **Standardized Attribute Serialization**: Introduced a single `SerializationSpanProcessor` that serializes and truncates every span attribute at write time, replacing the removed `AttributeSizeLimitProcessor`. Truncation uses a `jsonrepair`-based serializer for JSON values (and a `...[TRUNCATED]` suffix for plain strings) to stay aligned with backend behavior, and runs before the scrubbing layer so the regex scrubber sees values in string form. The per-attribute cap is read lazily from `NETRA_SPAN_ATTRIBUTE_MAX_SIZE` (default 30000). Serialization helpers were consolidated under `src/utils/serialization/`.

### Fixed

- **`addConversation` Persistence**: Fixed appending conversation entries to the active span's `conversation` attribute so existing entries are parsed and preserved (rather than overwritten) when a new entry is added, with defensive fallback when the stored value cannot be parsed.

## [1.5.0] - 2026-07-10

### Added

- **Google GenAI Instrumentation**: Added instrumentation support for the Google GenAI (`@google/genai`) SDK, with a shared `base-instrumentor` abstraction and a separate `google-generative-ai` module.

### Fixed

- **OpenAI Agents Cache Tokens**: Captured cache token details (`cached_tokens`, `cache_write_tokens`, `reasoning_tokens`) for Claude models in OpenAI Agents instrumentation.
- **Raw Chat Completions Response**: Added a helper to handle usage from the Chat Completions API naming (`prompt_tokens`/`completion_tokens` and their token details) alongside the Responses API naming, so `OpenAIChatCompletionsModel` usage is captured correctly.
- **Span Input/Output on Active and Root Spans**: Updated utility functions so input and output attributes are set correctly on both the active span and the root span.

## [1.4.0] - 2026-07-02

### Added

- **Anthropic Tool Runner Support**: Added span capture for the Anthropic tool-runner flow, so tool-execution turns within an agentic Anthropic run are traced.
- **Attribute Size Limit Processor**: New `AttributeSizeLimitProcessor` enforces a hard per-attribute size cap (default 32KB, configurable via `NETRA_SPAN_ATTRIBUTE_MAX_SIZE`) by wrapping `setAttribute` on span start, preventing "entity too large" errors during export.
- **Resource Attributes Propagation**: `Config` now sets `OTEL_RESOURCE_ATTRIBUTES` so the `TracerProvider` resource carries `service.name` and `deployment.environment`, with precedence order: pre-existing env value > config `resourceAttributes` > Netra defaults.

### Changed

- **SDK Version Source**: `Config.LIBRARY_VERSION` now derives from `SDK_VERSION` in `src/version.ts` instead of a hardcoded string, keeping the reported library version in sync with the package version.

## [1.3.0] - 2026-07-01

### Added

- **NativeTracingMode**: Replaced the boolean `disableNativeTracing` option with a `NativeTracingMode` (`"both" | "netra" | "netra-strict"`) for granular control over where OpenAI Agents traces are sent. Configurable per-instrument or via the `NATIVE_TRACING_MODE` environment variable. `"netra"` routes traces to Netra only (falling back to additive mode with a warning if SDK APIs are unavailable), `"netra-strict"` (default) never falls back to native, and `"both"` sends to Netra and native.

### Fixed

- **Netra-only OpenAI Agents Tracing**: Added `canSet` gating and a restore fallback so the OpenAI Agents processor can be swapped safely, and included `OPENAI_AGENTS` in the root-span instrument allowlist (`DEFAULT_INSTRUMENTS_FOR_ROOT`) so agent runs are captured as root spans.

## [1.2.0] - 2026-06-23

### Added

- **Simulation File Handling**: The simulation workflow now supports file attachments on user messages. The SDK parses `attachments` metadata from the API (`FileData`), downloads the referenced content via pre-signed URLs, and delivers it to user tasks as base64-encoded `ProcessedFile` objects. `ProcessedFile` is now exported from the package root.

## [1.1.0] - 2026-06-16

### Added

- **Context Propagation Helpers**: Exported `netraExpressMiddleware` and `runWithExtractedContext` for distributed tracing. These utilities extract incoming W3C Trace Context from HTTP headers and run code within that context, covering cases where auto-instrumentation is unavailable (ESM load-order issues, missing peer dependencies, or non-Express frameworks). 

### Fixed

- **CommonJS (CJS) Support for LLM Provider Instrumentations**: Fixed instrumentation for Anthropic, Google GenAI, Groq, and Mistral AI so they patch correctly under CommonJS module resolution, resolving instrumentation failures in CJS applications.

## [1.5.0] - 2026-07-10

### Added

- **Google GenAI Instrumentation**: Added instrumentation support for the Google GenAI (`@google/genai`) SDK, with a shared `base-instrumentor` abstraction and a separate `google-generative-ai` module.

### Fixed

- **OpenAI Agents Cache Tokens**: Captured cache token details (`cached_tokens`, `cache_write_tokens`, `reasoning_tokens`) for Claude models in OpenAI Agents instrumentation.
- **Raw Chat Completions Response**: Added a helper to handle usage from the Chat Completions API naming (`prompt_tokens`/`completion_tokens` and their token details) alongside the Responses API naming, so `OpenAIChatCompletionsModel` usage is captured correctly.
- **Span Input/Output on Active and Root Spans**: Updated utility functions so input and output attributes are set correctly on both the active span and the root span.

## [1.4.0] - 2026-07-02

### Added

- **Anthropic Tool Runner Support**: Added span capture for the Anthropic tool-runner flow, so tool-execution turns within an agentic Anthropic run are traced.
- **Attribute Size Limit Processor**: New `AttributeSizeLimitProcessor` enforces a hard per-attribute size cap (default 32KB, configurable via `NETRA_SPAN_ATTRIBUTE_MAX_SIZE`) by wrapping `setAttribute` on span start, preventing "entity too large" errors during export.
- **Resource Attributes Propagation**: `Config` now sets `OTEL_RESOURCE_ATTRIBUTES` so the `TracerProvider` resource carries `service.name` and `deployment.environment`, with precedence order: pre-existing env value > config `resourceAttributes` > Netra defaults.

### Changed

- **SDK Version Source**: `Config.LIBRARY_VERSION` now derives from `SDK_VERSION` in `src/version.ts` instead of a hardcoded string, keeping the reported library version in sync with the package version.

## [1.3.0] - 2026-07-01

### Added

- **NativeTracingMode**: Replaced the boolean `disableNativeTracing` option with a `NativeTracingMode` (`"both" | "netra" | "netra-strict"`) for granular control over where OpenAI Agents traces are sent. Configurable per-instrument or via the `NATIVE_TRACING_MODE` environment variable. `"netra"` routes traces to Netra only (falling back to additive mode with a warning if SDK APIs are unavailable), `"netra-strict"` (default) never falls back to native, and `"both"` sends to Netra and native.

### Fixed

- **Netra-only OpenAI Agents Tracing**: Added `canSet` gating and a restore fallback so the OpenAI Agents processor can be swapped safely, and included `OPENAI_AGENTS` in the root-span instrument allowlist (`DEFAULT_INSTRUMENTS_FOR_ROOT`) so agent runs are captured as root spans.

## [1.2.0] - 2026-06-23

### Added

- **Simulation File Handling**: The simulation workflow now supports file attachments on user messages. The SDK parses `attachments` metadata from the API (`FileData`), downloads the referenced content via pre-signed URLs, and delivers it to user tasks as base64-encoded `ProcessedFile` objects. `ProcessedFile` is now exported from the package root.

## [1.1.0] - 2026-06-16

### Added

- **Context Propagation Helpers**: Exported `netraExpressMiddleware` and `runWithExtractedContext` for distributed tracing. These utilities extract incoming W3C Trace Context from HTTP headers and run code within that context, covering cases where auto-instrumentation is unavailable (ESM load-order issues, missing peer dependencies, or non-Express frameworks).

### Fixed

- **CommonJS (CJS) Support for LLM Provider Instrumentations**: Fixed instrumentation for Anthropic, Google GenAI, Groq, and Mistral AI so they patch correctly under CommonJS module resolution, resolving instrumentation failures in CJS applications.

## [1.1.0-beta.1] - 2026-06-09

### Fixed

- **Decorator Input Serialization**: Replaced raw `JSON.stringify` with a circular-reference-safe serializer in `@workflow`, `@agent`, `@task`, and `@span` decorators. Non-serializable arguments (e.g., Express `Response`, Sockets, Streams) now produce descriptive placeholders like `[ServerResponse]` instead of triggering `input_error` on the span.

## [1.1.0-beta.0] - 2026-06-08

### Added

- **OpenAI Agents Instrumentation**: Full instrumentation support for the `@openai/agents` SDK, including span creation, attribute extraction, and trace correlation for agent runs.
- **Prompt Management Utility**: Added API client and utilities for fetching and managing prompts programmatically.
- **Test Run Details Utility**: Added utility to fetch evaluation test run details via the API.
- **HTTP Instrumentation Support**: Registered Express and HTTP instrumentation within the SDK for automatic HTTP span capture.
- **Span Blocking Functionality**: Added local filtering span processor with pattern-matching support to selectively block spans from being exported.
- **SpanIOProcessor**: New processor to normalise input/output attributes across different instrumentation providers.

### Changed

- **Label Made Optional**: The `label` parameter is now optional when fetching prompts.
- **Core Module Refactor**: Refactored the decorators, session manager and instrumentation utilities.

### Fixed

- **Streaming Wrapper Serialization**: Made OTel properties on streaming wrappers non-enumerable to prevent circular JSON serialization errors in LangGraph, Mistral, and OpenAI instrumentations.

## [1.0.5] - 2026-02-18

- Added support for audio duration & character count metric in dashboard query

## [1.0.4] - 2026-02-04

### Added

- **Support for Multi Turn Evaluations**: The multi turn feature allows users to evaluate their agents by running conversation simulations against datasets.

### Technical Details

- Added `src/simulation` module with:
  - `Simulation` class for managing simulation runs
  - `SimulationHttpClient` for API communication
  - Data models for simulation items and results
- Implemented concurrency control using `p-limit` (default: 5 concurrent tasks)
- Added trace context propagation for simulation tasks

## [1.0.3] - 2026-01-31

### Fixed

- **LangGraph v0.2.x Hierarchy Fallback**: Added a best-effort parent inference stack when `parentRunId` is missing, so LangGraph node/LLM/tool spans can still nest under the workflow for older LangGraph versions.
- **LangGraph Node Naming**: Added runName/chainId fallback naming when `langgraph_node` metadata is absent to avoid unnamed spans.
- **LangChain Instrumentation Isolation**: When `NetraInstruments.LANGCHAIN` is disabled, Traceloop's LangChain callback handler injection is now blocked to prevent duplicate or flat traces.

## [1.0.2] - 2026-01-30

### Changed

- **Async Initialization by Default**: `Netra.init()` is now async by default and waits for all instrumentations to be ready before returning. This ensures instrumented modules are properly patched before the application starts using them. The previous `initAsync()` method is deprecated but still available for backwards compatibility.

### Fixed

- **LangGraph Module Resolution**: Fixed an issue where the SDK would patch its own copy of LangGraph instead of the application's module instance. The SDK now uses `require.cache` to find and patch the same module instance the application is using, ensuring instrumentation works correctly in NestJS and other frameworks.

- **LangGraph Prototype Chain**: Fixed instrumentation not working because `invoke()` and `stream()` methods are defined on the `Pregel` class (parent of `CompiledStateGraph`), not on `CompiledStateGraph` itself. The SDK now walks the prototype chain to find and patch the correct class.

- **Nested Instrumentation Prevention**: Fixed an issue where LangGraph's internal calls (e.g., `invoke()` calling `stream()` internally) would cause double instrumentation. Added a context flag (`LANGGRAPH_INSTRUMENTATION_ACTIVE`) to skip nested instrumentation calls.

- **Parent Context Propagation**: LangGraph spans now correctly inherit from the active parent span context, ensuring proper trace hierarchy when used with manual spans or HTTP request spans.

### Technical Details

- Modified `src/index.ts` to make `init()` async and await `instrumentationsReady`
- Added `findModuleInCache()` in `src/instrumentation/langgraph/index.ts` to resolve modules from `require.cache`
- Modified `_instrumentInvoke()` and `_instrumentStream()` to walk the prototype chain and find methods on `Pregel`
- Added `LANGGRAPH_INSTRUMENTATION_ACTIVE` context key in `src/instrumentation/langgraph/wrappers.ts` to prevent nested instrumentation

## [1.0.1] - 2026-01-29

### Fixed

- **Context Propagation in LangGraph**: Fixed an issue where LangGraph `invoke()` method was creating spans without parent context, causing each span to appear as a separate trace instead of being nested under the same trace. The `invoke()` method now properly passes `context.active()` when creating spans, matching the behavior of the `stream()` method.

- **Selective Instrumentation**: Fixed an issue where specifying a specific set of instruments (e.g., only `NetraInstruments.ANTHROPIC`) would still instrument all libraries. This was caused by Traceloop treating an empty `instrumentModules` object as "enable all defaults". The SDK now explicitly disables all Traceloop modules when specific instruments are provided, ensuring only the requested instruments are enabled.

### Technical Details

- Modified `src/instrumentation/langgraph/wrappers.ts` to pass `context.active()` as the third parameter to `tracer.startSpan()` in the `invoke()` method
- Modified `src/instrumentation/index.ts` to explicitly set all Traceloop instrument modules to `false` when specific instruments are configured, preventing unwanted default instrumentations

## [1.0.0] - 2026-01-29

### Added

- Initial release of Netra SDK
- Comprehensive TypeScript/JavaScript SDK for AI application observability
- Support for multiple LLM providers:
  - OpenAI
  - Anthropic
  - Google Generative AI
  - Mistral AI
  - Groq
  - Vertex AI
- Support for AI frameworks:
  - LangChain
  - LangGraph
  - LlamaIndex
- Vector database instrumentation:
  - Pinecone
  - Qdrant
  - ChromaDB
- Database instrumentation:
  - Prisma
  - TypeORM
- Web framework instrumentation:
  - Express
  - NestJS
- Built on OpenTelemetry and Traceloop
- Custom span processors for session management, scrubbing, and instrumentation metadata
- Trial-aware OTLP exporter with graceful degradation
- Filtering and local context-based span blocking
- API clients for Usage, Evaluation, and Dashboard
- Support for both ESM and CommonJS
