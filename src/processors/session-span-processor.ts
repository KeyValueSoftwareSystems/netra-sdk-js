import { context, Context, createContextKey, propagation, Span } from "@opentelemetry/api";
import { ReadableSpan, SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { Config } from "../config";
import { NetraLogger } from "../netraLogger";
import { SessionManager } from "../session-manager";

/**
 * Get the registered OTel context manager.
 * Skips NOOP_CONTEXT_MANAGER (returned when nothing is registered) and falls back
 * to inspecting the OTel global state to handle multiple @opentelemetry/api instances.
 */
function getContextManager(): any {
  try {
    // 1. Try the ContextAPI's delegate — but only if it's a real manager (has _asyncLocalStorage)
    if ((context as any)._getContextManager) {
      const manager = (context as any)._getContextManager();
      if (manager?._asyncLocalStorage != null) {
        return manager;
      }
    }

    // 2. Fallback: read from OTel's globalThis symbol — handles multiple @opentelemetry/api copies.
    // OTel stores { context: ContextAPI, ... } keyed by Symbol('opentelemetry.js.api.<version>').
    // The registered context manager lives at ContextAPI._delegate.
    const globalSymbols = Object.getOwnPropertySymbols(globalThis);
    const otelSymbol = globalSymbols.find(s => s.toString().includes('opentelemetry.js.api'));
    if (otelSymbol) {
      const delegate = (globalThis as any)[otelSymbol]?.context?._delegate;
      if (delegate?._asyncLocalStorage != null) {
        return delegate;
      }
    }

    return null;
  } catch (e) {
    return null;
  }
}

/**
 * Binds newContext as the active context for the current async resource.
 */
function safeEnterWith(newContext: Context): boolean {
  const contextManager = getContextManager();

  if (!contextManager) {
    return false;
  }

  // AsyncLocalStorageContextManager v2.x has no direct enterWith — go through _asyncLocalStorage
  if (typeof contextManager._asyncLocalStorage?.enterWith === 'function') {
    contextManager._asyncLocalStorage.enterWith(newContext);
    return true;
  }

  // Future-proof: some managers may expose enterWith directly
  if (typeof contextManager.enterWith === 'function') {
    contextManager.enterWith(newContext);
    return true;
  }

  NetraLogger.warn("SessionSpanProcessor: enterWith not available on context manager; session values will not be applied.");
  return false;
}

export type SessionKey = "session_id" | "user_id" | "tenant_id";
export const CUSTOM_KEYS_BAGGAGE_KEY = "custom_keys";
export const CUSTOM_BAGGAGE_PREFIX = "custom.";
export type SessionValues = Readonly<Partial<Record<SessionKey, string>>>;

/** Shared by all code of one request, `withSession` call or test item: a setter anywhere in it changes `values`. */
interface SessionScope {
  values: SessionValues;
}

// Not baggage: only NetraBaggagePropagator moves identity on or off the wire, per its policy.
const SESSION_SCOPE_CONTEXT_KEY = createContextKey("netra.session_scope");
// Values set outside any scope. Immutable: a shared object here would let one job change another's identity.
const UNSCOPED_SESSION_CONTEXT_KEY = createContextKey("netra.session");

function getSessionScope(ctx: Context): SessionScope | undefined {
  return ctx.getValue(SESSION_SCOPE_CONTEXT_KEY) as SessionScope | undefined;
}

export function getSessionValues(ctx: Context = context.active()): SessionValues {
  return (
    getSessionScope(ctx)?.values ??
    (ctx.getValue(UNSCOPED_SESSION_CONTEXT_KEY) as SessionValues | undefined) ??
    {}
  );
}

/**
 * Returns `ctx` with a new session scope that starts with the values `ctx` has.
 * In `values`, a string replaces a value, `""` removes it and `undefined` keeps it.
 */
export function contextWithSessionScope(ctx: Context, values: SessionValues = {}): Context {
  const merged: Partial<Record<SessionKey, string>> = { ...getSessionValues(ctx) };
  for (const [key, value] of Object.entries(values) as [SessionKey, string | undefined][]) {
    if (value) merged[key] = value;
    else if (value === "") delete merged[key];
  }
  const scope: SessionScope = { values: merged };
  return ctx.setValue(SESSION_SCOPE_CONTEXT_KEY, scope);
}

/**
 * Sets a value for the rest of the current scope. Outside a scope it uses
 * enterWith, so only the current async flow and work started from it see it.
 */
export function setSessionValue(key: SessionKey, value: string): boolean {
  try {
    const ctx = context.active();
    const scope = getSessionScope(ctx);
    const values = { ...getSessionValues(ctx), [key]: value };
    if (scope) {
      scope.values = values;
      return true;
    }
    return safeEnterWith(ctx.setValue(UNSCOPED_SESSION_CONTEXT_KEY, values));
  } catch (e) {
    NetraLogger.debug("SessionSpanProcessor: failed to set session value:", e);
    return false;
  }
}

export function getSessionValue(key: SessionKey): string | undefined {
  try {
    return getSessionValues()[key];
  } catch {
    return undefined;
  }
}

/**
 * Clear the session values of the current scope, or of the current async flow outside a scope.
 */
export function clearSessionValues(): void {
  try {
    const scope = getSessionScope(context.active());
    if (scope) scope.values = {};
    else safeEnterWith(context.active().deleteValue(UNSCOPED_SESSION_CONTEXT_KEY));
  } catch (e) {
    NetraLogger.warn("SessionSpanProcessor: Failed to clear session values:", e);
  }
}

export class SessionSpanProcessor implements SpanProcessor {
  private readonly environment: string;

  constructor(environment: string = "local") {
    this.environment = environment;
  }

  /**
   * Called when a span starts. Adds session and entity context attributes.
   */
  onStart(span: Span, parentContext: Context): void {
    try {
      // Add library metadata
      span.setAttribute("library.name", Config.LIBRARY_NAME);
      span.setAttribute("library.version", Config.LIBRARY_VERSION);
      span.setAttribute("sdk.name", Config.SDK_NAME);

      const ctx = parentContext || context.active();
      const session = getSessionValues(ctx);

      if (session.session_id) {
        span.setAttribute(`${Config.LIBRARY_NAME}.session_id`, session.session_id);
      }
      if (session.user_id) {
        span.setAttribute(`${Config.LIBRARY_NAME}.user_id`, session.user_id);
      }
      if (session.tenant_id) {
        span.setAttribute(`${Config.LIBRARY_NAME}.tenant_id`, session.tenant_id);
      }

      const baggage = propagation.getBaggage(ctx);
      const customKeys = baggage?.getEntry(CUSTOM_KEYS_BAGGAGE_KEY)?.value;
      if (customKeys) {
        for (const rawKey of customKeys.split(",")) {
          const key = rawKey.trim();
          const value = key ? baggage?.getEntry(`${CUSTOM_BAGGAGE_PREFIX}${key}`)?.value : undefined;
          if (value) {
            span.setAttribute(`${Config.LIBRARY_NAME}.custom.${key}`, value);
          }
        }
      }

      // Add entity attributes from SessionManager (workflow, task, agent context)
      const entityAttributes = SessionManager.getCurrentEntityAttributes();
      for (const [attrKey, attrValue] of Object.entries(entityAttributes)) {
        span.setAttribute(attrKey, attrValue);
      }
    } catch (e) {
      NetraLogger.error("SessionSpanProcessor: Error setting span attributes:", e);
    }
  }

  /**
   * Called when a span ends. No-op for this processor.
   */
  onEnd(_span: ReadableSpan): void {
    // No-op
  }

  /**
   * Shuts down the processor.
   */
  shutdown(): Promise<void> {
    return Promise.resolve();
  }

  /**
   * Forces a flush of any pending spans.
   */
  forceFlush(): Promise<void> {
    return Promise.resolve();
  }
}
