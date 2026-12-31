/**
 * Netra SDK - Main entry point
 * A comprehensive TypeScript/JavaScript SDK for AI application observability
 * Built on top of OpenTelemetry and Traceloop
 */

import { context, trace } from "@opentelemetry/api";
import { createRequire } from "module";
import { Prompts, Dashboard, Evaluation, Usage, Models } from "./api";
import { Config, NetraConfig } from "./config";
import {
  abortPendingExports,
  initInstrumentations,
  instrumentationsReady,
  isOutboundHttpInstrumented,
  reportLostSpans,
  settlePendingExports,
  uninstrumentAll,
} from "./instrumentation";
import { NetraLogger } from "./netraLogger";
import {
  clearSessionValues,
  contextWithSessionScope,
  setSessionValue,
  withBlockedSpansLocal,
} from "./processors";
import {
  FLUSH_TIMEOUT_MS,
  registerExitTask,
  settleOtherExitTasks,
  type ExitTask,
} from "./shutdown-registry";
import { ConversationType, SessionManager } from "./session-manager";
import { Simulation } from "./simulation";
import { SpanWrapper } from "./span-wrapper";
import { Tracer } from "./tracer";
import { SpanType, SpanCallback, SpanOptions, SpanAttributes } from "./types";
import { wrapResponse } from "./utils/response-handler";
import { configureBaggagePolicy } from "./utils/netra-baggage-propagator";

export {
  Config,
  DEFAULT_INSTRUMENTS,
  DEFAULT_INSTRUMENTS_FOR_ROOT,
  NetraInstruments,
} from "./config";
export { agent, span, task, workflow } from "./decorators";
export {
  InstrumentationSpanProcessor,
  ScrubbingSpanProcessor,
  SerializationSpanProcessor,
  SessionSpanProcessor,
  SpanIOProcessor,
} from "./processors";
export { safeStringify, TruncatingSerializer } from "./utils/serialization";
export type { SafeStringifyOptions } from "./utils/serialization";
export { ConversationType } from "./session-manager";
export { SpanType } from "./types";
export type { ActionModel, UsageModel, SpanOptions } from "./types";
// Expose provider instrumentors for advanced usage/testing
export { mistralAIInstrumentor } from "./instrumentation/mistralai";
export {
  NetraOpenAIAgentsInstrumentor,
  openaiAgentsInstrumentor,
  NetraAgentsTracingProcessor,
} from "./instrumentation/openai-agents";

// Export API types and classes
export {
  Aggregation,
  ChartType,
  // Dashboard API
  Dashboard,
  DimensionField,
  EntryStatus,
  // Evaluation API
  Evaluation,
  FilterField,
  FilterType,
  GroupBy,
  Measure,
  metadataField,
  Operator,
  RunEntryContext,
  RunStatus,
  Scope,
  // Usage API
  Usage,
  // Prompts API
  Prompts,
  PROMPT_CACHE_TTL_SECONDS,
  // Models API
  Models,
  MODEL_PRICING_CACHE_TTL_SECONDS,
} from "./api";

export type {
  // Dashboard API
  CategoricalDataPoint,
  // Evaluation API
  CreateDatasetParams,
  DashboardData,
  Dataset,
  DatasetEntry,
  DatasetItem,
  Dimension,
  DimensionValue,
  EvaluationScore,
  EvaluatorFunction,
  Filter,
  FilterConfig,
  // Usage API
  ListSpansParams,
  ListTracesParams,
  Metrics,
  NumberResponse,
  QueryDataParams,
  QueryResponse,
  Run,
  SessionDetailsResponse,
  SessionDetailsToolCall,
  SessionDetailsTrace,
  SessionUsageData,
  SpansPage,
  TaskFunction,
  TenantUsageData,
  TestSuiteResult,
  TimeRange,
  TimeSeriesDataPoint,
  TimeSeriesResponse,
  TimeSeriesWithDimension,
  TracesPage,
  TraceSpan,
  TraceSummary,
  GetPromptParams,
  PromptResponse,
  // Models API
  GetModelPricingParams,
  ModelPrice,
  ModelPricing,
} from "./api";

// Export simulation types and classes
export { BaseTask, Simulation } from "./simulation";
export type {
  AfterAllFn,
  AfterFn,
  BeforeAllFn,
  BeforeFn,
  ConversationResponse,
  ConversationResult,
  InitializeRunResult,
  ProcessedFile,
  SimulationHooks,
  SimulationItem,
  SimulationOptions,
  SimulationResult,
  TaskResult,
} from "./simulation";
export * from "./exporters";

// Context propagation helpers for distributed tracing
export {
  netraExpressMiddleware,
  runWithExtractedContext,
} from "./utils/context-propagation";

// The setter warning below fires on every call in an unsupported setup (one per
// request on a server), so it is printed only once per process.
let warnedNoContextManager = false;

export class Netra {
  private static _SDK_NAME = "netra_sdk";

  private static _initialized = false;
  /** True while init() waits for Traceloop, which only happens in a bundled app. */
  private static _starting = false;
  private static _config: Config | undefined;
  private static _tracer: any;
  private static _metricsEnabled = false;
  private static _shutdownPromise: Promise<void> | undefined;
  private static _unregisterFlush: (() => void) | undefined;
  private static readonly _flushTask: ExitTask = () => this.shutdown();
  private static _beforeExit: (() => void) | undefined;

  static usage: Usage;
  static evaluation: Evaluation;
  static dashboard: Dashboard;
  static simulation: Simulation;
  static prompts: Prompts;
  static models: Models;

  static getConfig(): Config {
    if (!this._config) {
      throw new Error("Netra SDK not initialized. Call Netra.init() first.");
    }
    return this._config;
  }

  static isInitialized(): boolean {
    return this._initialized;
  }

  /**
   * Initialize the Netra SDK.
   */
  static async init(config: NetraConfig = {}): Promise<void> {
    // Let an in-flight shutdown finish so it can't tear down this new init.
    if (this._shutdownPromise) {
      await this._shutdownPromise;
    }
    if (this._initialized || this._starting) {
      NetraLogger.notice("warn", "Netra.init() called more than once; ignoring subsequent calls.");
      return;
    }

    const cfg = new Config(config);
    this._config = cfg;

    // Wire the logger before anything else so all modules respect debugMode.
    NetraLogger.setDebugMode(cfg.debugMode);

    configureBaggagePolicy({
      propagateHosts: cfg.propagateBaggageHosts,
      trustInbound: cfg.trustInboundBaggage,
    });

    // Initialize instrumentations and get effective provider
    const started = initInstrumentations(
      cfg,
      config.instruments,
      config.blockInstruments,
      config.rootInstruments,
    );
    let effectiveProvider: Awaited<typeof started>;
    if (started instanceof Promise) {
      this._starting = true;
      try {
        effectiveProvider = await started;
      } finally {
        this._starting = false;
      }
    } else {
      // No await here, so spans started right after an init() that the app does not await are recorded.
      effectiveProvider = started;
    }

    if (cfg.propagateBaggageHosts.length > 0 && !isOutboundHttpInstrumented()) {
      NetraLogger.notice(
        "warn",
        "NETRA_PROPAGATE_BAGGAGE_HOSTS is set, but the user, session and tenant can't be shared with other services because HTTP tracing is off. Enable the HTTP instrument and install @opentelemetry/instrumentation-http (and @opentelemetry/instrumentation-undici for fetch).",
      );
    }

    // Create the tracer
    const tracer = new Tracer(cfg, effectiveProvider);
    this._tracer = tracer.tracer;

    try {
      this.usage = new Usage(cfg);
    } catch (e) {
      NetraLogger.warn("Netra: failed to initialize usage client:", e);
    }

    try {
      this.evaluation = new Evaluation(cfg);
    } catch (e) {
      NetraLogger.warn("Netra: failed to initialize evaluation client:", e);
    }

    try {
      this.dashboard = new Dashboard(cfg);
    } catch (e) {
      NetraLogger.warn("Netra: failed to initialize dashboard client:", e);
    }

    try {
      this.simulation = new Simulation(cfg);
    } catch (e) {
      NetraLogger.warn("Netra: failed to initialize simulation client:", e);
    }

    try {
      this.prompts = new Prompts(cfg);
    } catch (e) {
      NetraLogger.warn("Netra: failed to initialize prompts client:", e);
    }

    try {
      this.models = new Models(cfg);
    } catch (e) {
      NetraLogger.warn("Netra: failed to initialize models client:", e);
    }

    this._initialized = true;
    NetraLogger.info("Netra successfully initialized.");

    {
      let pkgVersion = Config.LIBRARY_VERSION;
      let pkgPath = "unknown";
      try {
        const req = createRequire(import.meta.url);
        pkgPath = req.resolve("../package.json");
        const pkg = req("../package.json");
        pkgVersion = pkg?.version || pkgVersion;
      } catch {
        // keep defaults
      }
      NetraLogger.debug(
        `SDK version=${pkgVersion} libraryVersion=${Config.LIBRARY_VERSION} build=langgraph-parenting-v3 packageJson=${pkgPath}`,
      );
    }

    if (config.registerShutdownHooks !== false) {
      this._registerShutdownHooks();
    }

    // Wait for all async instrumentations to be ready
    await instrumentationsReady;
  }

  /**
   * Flush spans when the host process is going away, without taking over
   * the process lifecycle: the SDK never decides when (or with which code)
   * the process exits. Once flushed, if no other listener is handling the
   * event, Node's default behaviour is restored (the signal is re-raised so
   * the exit code is 128+n; an uncaught exception exits with code 1).
   */
  private static _registerShutdownHooks(): void {
    if (this._unregisterFlush) {
      return;
    }

    // The signal / crash paths are arbitrated by the shutdown registry, which
    // owns the listeners for every part of the SDK so that no two of them race
    // each other to re-raise.
    this._unregisterFlush = registerExitTask(this._flushTask);

    // `beforeExit` stays here deliberately. It fires on a benign loop drain and
    // makes no exit-code decision, so it is not part of what the registry
    // arbitrates; routing it through there would also let a normal idle moment
    // consume tasks that are meant to run only when the process is dying.
    const beforeExit = () => {
      void this.shutdown();
    };
    this._beforeExit = beforeExit;
    process.once("beforeExit", beforeExit);
  }

  private static _removeShutdownHooks(): void {
    this._unregisterFlush?.();
    this._unregisterFlush = undefined;
    if (this._beforeExit) {
      process.removeListener("beforeExit", this._beforeExit);
      this._beforeExit = undefined;
    }
  }

  /**
   * Flush pending spans and release SDK resources. Safe to call more than
   * once and from several places at the same time (e.g. the app's own SIGTERM
   * handler while the SDK's hook is also flushing): concurrent callers share
   * the same in-flight shutdown and all resolve once it has finished.
   */
  static shutdown(): Promise<void> {
    if (this._shutdownPromise) {
      return this._shutdownPromise;
    }
    if (!this._initialized) {
      return Promise.resolve();
    }
    this._shutdownPromise = this._shutdown().finally(() => {
      this._shutdownPromise = undefined;
    });
    return this._shutdownPromise;
  }

  private static async _shutdown(): Promise<void> {
    this._removeShutdownHooks();

    // Unpatch any monkey-patched instrumentations first
    try {
      await uninstrumentAll();
    } catch (e) {
      NetraLogger.error("Error during uninstrumentAll:", e);
    }

    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      // The global provider is OTel's ProxyTracerProvider, which has neither
      // forceFlush nor shutdown; the real provider is its delegate.
      const globalProvider = trace.getTracerProvider() as any;
      const traceProvider =
        typeof globalProvider.getDelegate === "function"
          ? globalProvider.getDelegate()
          : globalProvider;
      // Flush only, never shut the provider down: Traceloop's initialize() is
      // one-shot per process, so a later Netra.init() reuses this provider and
      // would otherwise export nothing.
      const flushPromise = (async () => {
        try {
          if (typeof traceProvider?.forceFlush === "function") {
            await traceProvider.forceFlush();
          }
        } finally {
          // The first batch that fails ends the flush, while others are still being sent.
          await settlePendingExports();
        }
      })();

      const flushed = await Promise.race([
        flushPromise.then(() => true),
        new Promise<boolean>((resolve) => {
          flushTimer = setTimeout(() => resolve(false), FLUSH_TIMEOUT_MS);
          // Cleared below. Not unref'd: a retry waiting for its backoff does not keep the process alive.
        }),
      ]);
      if (!flushed) {
        // The endpoint did not answer within the budget. An open upload would
        // keep the event loop, and so the process, alive (JS-PERF-003).
        await abortPendingExports();
      }
    } catch (e) {
      NetraLogger.error("Error during Netra trace shutdown:", e);
    } finally {
      clearTimeout(flushTimer);
    }
    try {
      reportLostSpans();
    } catch (e) {
      NetraLogger.error("Error reporting lost spans:", e);
    }

    try {
      this.prompts?.clearCache();
      this.models?.clearCache();
    } catch (e) {
      NetraLogger.error("Error clearing SDK API caches:", e);
    }

    // Wait for the other registered exit tasks (e.g. a simulation marking its
    // run failed) before resolving. Applications shut down with
    // `await Netra.shutdown(); process.exit(0)`, so resolving early would let
    // them exit while a sibling task is still mid-request.
    try {
      await settleOtherExitTasks(this._flushTask);
    } catch (e) {
      NetraLogger.error("Error awaiting pending shutdown tasks:", e);
    }

    this._initialized = false;
    this._tracer = undefined;
  }

  static getTraceId(): string | undefined {
    return SessionManager.getTraceId();
  }

  static setInput(value: any): void {
    SessionManager.setInput(value);
  }

  static setOutput(value: any): void {
    SessionManager.setOutput(value);
  }

  static setRootInput(value: any): void {
    SessionManager.setRootInput(value);
  }

  static setRootOutput(value: any): void {
    SessionManager.setRootOutput(value);
  }

  /**
   * Run `fn`, and everything it awaits, with its own session, user and tenant,
   * and return its result. Use it for background jobs and workers, and for
   * parallel branches that need their own user.
   *
   * A missing field keeps the outer value and `""` means no value. Setters and
   * `clearSession` inside `fn` do not affect the code outside.
   */
  static withSession<T>(
    values: { sessionId?: string; userId?: string; tenantId?: string },
    fn: () => T,
  ): T {
    const ctx = contextWithSessionScope(context.active(), {
      session_id: Netra._sessionField("sessionId", values?.sessionId),
      user_id: Netra._sessionField("userId", values?.userId),
      tenant_id: Netra._sessionField("tenantId", values?.tenantId),
    });
    return context.with(ctx, fn);
  }

  /** A field that is not a string counts as no value, so work never runs under the outer identity by mistake. */
  private static _sessionField(field: string, value: unknown): string | undefined {
    if (value === undefined || typeof value === "string") return value;
    NetraLogger.notice(
      "error",
      `withSession: ${field} must be a string, got ${value === null ? "null" : typeof value}; no ${field} is recorded.`,
    );
    return "";
  }

  /**
   * Clear the session, user and tenant of the current request or `withSession`
   * callback. Outside both, clears them for the rest of the current async flow.
   */
  static clearSession(): void {
    clearSessionValues();
  }

  private static _applySessionValue(
    method: string,
    key: "session_id" | "user_id" | "tenant_id",
    value: string,
  ): void {
    if (!setSessionValue(key, value) && !warnedNoContextManager) {
      warnedNoContextManager = true;
      NetraLogger.notice(
        "warn",
        `${method}: the value was applied only to the current span. Call ${method}() after Netra.init(), or use Netra.withSession() if your app sets up its own OpenTelemetry context manager. This warning is shown once.`,
      );
    }
  }

  /** Set the session for the rest of the current request or `withSession` callback, wherever in it this is called. In jobs and scripts use `Netra.withSession()`. */
  static setSessionId(sessionId: string): void {
    if (typeof sessionId !== "string") {
      NetraLogger.notice("error", `setSessionId: sessionId must be a string, got ${typeof sessionId}`);
      return;
    }
    if (sessionId) {
      Netra._applySessionValue("setSessionId", "session_id", sessionId);
      SessionManager.setAttributeOnActiveSpan(
        `${Config.LIBRARY_NAME}.session_id`,
        sessionId,
      );
    } else {
      NetraLogger.notice("warn", "setSessionId: Session ID must be provided for setting session_id.");
    }
  }

  /** Set the user for the rest of the current request or `withSession` callback, wherever in it this is called. In jobs and scripts use `Netra.withSession()`. */
  static setUserId(userId: string): void {
    if (typeof userId !== "string") {
      NetraLogger.notice("error", `setUserId: userId must be a string, got ${typeof userId}`);
      return;
    }
    if (userId) {
      Netra._applySessionValue("setUserId", "user_id", userId);
      SessionManager.setAttributeOnActiveSpan(
        `${Config.LIBRARY_NAME}.user_id`,
        userId,
      );
    } else {
      NetraLogger.notice("warn", "setUserId: User ID must be provided for setting user_id.");
    }
  }

  /** Set the tenant for the rest of the current request or `withSession` callback, wherever in it this is called. In jobs and scripts use `Netra.withSession()`. */
  static setTenantId(tenantId: string): void {
    if (typeof tenantId !== "string") {
      NetraLogger.notice("error", `setTenantId: tenantId must be a string, got ${typeof tenantId}`);
      return;
    }
    if (tenantId) {
      Netra._applySessionValue("setTenantId", "tenant_id", tenantId);
      SessionManager.setAttributeOnActiveSpan(
        `${Config.LIBRARY_NAME}.tenant_id`,
        tenantId,
      );
    } else {
      NetraLogger.notice("warn", "setTenantId: Tenant ID must be provided for setting tenant_id.");
    }
  }

  /**
   * Set a custom attribute on the current active span
   */
  static setCustomAttributes(key: string, value: any): void {
    if (key && value !== undefined && value !== null) {
      SessionManager.setAttributeOnActiveSpan(
        `${Config.LIBRARY_NAME}.custom.${key}`,
        value,
      );
    } else {
      NetraLogger.notice("warn", "Both key and value must be provided for custom attributes.");
    }
  }

  /**
   * Set custom event in the current active span
   */
  static setCustomEvent(
    eventName: string,
    attributes: Record<string, any>,
  ): void {
    if (eventName && attributes) {
      SessionManager.setCustomEvent(eventName, attributes);
    } else {
      NetraLogger.notice("warn", "Both eventName and attributes must be provided for custom events.");
    }
  }

  /**
   * Append a conversation entry to the current active span
   */
  static addConversation(
    conversationType: ConversationType,
    role: string,
    content: string | Record<string, any>,
  ): void {
    SessionManager.addConversation(conversationType, role, content);
  }

  static startSpan(name: string): SpanWrapper;
  static startSpan(name: string, options: SpanOptions): SpanWrapper;
  static startSpan(name: string, options?: SpanOptions): SpanWrapper {
    const attributes = options?.attributes ?? {};
    const moduleName = options?.moduleName ?? this._SDK_NAME;
    const spanType = options?.asType ?? SpanType.SPAN;

    return new SpanWrapper(
      name,
      attributes,
      moduleName,
      spanType,
      this._tracer,
      options?.blockedSpans,
    ).start();
  }

  static startActiveSpan<T>(name: string, fn: SpanCallback<T>): T;
  static startActiveSpan<T>(name: string, options: SpanOptions, fn: SpanCallback<T>): T;
  static startActiveSpan<T>(
    name: string,
    optionsOrFn: SpanOptions | SpanCallback<T>,
    fn?: SpanCallback<T>,
  ): T {
    let attributes: SpanAttributes = {};
    let moduleName = this._SDK_NAME;
    let spanType: SpanType = SpanType.SPAN;
    let callback: SpanCallback<T>;

    if (typeof optionsOrFn === "function") {
      callback = optionsOrFn;
    } else {
      attributes = optionsOrFn.attributes ?? {};
      moduleName = optionsOrFn.moduleName ?? this._SDK_NAME;
      spanType = optionsOrFn.asType ?? SpanType.SPAN;
      callback = fn!;
    }

    const blockedSpans = typeof optionsOrFn === "function"
      ? undefined
      : optionsOrFn.blockedSpans;

    const spanWrapper = new SpanWrapper(
      name,
      attributes,
      moduleName,
      spanType,
      this._tracer,
      blockedSpans,
    ).start();

    return spanWrapper.withActive(() => {
      let result: T;
      try {
        result = callback(spanWrapper);
      } catch (e) {
        spanWrapper.setError(e instanceof Error ? e.message : String(e));
        spanWrapper.end();
        throw e;
      }

      return wrapResponse(result, {
        withContext: (fn) => spanWrapper.withActive(fn),
        onError: (e) =>
          spanWrapper.setError(e instanceof Error ? e.message : String(e)),
        finalize: (end) => {
          if (end === "cancelled" || end === "unknown") spanWrapper.setWithoutOutcome(end);
          spanWrapper.end();
        },
      }) as T;
    });
  }

  static withBlockedSpansLocal = withBlockedSpansLocal;
}

export default Netra;
