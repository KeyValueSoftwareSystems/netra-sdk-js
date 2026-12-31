/** When the app registered its own TracerProvider first, Netra adds its processors to it. */
import { trace } from "@opentelemetry/api";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { afterAll, describe, expect, it, vi } from "vitest";

import { Netra } from "./index";
import { FilteringSpanExporter } from "./exporters";
import { NetraLogger } from "./netraLogger";

describe("an app-owned TracerProvider", () => {
  afterAll(async () => {
    await Netra.shutdown();
    trace.disable();
    vi.restoreAllMocks();
  }, 30_000);

  it("keeps its own processors, and gets Netra's after them with the exporter last", { timeout: 60_000 }, async () => {
    const notice = vi.spyOn(NetraLogger, "notice").mockImplementation(() => {});
    const exporter = new InMemorySpanExporter();
    const hostProvider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    trace.setGlobalTracerProvider(hostProvider);
    const processors: any[] = (hostProvider as any)._activeSpanProcessor._spanProcessors;
    const before = [...processors];

    await Netra.init({ appName: "host", disableBatch: true, registerShutdownHooks: false });

    expect(processors.slice(0, before.length)).toEqual(before);
    expect(processors.length).toBeGreaterThan(before.length);
    expect(processors[processors.length - 1]._exporter).toBeInstanceOf(FilteringSpanExporter);
    expect(notice.mock.calls.filter(([, m]) => String(m).includes("TracerProvider"))).toEqual([]);

    // The app's own spans get Netra's attributes, in the app's exporter as well.
    trace.getTracer("app").startSpan("app-span").end();
    expect(exporter.getFinishedSpans()[0].attributes["library.name"]).toBe("netra");
  });
});
