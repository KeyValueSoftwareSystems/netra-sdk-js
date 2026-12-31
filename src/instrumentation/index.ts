/**
 * Instrumentation setup for Netra SDK
 */

import { context, propagation, TextMapPropagator, trace } from "@opentelemetry/api";
import {
  ConsoleSpanExporter,
  SpanExporter,
  SpanProcessor,
} from "@opentelemetry/sdk-trace-base";
// Type-only: the Traceloop SDK and its dependency tree are loaded on the
// first Netra.init(), not when netra-sdk is imported (JS-PERF-007).
import type { InitializeOptions } from "@traceloop/node-server-sdk";
import { createRequire } from "module";
import {
  Config,
  DEFAULT_INSTRUMENTS,
  DEFAULT_INSTRUMENTS_FOR_ROOT,
  NetraInstruments,
} from "../config";
import { NetraLogger } from "../netraLogger";
import {
  InstrumentationSpanProcessor,
  LlmTraceIdentifierSpanProcessor,
  RootSpanProcessor,
  RootInstrumentFilterProcessor,
  ScrubbingSpanProcessor,
  SerializationSpanProcessor,
  SessionSpanProcessor,
  SpanIOProcessor,
} from "../processors";
import { anthropicInstrumentor } from "./anthropic";
import { googleGenAIInstrumentor } from "./google-genai";
import { googleGenerativeAIInstrumentor } from "./google-generative-ai";
import { groqInstrumentor } from "./groq";
import { langgraphInstrumentor } from "./langgraph";
import { mistralAIInstrumentor } from "./mistralai";
import { openAIInstrumentor } from "./openai";
import { openaiAgentsInstrumentor } from "./openai-agents";
import { typeORMInstrumentor } from "./typeorm";
import { typeSafeInstrumentor } from "./typesafe";
import { fetchUrlHook, incomingUrlHook, outgoingUrlHook } from "./url-hooks";
import { FilteringSpanExporter, TrialAwareOTLPExporter } from "../exporters";
import { LocalFilteringSpanProcessor } from "../processors/localfiltering-span-processor";
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from "@opentelemetry/core";
import { NETRA_PROPAGATOR, NetraBaggagePropagator } from "../utils/netra-baggage-propagator";

// Interface for TracerProvider with addSpanProcessor method
interface TracerProviderWithProcessors {
  addSpanProcessor(processor: SpanProcessor): void;
}

// Re-export shared utilities for use across instrumentations
export {
  modelAsDict,
  setRequestAttributes,
  setResponseAttributes,
  shouldSuppressInstrumentation,
} from "./utils";

const require = createRequire(import.meta.url);

let _httpInstrumentation: any = null;
let _undiciInstrumentation: any = null;

/**
 * Check if a package is installed and resolvable.
 */
function isPackageInstalled(packageName: string): boolean {
  try {
    require.resolve(packageName);
    return true;
  } catch {
    return false;
  }
}

/**
 * Promise that resolves when custom instrumentations are initialized.
 * Can be awaited after calling initInstrumentations() to ensure
 * all async instrumentations are complete.
 */
export let instrumentationsReady: Promise<void> = Promise.resolve();

/** The OTLP exporter of the current init, if one was created. */
let activeOtlpExporter: TrialAwareOTLPExporter | undefined;

/**
 * Abort span uploads still in flight. Used by `Netra.shutdown()` once its
 * flush budget is spent, so a hung endpoint cannot keep the process alive.
 */
export function abortPendingExports(): void {
  activeOtlpExporter?.abortPending();
}

/** True once Traceloop's one-shot initialize() has run in this process. */
let traceloopStarted = false;
/** The TracerProvider Traceloop registered, if it became the global one. */
let netraTracerProvider: unknown;
/** The filtering processor whose blocked-parent map the live exporter reads. */
let liveLocalFiltering: LocalFilteringSpanProcessor | undefined;
/** Processors Netra added to the provider in the last init. */
let netraProcessors: SpanProcessor[] = [];

function currentTracerDelegate(): unknown {
  const provider = trace.getTracerProvider() as any;
  return typeof provider?.getDelegate === "function" ? provider.getDelegate() : provider;
}

/**
 * Remove the processors added by an earlier init, so a re-init does not run
 * every span through another full set (JS-MEM-008). Returns false when the
 * provider does not allow removal, in which case nothing new should be added.
 */
function removePreviousNetraProcessors(delegate: any): boolean {
  if (netraProcessors.length === 0) return true;
  const active = delegate?._activeSpanProcessor?._spanProcessors;
  if (!Array.isArray(active)) return false;
  for (const processor of netraProcessors) {
    const idx = active.indexOf(processor);
    if (idx !== -1) active.splice(idx, 1);
    // The live exporter keeps reading this filter's map; it is re-added below.
    if (processor !== liveLocalFiltering) {
      processor.shutdown().catch(() => {});
    }
  }
  netraProcessors = [];
  return true;
}

/** The propagator already registered in this process, if any. */
function registeredPropagator(): TextMapPropagator | undefined {
  // The API registers only once and has no public getter; without a propagator it returns one with no fields.
  if (propagation.fields().length === 0) return undefined;
  return (propagation as unknown as { _getGlobalPropagator?(): TextMapPropagator })._getGlobalPropagator?.();
}

/**
 * Install Netra's propagator. One registered earlier keeps reading and writing
 * its own headers inside it. A second copy of the SDK (ESM and CommonJS loaded
 * together) must not wrap the first: the copy that is never initialized would
 * apply the default policy to both.
 */
function installNetraPropagator(): void {
  const existing = registeredPropagator();
  if (existing && NETRA_PROPAGATOR in existing) return;
  if (existing) propagation.disable();
  propagation.setGlobalPropagator(
    new NetraBaggagePropagator(
      existing ??
        new CompositePropagator({
          propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
        }),
    ),
  );
}

function patchTraceloopLangchainCallbackHandler(): void {
  const applyPatch = (mod: any, sourceLabel: string) => {
    const Handler = mod?.TraceloopCallbackHandler;
    if (!Handler || Handler.__netra_patched) return;

    const wrapWithParentContext = (methodName: string) => {
      const original = Handler.prototype[methodName];
      if (typeof original !== "function") return;
      Handler.prototype[methodName] = function (...args: any[]) {
        const parentRunId = args[3];
        const parentSpan = parentRunId
          ? this?.spans?.get(parentRunId)?.span
          : undefined;
        const active = trace.getSpan(context.active());
  NetraLogger.debug(
          `Traceloop ${methodName}: runId=${args[2]} parentRunId=${parentRunId} parentSpan=${parentSpan ? "yes" : "no"} activeSpanId=${active?.spanContext().spanId}`,
        );
        // Always bind the current active context (or explicit parent) for this callback.
        const ctx = parentSpan
          ? trace.setSpan(context.active(), parentSpan)
          : context.active();
        return context.with(ctx, () => original.apply(this, args));
      };
    };

    wrapWithParentContext("handleChainStart");
    wrapWithParentContext("handleLLMStart");
    wrapWithParentContext("handleChatModelStart");
    wrapWithParentContext("handleToolStart");

    Handler.__netra_patched = true;
    NetraLogger.debug(`Patched TraceloopCallbackHandler for parent context (${sourceLabel}).`);
  };

  try {
    const mod = require("@traceloop/instrumentation-langchain");
    NetraLogger.debug(`Loaded @traceloop/instrumentation-langchain via require from ${require.resolve("@traceloop/instrumentation-langchain")}`);
    applyPatch(mod, "require");
    return;
  } catch (e) {
    NetraLogger.debug("require() for traceloop langchain failed, falling back to import().");
  }

  import("@traceloop/instrumentation-langchain")
    .then((mod: any) => {
      applyPatch(mod, "import");
    })
    .catch(() => {
      // No-op: langchain instrumentation not installed or not in use
    });
}

/**
 * Names the tool spans of a LangGraph run after the tool.
 *
 * Traceloop's LangChain integration replaces the callback handlers of nested
 * runs with its own, so Netra's LangGraph handler never sees the tool calls and
 * Traceloop records them, all as "execute_tool DynamicStructuredTool". Renaming
 * that span keeps one span per call. Passing the calls on to Netra's handler as
 * well would record every tool, node and model call twice.
 */
function nameLanggraphToolSpans(): void {
  try {
    const { TraceloopCallbackHandler } = require("@traceloop/instrumentation-langchain");
    const prototype = TraceloopCallbackHandler?.prototype;
    if (typeof prototype?.handleToolStart !== "function" || prototype.__netra_tool_names) return;
    const original = prototype.handleToolStart;
    // LangChain's arguments: tool, input, runId, parentRunId, tags, metadata, runName (the tool's name).
    prototype.handleToolStart = function (...args: unknown[]) {
      const result = original.apply(this, args); // starts the span before it returns
      const [, , runId, , , metadata, runName] = args;
      // LangGraph sets this on everything that runs in one of its nodes.
      if ((metadata as { langgraph_node?: unknown } | undefined)?.langgraph_node !== undefined) {
        this.spans?.get(runId)?.span?.updateName(`${runName || "custom"}.tool`);
      }
      return result;
    };
    prototype.__netra_tool_names = true;
  } catch (e) {
    NetraLogger.debug("LangGraph tool spans keep Traceloop's names:", e);
  }
}

function disableTraceloopLangchainCallbackHandler(): void {
  try {
    const callbackManagerModule = require("@langchain/core/callbacks/manager");
    const CallbackManager = callbackManagerModule?.CallbackManager;
    if (!CallbackManager || (CallbackManager as any).__netra_disable_traceloop) {
      return;
    }
    // Only undo Traceloop's own patch: leave the app's @langchain/core alone
    // when Traceloop did not touch it (JS-SEC-025).
    if (!(CallbackManager as any)._traceloopPatched) {
      return;
    }
    const originalConfigureSync = (CallbackManager as any)._configureSync;
    if (typeof originalConfigureSync !== "function") return;

    (CallbackManager as any)._configureSync = function (
      inheritableHandlers: any,
      localHandlers: any,
      inheritableTags: any,
      localTags: any,
      inheritableMetadata: any,
      localMetadata: any,
      options?: any,
    ) {
      const filterHandlers = (handlers: any) => {
        if (!handlers) return handlers;
        if (Array.isArray(handlers)) {
          return handlers.filter(
            (h) => h?.name !== "traceloop_callback_handler",
          );
        }
        return handlers;
      };
      const filteredInheritable = filterHandlers(inheritableHandlers);
      const filteredLocal = filterHandlers(localHandlers);
      return originalConfigureSync.call(
        this,
        filteredInheritable,
        filteredLocal,
        inheritableTags,
        localTags,
        inheritableMetadata,
        localMetadata,
        options,
      );
    };
    (CallbackManager as any).__netra_disable_traceloop = true;
    NetraLogger.debug("Disabled Traceloop LangChain callback injection.");
  } catch {
    // no-op
  }
}

/**
 * Resolve the effective root instrument allow-list.
 *
 * `rootInstruments` is resolved independently of the non-root `instruments`
 * set. `blockInstruments` is subtracted from the resolved root set.
 *
 * When `NetraInstruments.ALL` is in `rootInstruments`, returns `null` (no
 * root filtering — all instrumentations may create root spans) unless
 * `blockInstruments` restricts the set.
 *
 * Returns a set of instrumentation-name strings, or `null` when no filtering
 * should be applied.
 */
export const MISSING_ENDPOINT_NOTICE =
  "NETRA_OTLP_ENDPOINT is not set, so traces will NOT be sent to Netra (spans are printed to " +
  "the console instead) and Netra API calls are disabled. Fix: set NETRA_OTLP_ENDPOINT to " +
  "https://api.getnetra.ai/telemetry (or https://api.eu.getnetra.ai/telemetry for EU projects).";

function resolveRootInstrumentNames(
  rootInstruments?: Set<NetraInstruments>,
  blockInstruments?: Set<NetraInstruments>,
): Set<string> | null {
  const allSentinel = NetraInstruments.ALL;
  const rootHasAll = rootInstruments != null && rootInstruments.has(allSentinel);
  const blockHasAll = blockInstruments != null && blockInstruments.has(allSentinel);

  if (blockHasAll) {
    if (rootHasAll) {
      NetraLogger.notice("error",
        "Netra: rootInstruments=ALL is contradicted by blockInstruments=ALL; " +
          "all root instrumentation is disabled.",
      );
    } else {
      NetraLogger.warn(
        "Netra: blockInstruments contains ALL; all instrumentation will be disabled.",
      );
    }
  }

  // All instrument values (excluding the ALL sentinel)
  const allInstrumentValues = new Set<string>(
    Object.values(NetraInstruments).filter((v) => v !== allSentinel),
  );

  // Compute blocked values
  let blockedValues: Set<string>;
  if (blockHasAll) {
    blockedValues = new Set(allInstrumentValues);
  } else if (blockInstruments && blockInstruments.size > 0) {
    blockedValues = new Set(
      [...blockInstruments]
        .filter((m) => m !== allSentinel)
        .map((m) => m.valueOf()),
    );
  } else {
    blockedValues = new Set();
  }

  // Resolve root set
  if (rootHasAll) {
    if (blockedValues.size > 0) {
      const resolved = new Set<string>();
      for (const v of allInstrumentValues) {
        if (!blockedValues.has(v)) {
          resolved.add(v);
        }
      }
      return resolved;
    }
    return null; // No filtering — all roots allowed
  }

  // Use explicit rootInstruments or fall back to DEFAULT_INSTRUMENTS_FOR_ROOT
  const effectiveRoot =
    rootInstruments && rootInstruments.size > 0
      ? rootInstruments
      : DEFAULT_INSTRUMENTS_FOR_ROOT;

  const resolved = new Set<string>();
  for (const m of effectiveRoot) {
    if (m === allSentinel) continue;
    const val = m.valueOf();
    if (!blockedValues.has(val)) {
      resolved.add(val);
    }
  }

  return resolved;
}

export function initInstrumentations(
  config: Config,
  instruments?: Set<NetraInstruments>,
  blockInstruments?: Set<NetraInstruments>,
  rootInstruments?: Set<NetraInstruments>,
): TracerProviderWithProcessors | null {
  // Resolve effective instruments: use DEFAULT_INSTRUMENTS when not provided
  const enableAll = instruments != null && instruments.has(NetraInstruments.ALL);

  // Resolve root instrument names (independent of `instruments`).
  // blockInstruments is subtracted from the resolved root set.
  const resolvedRootNames: Set<string> | null = resolveRootInstrumentNames(
    rootInstruments,
    blockInstruments,
  );

  // Map Netra instruments to Traceloop instrument modules
  const instrumentModules: InitializeOptions["instrumentModules"] = {};

  // Track whether to use custom instrumentors
  const customInstrumentModules: Record<string, boolean> = {
    openai: false,
    groq: false,
    mistral: false,
    langgraph: false,
    googleGenAI: false,
    googleGenerativeAI: false,
    anthropic: false,
    openAiAgents: false,
    typesafe: false,
  };

  // Resolve effective instrument set:
  // ALL → enable everything; otherwise fall back to DEFAULT_INSTRUMENTS
  const resolved: Set<NetraInstruments> = enableAll
    ? new Set(Object.values(NetraInstruments).filter((v) => v !== NetraInstruments.ALL) as NetraInstruments[])
    : (instruments && instruments.size > 0) ? instruments : DEFAULT_INSTRUMENTS;

  // Explicitly disable all Traceloop modules, then selectively enable
  instrumentModules.google_vertexai = false;
  instrumentModules.langchain = false;
  instrumentModules.llamaIndex = false;
  instrumentModules.pinecone = false;
  instrumentModules.qdrant = false;
  instrumentModules.chromadb = false;
  instrumentModules.together = false;

  if (resolved.has(NetraInstruments.OPENAI)) {
    customInstrumentModules.openai = true;
  }
  if (resolved.has(NetraInstruments.MISTRAL)) {
    customInstrumentModules.mistral = true;
  }
  if (resolved.has(NetraInstruments.GROQ)) {
    customInstrumentModules.groq = true;
  }
  if (resolved.has(NetraInstruments.GOOGLE_GENAI)) {
    customInstrumentModules.googleGenAI = true;
  }
  if (resolved.has(NetraInstruments.GOOGLE_GENERATIVE_AI)) {
    customInstrumentModules.googleGenerativeAI = true;
  }
  if (resolved.has(NetraInstruments.VERTEX_AI) && isPackageInstalled("@google-cloud/vertexai")) {
    instrumentModules.google_vertexai = require("@google-cloud/vertexai");
  }
  if (resolved.has(NetraInstruments.LANGCHAIN)) {
    instrumentModules.langchain = true;
  }
  if (resolved.has(NetraInstruments.LANGGRAPH)) {
    customInstrumentModules.langgraph = true;
  }
  if (resolved.has(NetraInstruments.LLAMA_INDEX) && isPackageInstalled("llamaindex")) {
    instrumentModules.llamaIndex = require("llamaindex");
  }
  if (resolved.has(NetraInstruments.PINECONE) && isPackageInstalled("@pinecone-database/pinecone")) {
    instrumentModules.pinecone = require("@pinecone-database/pinecone");
  }
  if (resolved.has(NetraInstruments.QDRANT) && isPackageInstalled("@qdrant/js-client-rest")) {
    instrumentModules.qdrant = require("@qdrant/js-client-rest");
  }
  if (resolved.has(NetraInstruments.CHROMADB) && isPackageInstalled("chromadb")) {
    instrumentModules.chromadb = require("chromadb");
  }
  if (resolved.has(NetraInstruments.TOGETHER) && isPackageInstalled("together-ai")) {
    instrumentModules.together = require("together-ai");
  }
  if (resolved.has(NetraInstruments.ANTHROPIC)) {
    customInstrumentModules.anthropic = true;
  }
  if (resolved.has(NetraInstruments.OPENAI_AGENTS)) {
    customInstrumentModules.openAiAgents = true;
  }
  if (resolved.has(NetraInstruments.TYPESAFE)) {
    customInstrumentModules.typesafe = true;
  }

  // Apply blockInstruments to Traceloop and Netra custom modules
  if (blockInstruments && blockInstruments.size > 0) {
    const blockAll = blockInstruments.has(NetraInstruments.ALL);
    if (blockAll || blockInstruments.has(NetraInstruments.OPENAI)) customInstrumentModules.openai = false;
    if (blockAll || blockInstruments.has(NetraInstruments.GROQ)) customInstrumentModules.groq = false;
    if (blockAll || blockInstruments.has(NetraInstruments.MISTRAL)) customInstrumentModules.mistral = false;
    if (blockAll || blockInstruments.has(NetraInstruments.LANGGRAPH)) customInstrumentModules.langgraph = false;
    if (blockAll || blockInstruments.has(NetraInstruments.GOOGLE_GENAI)) customInstrumentModules.googleGenAI = false;
    if (blockAll || blockInstruments.has(NetraInstruments.GOOGLE_GENERATIVE_AI)) customInstrumentModules.googleGenerativeAI = false;
    if (blockAll || blockInstruments.has(NetraInstruments.ANTHROPIC)) customInstrumentModules.anthropic = false;
    if (blockAll || blockInstruments.has(NetraInstruments.OPENAI_AGENTS)) customInstrumentModules.openAiAgents = false;
    if (blockAll || blockInstruments.has(NetraInstruments.TYPESAFE)) customInstrumentModules.typesafe = false;
    if (blockAll || blockInstruments.has(NetraInstruments.VERTEX_AI)) instrumentModules.google_vertexai = false;
    if (blockAll || blockInstruments.has(NetraInstruments.LANGCHAIN)) instrumentModules.langchain = false;
    if (blockAll || blockInstruments.has(NetraInstruments.LLAMA_INDEX)) instrumentModules.llamaIndex = false;
    if (blockAll || blockInstruments.has(NetraInstruments.PINECONE)) instrumentModules.pinecone = false;
    if (blockAll || blockInstruments.has(NetraInstruments.QDRANT)) instrumentModules.qdrant = false;
    if (blockAll || blockInstruments.has(NetraInstruments.CHROMADB)) instrumentModules.chromadb = false;
    if (blockAll || blockInstruments.has(NetraInstruments.TOGETHER)) instrumentModules.together = false;
  }

  // Set Traceloop environment variables before initializing
  // This ensures the SDK picks up our configuration
  const restoreTraceloopEnv = config.setTraceloopEnv();

  // Debug: Log configuration being used
  NetraLogger.debug("Netra SDK Configuration:");
  NetraLogger.debug(`  App Name: ${config.appName}`);
  NetraLogger.debug(`  OTLP Endpoint: ${config.otlpEndpoint ? withoutCredentials(config.otlpEndpoint) : "(default - localhost:3002)"}`);
  NetraLogger.debug(`  API Key: ${config.apiKey ? "***" + config.apiKey.slice(-4) : "(not set)"}`);
  NetraLogger.debug(`  Trace Content: ${config.traceContent}`);
  NetraLogger.debug(`  Enable Scrubbing: ${config.enableScrubbing}`);

  // Initialize Traceloop SDK
  const traceloopOptions: InitializeOptions = {
    appName: config.appName,
    apiKey: config.apiKey,
    baseUrl: config.otlpEndpoint,
    disableBatch: config.disableBatch,
    traceContent: config.traceContent,
    headers: config.headers,
    instrumentModules,
    silenceInitializationMessage: !config.debugMode,
    // Netra has its own prompts API and never uses Traceloop's prompt registry.
    // Left on, Traceloop fetches prompts from api.traceloop.com whenever no
    // endpoint is set, sending the Netra API key there, and a failure is an
    // unhandled rejection. Set here, it also wins over TRACELOOP_SYNC_ENABLED.
    traceloopSyncEnabled: false,
  };
  const providerBefore = currentTracerDelegate();
  // Before Traceloop starts, so its own propagator is not registered.
  installNetraPropagator();

  if (!traceloopStarted) {
    // 1) Pick base exporter (Console fallback OR TrialAware(OTLP))
    let exporter: SpanExporter;

    if (!traceloopOptions.baseUrl || traceloopOptions.baseUrl == undefined) {
      NetraLogger.notice("warn", MISSING_ENDPOINT_NOTICE);
      exporter = new ConsoleSpanExporter();
    } else {
      const formattedEndpoint = config.formatOtlpEndpoint();

      // In TS, we pass the config directly to our custom class
      // because it handles the HTTP transport itself to catch the error body.
      activeOtlpExporter = new TrialAwareOTLPExporter({
        url: formattedEndpoint,
        headers: config.headers,
      });
      exporter = activeOtlpExporter;
    }

    // 2) Always attempt filtering (even for Console fallback). This
    //    LocalFilteringSpanProcessor is the one registered on the provider
    //    below, so the exporter's blocked-parent map is actually filled.
    const globalBlockedPatterns = config.blockedSpans ?? [];
    liveLocalFiltering = new LocalFilteringSpanProcessor(globalBlockedPatterns);
    const originalExporter = exporter;

    try {
      exporter = new FilteringSpanExporter(
        exporter,
        globalBlockedPatterns,
        liveLocalFiltering.blockedParentMap,
      );
    } catch {
      exporter = originalExporter;
    }

    traceloopOptions.exporter = exporter;
  } else {
    // Traceloop's initialize() runs once per process; the exporter created by
    // the first Netra.init() stays in use.
    NetraLogger.debug("Netra re-initialized: reusing the exporter from the first init.");
  }

  try {
    if (!traceloopStarted) {
      const { initialize } = require("@traceloop/node-server-sdk") as typeof import("@traceloop/node-server-sdk");
      initialize(traceloopOptions);
      traceloopStarted = true;
      const providerAfter = currentTracerDelegate();
      netraTracerProvider = providerAfter !== providerBefore ? providerAfter : undefined;
    }
  } finally {
    restoreTraceloopEnv();
  }

  if (instrumentModules.langchain) {
    patchTraceloopLangchainCallbackHandler();
  } else {
    disableTraceloopLangchainCallbackHandler();
  }
  if (customInstrumentModules.langgraph) nameLanggraphToolSpans();

  const tracerProvider = trace.getTracerProvider();
  if (!config.traceContent) warnAboutOtherExporters(tracerProvider);

  // Netra's processors go only on the provider Traceloop created. When the
  // app registered its own provider first, Traceloop's could not become the
  // global one; adding Netra's processors to the app's provider rewrote the
  // app's own spans without sending anything to Netra (JS-SEC-011).
  let effectiveProvider: TracerProviderWithProcessors | null = null;
  const delegate = currentTracerDelegate();
  if (netraTracerProvider === undefined || delegate !== netraTracerProvider) {
    NetraLogger.notice(
      "warn",
      "Another OpenTelemetry TracerProvider was registered before Netra.init(), so Netra could not register its own " +
        "and will not receive spans. Netra's span processors were not added to the other provider. " +
        "Fix: call Netra.init() before any other OpenTelemetry setup.",
    );
  } else if (!removePreviousNetraProcessors(delegate)) {
    NetraLogger.debug("Netra processors from an earlier init could not be removed; keeping them.");
    effectiveProvider = delegate as TracerProviderWithProcessors;
  } else {
    effectiveProvider = addCustomSpanProcessors(
      tracerProvider,
      config,
      resolvedRootNames,
      liveLocalFiltering ?? new LocalFilteringSpanProcessor(config.blockedSpans ?? []),
    );
  }

  // Initialize custom instrumentations asynchronously
  // We use async initialization to ensure we get the same ES module instances
  // that the application uses (important for ESM/CJS dual package handling)
  instrumentationsReady = initCustomInstrumentationsAsync(
    config,
    tracerProvider,
    customInstrumentModules,
    blockInstruments,
  );

  // Initialize additional OpenTelemetry instrumentations (uses resolved set)
  initOpenTelemetryInstrumentations(config, resolved, blockInstruments);

  return effectiveProvider;
}

/**
 * Returns true if the given instrument should be blocked.
 * Handles the ALL sentinel (blocks everything).
 */
function isBlocked(
  instrument: NetraInstruments,
  blockInstruments?: Set<NetraInstruments>,
): boolean {
  if (!blockInstruments || blockInstruments.size === 0) return false;
  return (
    blockInstruments.has(NetraInstruments.ALL) ||
    blockInstruments.has(instrument)
  );
}

/**
 * Initialize custom instrumentations asynchronously
 * This uses dynamic import() to ensure we patch the same ES module instances
 * that the application uses.
 */
async function initCustomInstrumentationsAsync(
  config: Config,
  tracerProvider: ReturnType<typeof trace.getTracerProvider>,
  customInstrumentModules: Record<string, boolean>,
  blockInstruments?: Set<NetraInstruments>,
): Promise<void> {
  if (customInstrumentModules.mistral) {
    try {
      await mistralAIInstrumentor.instrumentAsync({ tracerProvider });
      NetraLogger.debug("Custom MistralAI instrumentation enabled");
    } catch (e) {
      NetraLogger.debug("Failed to initialize custom MistralAI instrumentation:", e);
    }
  }

  if (customInstrumentModules.openai) {
    try {
      await openAIInstrumentor.instrument({ tracerProvider });
      NetraLogger.debug("Custom OpenAI instrumentation enabled");
    } catch (e) {
      NetraLogger.debug("Failed to initialize custom OpenAI instrumentation:", e);
    }
  }

  if (customInstrumentModules.groq) {
    try {
      await groqInstrumentor.instrumentAsync({ tracerProvider });
      NetraLogger.debug("Custom Groq instrumentation enabled");
    } catch (e) {
      NetraLogger.debug("Failed to initialize custom Groq instrumentation:", e);
    }
  }

  if (customInstrumentModules.googleGenAI) {
    try {
      await googleGenAIInstrumentor.instrument({ tracerProvider });
      NetraLogger.debug("Custom Google GenAI instrumentation enabled");
    } catch (e) {
      NetraLogger.debug(
        "Failed to initialize custom Google GenAI instrumentation:",
        e,
      );
    }
  }

  if (customInstrumentModules.googleGenerativeAI) {
    try {
      await googleGenerativeAIInstrumentor.instrument({ tracerProvider });
      NetraLogger.debug("Custom Google Generative AI instrumentation enabled");
    } catch (e) {
      NetraLogger.debug("Failed to initialize custom Google Generative AI instrumentation:", e);
    }
  }

  if (customInstrumentModules.langgraph) {
    try {
      await langgraphInstrumentor.instrument({ tracerProvider });
      NetraLogger.debug("Custom Langgraph instrumentation enabled");
    } catch (e) {
      NetraLogger.debug("Failed to initialize custom Langgraph instrumentation:", e);
    }
  }

  if (customInstrumentModules.anthropic) {
    try {
      await anthropicInstrumentor.instrument({ tracerProvider });
      NetraLogger.debug("Custom Anthropic instrumentation enabled");
    } catch (e) {
      NetraLogger.debug("Failed to initialize custom Anthropic instrumentation:", e);
    }
  }

  if (customInstrumentModules.typesafe) {
    try {
      await typeSafeInstrumentor.instrument({ tracerProvider });
      NetraLogger.debug("Custom TypeSafe instrumentation enabled");
    } catch (e) {
      NetraLogger.debug("Failed to initialize custom TypeSafe instrumentation:", e);
    }
  }

  // Initialize OpenAI Agents SDK instrumentation
  if (
    customInstrumentModules.openAiAgents &&
    !blockInstruments?.has(NetraInstruments.OPENAI_AGENTS)
  ) {
    try {
      await openaiAgentsInstrumentor.instrument({ tracerProvider });
      NetraLogger.debug("Custom OpenAI Agents SDK instrumentation enabled");
    } catch (e) {
      NetraLogger.debug("Failed to initialize custom OpenAI Agents SDK instrumentation:", e);
    }
  }
}

export function isOutboundHttpInstrumented(): boolean {
  return _httpInstrumentation !== null || _undiciInstrumentation !== null;
}

/** The endpoint for a log line. It can hold a user and password, or a token in its query. */
function withoutCredentials(endpoint: string): string {
  try {
    const { protocol, host, pathname } = new URL(endpoint);
    // Without a scheme, "user:password@host" parses as the scheme "user:" and a path.
    if (protocol === "http:" || protocol === "https:") return `${protocol}//${host}${pathname}`;
  } catch {
    // Reported below.
  }
  return "(not a valid http or https URL)";
}

function initOpenTelemetryInstrumentations(
  config: Config,
  resolved: Set<NetraInstruments>,
  blockInstruments?: Set<NetraInstruments>,
): void {
  // HTTP/HTTPS instrumentation
  // Also auto-enabled when Express is requested (Express needs HTTP for traceparent propagation)
  // Always skips internal Netra egress; OTEL_NODE_EXCLUDED_URLS adds user patterns.
  let netraHost = "";
  try {
    if (config.otlpEndpoint) {
      netraHost = new URL(config.otlpEndpoint).host;
    }
  } catch {
    NetraLogger.debug("OTEL_NODE_EXCLUDED_URLS: the endpoint is not a valid URL, skipping host-based exclusion");
  }

  // Comma-separated regex patterns (unanchored search). Precompiled once;
  // invalid patterns are skipped so a bad entry never breaks instrumentation.
  const excludeRegexes = (process.env.OTEL_NODE_EXCLUDED_URLS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((pattern) => {
      try {
        return new RegExp(pattern);
      } catch {
        if (config.debugMode) {
          NetraLogger.debug(
            `Invalid OTEL_NODE_EXCLUDED_URLS pattern skipped: ${pattern}`,
          );
        }
        return null;
      }
    })
    .filter((re): re is RegExp => re !== null);

  const isExcludedUrl = (url: string): boolean => {
    if (netraHost && url.includes(netraHost)) return true;
    return excludeRegexes.some((re) => re.test(url));
  };

  if (
    !isBlocked(NetraInstruments.HTTP, blockInstruments) &&
    (resolved.has(NetraInstruments.HTTP) || resolved.has(NetraInstruments.EXPRESS))
  ) {
    try {
      const { HttpInstrumentation } = require("@opentelemetry/instrumentation-http");
      const { registerInstrumentations } = require("@opentelemetry/instrumentation");
      _httpInstrumentation = new HttpInstrumentation({
        ignoreOutgoingRequestHook: (request: { host?: string; hostname?: string; path?: string }) => {
          const url = `${request.host ?? request.hostname ?? ""}${request.path ?? ""}`;
          return isExcludedUrl(url);
        },
        startIncomingSpanHook: incomingUrlHook(),
        startOutgoingSpanHook: outgoingUrlHook(),
      });
      registerInstrumentations({ instrumentations: [_httpInstrumentation] });
      if (config.debugMode) {
        NetraLogger.debug("HTTP instrumentation enabled");
      }
    } catch (e) {
      NetraLogger.debug("HTTP instrumentation not available:", e);
    }
  }

  // undici / native fetch instrumentation. instrumentation-http does NOT cover
  // Node's global fetch (Node 18+) — it is backed by undici and bypasses the
  // http module. This is the primary egress path for OpenAI/Anthropic/AI-SDK.
  const fetchEnabled =
    !isBlocked(NetraInstruments.HTTP, blockInstruments) &&
    resolved.has(NetraInstruments.HTTP);

  if (fetchEnabled) {
    try {
      const { UndiciInstrumentation } = require("@opentelemetry/instrumentation-undici");
      const { registerInstrumentations } = require("@opentelemetry/instrumentation");

      _undiciInstrumentation = new UndiciInstrumentation({
        ignoreRequestHook: (request: { origin?: string; path?: string }) => {
          const url = `${request.origin ?? ""}${request.path ?? ""}`;
          return isExcludedUrl(url);
        },
        startSpanHook: fetchUrlHook,
      });
      registerInstrumentations({ instrumentations: [_undiciInstrumentation] });
      if (config.debugMode) {
        NetraLogger.debug("Undici/fetch instrumentation enabled");
      }
    } catch (e) {
      if (config.debugMode) {
        NetraLogger.debug("Undici/fetch instrumentation not available:", e);
      }
    }
  }

  // Prisma instrumentation
  if (
    !isBlocked(NetraInstruments.PRISMA, blockInstruments) &&
    resolved.has(NetraInstruments.PRISMA) &&
    isPackageInstalled("@prisma/instrumentation")
  ) {
    try {
      const { PrismaInstrumentation } = require("@prisma/instrumentation");
      // Note: This would need to be registered with the SDK
    } catch (e) {
      NetraLogger.debug("Prisma instrumentation not available:", e);
    }
  }

  if (
    !isBlocked(NetraInstruments.TYPEORM, blockInstruments) &&
    resolved.has(NetraInstruments.TYPEORM) &&
    isPackageInstalled("typeorm")
  ) {
    typeORMInstrumentor
      .instrument()
      .then(() => {
        NetraLogger.debug("TypeORM instrumentation successfully initialized");
      })
      .catch((e) => {
        NetraLogger.debug("TypeORM instrumentation error:", e);
      });
  }

  // Express instrumentation
  if (
    !isBlocked(NetraInstruments.EXPRESS, blockInstruments) &&
    resolved.has(NetraInstruments.EXPRESS)
  ) {
    try {
      const { ExpressInstrumentation } = require("@opentelemetry/instrumentation-express");
      const { registerInstrumentations } = require("@opentelemetry/instrumentation");
      registerInstrumentations({ instrumentations: [new ExpressInstrumentation()] });
      if (config.debugMode) {
        NetraLogger.debug("Express instrumentation enabled");
      }
    } catch (e) {
      NetraLogger.debug("Express instrumentation not available:", e);
    }
  }
}

let warnedAboutOtherExporters = false;

/**
 * Netra keeps content out of its own processors and exporter. An exporter the
 * app added to the same provider earlier reads spans directly, so tell the
 * developer once that it may still get content.
 */
function warnAboutOtherExporters(tracerProvider: ReturnType<typeof trace.getTracerProvider>): void {
  if (warnedAboutOtherExporters) return;
  // OpenTelemetry has no public way to list a provider's processors or their exporters.
  const proxy = tracerProvider as { getDelegate?(): unknown };
  const provider = (proxy.getDelegate?.() ?? tracerProvider) as {
    _activeSpanProcessor?: { _spanProcessors?: Array<{ _exporter?: unknown }> };
  };
  const processors = provider._activeSpanProcessor?._spanProcessors ?? [];
  const hasOtherExporter = processors.some(
    ({ _exporter }) => _exporter !== undefined && !(_exporter instanceof FilteringSpanExporter),
  );
  if (!hasOtherExporter) return;
  warnedAboutOtherExporters = true;
  NetraLogger.notice(
    "warn",
    "traceContent is off, but another OpenTelemetry exporter was added before Netra.init(). That exporter may still receive content, such as SQL and URL query strings. This message is shown once.",
  );
}

/**
 * Add custom span processors to the TracerProvider
 * These processors add session context, instrumentation metadata, and scrubbing
 *
 * Returns the effective TracerProvider that processors were added to.
 */
function addCustomSpanProcessors(
  tracerProvider: ReturnType<typeof trace.getTracerProvider>,
  config: Config,
  rootInstrumentNames: Set<string> | null,
  localFilteringSpanProcessor: LocalFilteringSpanProcessor,
): TracerProviderWithProcessors | null {
  try {
    // The TracerProvider from Traceloop is a ProxyTracerProvider
    // We need to find the actual provider with addSpanProcessor method
    let provider: TracerProviderWithProcessors | null = null;

    // Try to access the delegate/underlying provider
    const providerAny = tracerProvider as any;

    // Check if it's a ProxyTracerProvider with a delegate
    if (
      providerAny._delegate &&
      typeof providerAny._delegate.addSpanProcessor === "function"
    ) {
      provider = providerAny._delegate as TracerProviderWithProcessors;
    }
    // Check if it has getDelegate method
    else if (typeof providerAny.getDelegate === "function") {
      const delegate = providerAny.getDelegate();
      if (delegate) {
        if (typeof delegate.addSpanProcessor === "function") {
          provider = delegate as TracerProviderWithProcessors;
        } else if (
          delegate._activeSpanProcessor &&
          delegate._activeSpanProcessor.constructor.name ===
            "MultiSpanProcessor" &&
          Array.isArray(delegate._activeSpanProcessor._spanProcessors)
        ) {
          // Fallback for OTel SDKs where addSpanProcessor is removed/protected
          // and MultiSpanProcessor is used (e.g. created by Traceloop)
          provider = {
            addSpanProcessor: (processor: SpanProcessor) => {
              delegate._activeSpanProcessor._spanProcessors.push(processor);
            },
            getTracer: (name: string, version?: string) => {
              return delegate.getTracer(name, version);
            },
          } as TracerProviderWithProcessors;
        }
      }
    }
    // Check if it directly has addSpanProcessor
    else if (typeof providerAny.addSpanProcessor === "function") {
      provider = providerAny as TracerProviderWithProcessors;
    }
    // Try accessing via global registry (NodeTracerProvider stores itself)
    else {
      try {
        // Try to get the active provider from the SDK
        const { NodeTracerProvider } = require("@opentelemetry/sdk-trace-node");
        // The provider might be accessible via other means
      } catch {
        // SDK not available
      }
    }

    if (!provider) {
      NetraLogger.debug(
        "Could not access TracerProvider for adding span processors. " +
          "Session context will still be propagated via baggage.",
      );
      return null;
    }

    // ─── Processor registration order matters ───
    //
    // Processors that wrap span.setAttribute in onStart form an implicit call
    // chain. The LAST registered wrapper is the OUTERMOST (first to intercept
    // an external setAttribute call). The chain is:
    //
    //   External setAttribute call
    //     → SpanIOProcessor (outermost: routes/assembles IO attributes)
    //       → SerializationSpanProcessor (middle: serializes & truncates values)
    //         → ScrubbingSpanProcessor (innermost: scrubs sensitive data)
    //           → OTel original setAttribute
    //
    // Serialization runs before scrubbing so complex objects are converted to
    // JSON strings first, allowing the regex-based scrubber to detect sensitive
    // patterns in the serialized text. When SpanIOProcessor assembles a derived
    // value (e.g. combined `input` JSON) and writes it via its saved `original`
    // reference, that reference points to the Serialization wrapper — so
    // assembled values still get serialized, scrubbed, and stored.
    //
    // Processors that only CALL setAttribute (not wrap) must be registered AFTER
    // all wrapping processors so their writes flow through the full chain.

    // Every processor added is remembered, so a later init can remove it.
    const added: SpanProcessor[] = [];
    const register = (processor: SpanProcessor) => {
      provider!.addSpanProcessor(processor);
      added.push(processor);
    };

    // 0. Local Filtering Span Processor - filters spans based on local
    //    context. The same instance whose map the exporter reads.
    register(localFilteringSpanProcessor);

    // 0.5. Root Instrument Filter Processor - blocks root spans from non-allowed instrumentations
    if (rootInstrumentNames !== null) {
      const rootFilterProcessor = new RootInstrumentFilterProcessor(
        rootInstrumentNames,
      );
      register(rootFilterProcessor);
    }

    // 1. Scrubbing Span Processor (wraps setAttribute — innermost layer)
    //    Scrubs sensitive data from already-serialized string values just
    //    before they reach OTel storage.
    if (config.enableScrubbing) {
      const scrubbingProcessor = new ScrubbingSpanProcessor();
      register(scrubbingProcessor);
    }

    // 2. Serialization Span Processor (wraps setAttribute — middle layer)
    //    Serializes objects to JSON strings and truncates values at write time.
    //    Runs before scrubbing so the scrubber receives string values.
    const serializationProcessor = new SerializationSpanProcessor();
    register(serializationProcessor);

    // 3. Span I/O Processor (wraps setAttribute — outermost layer)
    //    Routes IO-related attributes, assembles input/output from gen_ai.*
    //    and traceloop.* keys. Assembled values flow through serialize → scrub.
    const spanIOProcessor = new SpanIOProcessor(config.traceContent);
    register(spanIOProcessor);

    // 4. Instrumentation Span Processor - tags instrumentation name.
    //    Runs AFTER wrappers are in place so its setAttribute calls flow
    //    through the full chain.
    const instrumentationProcessor = new InstrumentationSpanProcessor();
    register(instrumentationProcessor);

    // 5. Session Span Processor - adds session context (session_id, user_id, etc.)
    //    Runs AFTER wrappers so session attributes flow through scrub→serialize.
    const sessionProcessor = new SessionSpanProcessor(config.environment);
    register(sessionProcessor);

    // 6. LLM Trace Identifier Span Processor - marks root spans containing LLM calls.
    //    Uses setAttribute on root span in onEnd (root span is still recording).
    const llmTraceProcessor = new LlmTraceIdentifierSpanProcessor();
    register(llmTraceProcessor);

    // 7. Root Span Processor - tracks root span per trace.
    //    Registered AFTER LlmTraceIdentifierSpanProcessor so onEnd cleanup
    //    runs after LLM annotation is complete.
    const rootSpanProcessor = new RootSpanProcessor();
    register(rootSpanProcessor);

    netraProcessors = added;
    NetraLogger.debug("Custom span processors registered successfully");

    return provider;
  } catch (e) {
    NetraLogger.debug("Failed to add custom span processors:", e);
    return null;
  }
}

/**
 * Uninstrument all active instrumentations
 * Should be called during shutdown
 */
export async function uninstrumentAll(): Promise<void> {
  // Uninstrument custom OpenAI instrumentation
  try {
    if (openAIInstrumentor.isInstrumented()) {
      await openAIInstrumentor.uninstrument();
      NetraLogger.debug("Custom OpenAI instrumentation disabled");
    }
  } catch (e) {
    NetraLogger.debug("Failed to uninstrument OpenAI:", e);
  }

  // Uninstrument custom MistralAI instrumentation
  try {
    if (mistralAIInstrumentor.isInstrumented()) {
      mistralAIInstrumentor.uninstrument();
      NetraLogger.debug("Custom MistralAI instrumentation disabled");
    }
  } catch (e) {
    NetraLogger.debug("Failed to uninstrument MistralAI:", e);
  }

  // Uninstrument custom Groq instrumentation
  try {
    if (groqInstrumentor.isInstrumented()) {
      groqInstrumentor.uninstrument();
      NetraLogger.debug("Custom Groq instrumentation disabled");
    }
  } catch (e) {
    NetraLogger.debug("Failed to uninstrument Groq:", e);
  }

  // Uninstrument custom TypeSafe instrumentation
  try {
    if (typeSafeInstrumentor.isInstrumented()) {
      await typeSafeInstrumentor.uninstrument();
      NetraLogger.debug("Custom TypeSafe instrumentation disabled");
    }
  } catch (e) {
    NetraLogger.debug("Failed to uninstrument TypeSafe:", e);
  }

  // Uninstrument custom Anthropic instrumentation
  try {
    if (anthropicInstrumentor.isInstrumented()) {
      anthropicInstrumentor.uninstrument();
      NetraLogger.debug("Custom Anthropic instrumentation disabled");
    }
  } catch (e) {
    NetraLogger.debug("Failed to uninstrument Anthropic:", e);
  }

  // Uninstrument custom Google GenAI instrumentation
  try {
    if (googleGenAIInstrumentor.isInstrumented()) {
      googleGenAIInstrumentor.uninstrument();
      NetraLogger.debug("Custom Google GenAI instrumentation disabled");
    }
  } catch (e) {
    NetraLogger.debug("Failed to uninstrument Google GenAI:", e);
  }

  // Uninstrument custom Google Generative AI instrumentation
  try {
    if (googleGenerativeAIInstrumentor.isInstrumented()) {
      googleGenerativeAIInstrumentor.uninstrument();
      NetraLogger.debug("Custom Google Generative AI instrumentation disabled");
    }
  } catch (e) {
    NetraLogger.debug("Failed to uninstrument Google Generative AI:", e);
  }

  // Uninstrument custom Langgraph instrumentation
  try {
    if (langgraphInstrumentor.isInstrumented()) {
      await langgraphInstrumentor.uninstrument();
      NetraLogger.debug("Custom Langgraph instrumentation disabled");
    }
  } catch (e) {
    NetraLogger.debug("Failed to uninstrument Langgraph:", e);
  }

  // Uninstrument custom TypeORM instrumentation
  try {
    if (typeORMInstrumentor.isInstrumented()) {
      typeORMInstrumentor.uninstrument();
      NetraLogger.debug("Custom TypeORM instrumentation disabled");
    }
  } catch (e) {
    NetraLogger.debug("Failed to uninstrument TypeORM:", e);
  }

  // Uninstrument custom OpenAI Agents SDK instrumentation
  try {
    if (openaiAgentsInstrumentor.isInstrumented()) {
      openaiAgentsInstrumentor.uninstrument();
      NetraLogger.debug("Custom OpenAI Agents SDK instrumentation disabled");
    }
  } catch (e) {
    NetraLogger.debug("Failed to uninstrument OpenAI Agents SDK:", e);
  }

  // Uninstrument HTTP instrumentation
  try {
    if (_httpInstrumentation) {
      _httpInstrumentation.disable();
      _httpInstrumentation = null;
      NetraLogger.debug("HTTP instrumentation disabled");
    }
  } catch (e) {
    NetraLogger.debug("Failed to uninstrument HTTP:", e);
  }

  // Uninstrument undici/fetch instrumentation
  try {
    if (_undiciInstrumentation) {
      _undiciInstrumentation.disable();
      _undiciInstrumentation = null;
      NetraLogger.debug("Undici/fetch instrumentation disabled");
    }
  } catch (e) {
    NetraLogger.debug("Failed to uninstrument undici:", e);
  }
}
