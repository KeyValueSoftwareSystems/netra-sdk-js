/**
 * Helpers for tests that run the whole SDK: `Netra.init()` with the real
 * processors and `FilteringSpanExporter`, and local HTTP servers.
 *
 * Use with:
 *   vi.mock("./exporters/trialAwareOtlpExporter", async () =>
 *     (await import("./__fixtures__/netra-app")).memoryOtlpExporter());
 */
import { createServer, IncomingHttpHeaders, IncomingMessage, RequestListener, Server, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { AddressInfo } from "node:net";
import { trace } from "@opentelemetry/api";
import { InMemorySpanExporter, ReadableSpan } from "@opentelemetry/sdk-trace-base";

const memory = new InMemorySpanExporter();

/** Replacement for the OTLP exporter module: same class name, spans kept in memory. */
export function memoryOtlpExporter() {
  return {
    TrialAwareOTLPExporter: class {
      export: InMemorySpanExporter["export"] = (spans, done) => memory.export(spans, done);
      shutdown = async () => {};
      forceFlush = async () => {};
    },
  };
}

export const exported = {
  all: (): ReadableSpan[] => memory.getFinishedSpans(),
  named: (name: string): ReadableSpan[] => memory.getFinishedSpans().filter((s) => s.name === name),
  /** The only exported span with this name; fails when there is none or more than one. */
  one(name: string): ReadableSpan {
    const spans = exported.named(name);
    if (spans.length !== 1) {
      throw new Error(`expected one "${name}" span, got ${spans.length} in [${memory.getFinishedSpans().map((s) => s.name)}]`);
    }
    return spans[0];
  },
  user: (name: string) => exported.one(name).attributes["netra.user_id"],
  tenant: (name: string) => exported.one(name).attributes["netra.tenant_id"],
  session: (name: string) => exported.one(name).attributes["netra.session_id"],
  /** Everything that could carry content: names, attributes, events and statuses. */
  text: (): string =>
    JSON.stringify(
      memory.getFinishedSpans().map((s) => ({
        name: s.name,
        attributes: s.attributes,
        events: s.events.map((e) => ({ name: e.name, attributes: e.attributes })),
        status: s.status,
      })),
    ),
  reset: () => memory.reset(),
};

/** The first export waits for the resource to be detected; after this, spans are exported as they end. */
export async function warmUpExport(): Promise<void> {
  trace.getTracer("test").startSpan("warm-up").end();
  await (trace.getTracerProvider() as unknown as { getDelegate(): { forceFlush(): Promise<void> } }).getDelegate().forceFlush();
}

export const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface App {
  port: number;
  url: string;
  close(): Promise<void>;
}

export function listen(server: Server, scheme = "http"): Promise<App> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        port,
        url: `${scheme}://127.0.0.1:${port}`,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

/** Lets instrumentation-http patch the core modules, which it does on their next `require`. */
export function loadPatchedHttp(): void {
  const require = createRequire(import.meta.url);
  require("http");
  require("https");
}

/** A server whose handler is an async function; an error in it becomes a 500 with the message. */
export function startApp(handler: (req: IncomingMessage, res: ServerResponse) => unknown): Promise<App> {
  const listener: RequestListener = (req, res) => {
    Promise.resolve()
      .then(() => handler(req, res))
      .then(
        () => res.end("ok"),
        (e) => res.writeHead(500).end(String(e?.stack ?? e)),
      );
  };
  return listen(createServer(listener));
}

/** GET that fails the test when the app's handler threw. */
export async function get(url: string, headers: Record<string, string> = {}): Promise<void> {
  const res = await fetch(url, { headers });
  const body = await res.text();
  if (res.status !== 200) throw new Error(body);
}

/** Records the headers of every request it gets. */
export async function startReceiver(): Promise<App & { headers: IncomingHttpHeaders[] }> {
  const headers: IncomingHttpHeaders[] = [];
  const app = await startApp((req) => void headers.push(req.headers));
  return { ...app, headers };
}
