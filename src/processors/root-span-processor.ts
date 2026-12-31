/// <reference lib="es2021.weakref" />
import { Context, Span, trace } from "@opentelemetry/api";
import { ReadableSpan, SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { NetraLogger } from "../netraLogger";

/** An unfinished root span, held weakly, so one that nothing else uses can be freed. */
interface TrackedRoot {
  readonly traceId: string;
  readonly spanId: string;
  readonly span: WeakRef<Span>;
}

export class RootSpanProcessor implements SpanProcessor {
  /**
   * Upper bound on tracked roots. Past it the oldest is forgotten, which only
   * costs it the annotations looked up by trace id.
   */
  static readonly MAX_TRACKED_ROOTS = 10_000;

  /** The root of a span, for as long as that span is in use. */
  private static _rootOf = new WeakMap<object, Span>();

  private static readonly _rootSpans = new Map<string, Set<TrackedRoot>>();

  /** Every root in `_rootSpans`, oldest first. */
  private static readonly _openRoots = new Set<TrackedRoot>();

  /** Forgets roots that never end and that the app no longer uses (JS-MEM-005). */
  private static readonly _freedRoots = new FinalizationRegistry<TrackedRoot>((root) =>
    RootSpanProcessor._forgetRoot(root),
  );

  static getRootSpan(span: Span | ReadableSpan): Span | undefined {
    const root = RootSpanProcessor._rootOf.get(span);
    if (root) return root;
    const ctx = span.spanContext();
    if (!ctx || !trace.isSpanContextValid(ctx)) return undefined;
    return RootSpanProcessor._onlyOpenRoot(ctx.traceId);
  }

  static setAttributeOnRootSpan(key: string, value: string): void {
    try {
      const active = trace.getActiveSpan();
      if (!active) {
        NetraLogger.warn(`setAttributeOnRootSpan: no active span`);
        return;
      }
      if (!trace.isSpanContextValid(active.spanContext())) {
        NetraLogger.warn(`setAttributeOnRootSpan: active span context is invalid`);
        return;
      }
      const root = RootSpanProcessor.getRootSpan(active);
      if (!root) {
        NetraLogger.warn(`setAttributeOnRootSpan: no root span found for current trace`);
        return;
      }
      root.setAttribute(key, value);
    } catch (e) {
      NetraLogger.error(`setAttributeOnRootSpan: failed to set '${key}':`, e);
    }
  }

  onStart(span: Span, parentContext: Context): void {
    try {
      const ctx = span.spanContext();
      if (!ctx || !trace.isSpanContextValid(ctx)) return;

      if (this._isRootSpan(parentContext)) {
        RootSpanProcessor._rootOf.set(span, span);
        let roots = RootSpanProcessor._rootSpans.get(ctx.traceId);
        if (!roots) {
          roots = new Set();
          RootSpanProcessor._rootSpans.set(ctx.traceId, roots);
        }
        const root: TrackedRoot = { traceId: ctx.traceId, spanId: ctx.spanId, span: new WeakRef(span) };
        roots.add(root);
        RootSpanProcessor._openRoots.add(root);
        RootSpanProcessor._freedRoots.register(span, root);
        if (RootSpanProcessor._openRoots.size > RootSpanProcessor.MAX_TRACKED_ROOTS) {
          const oldest = RootSpanProcessor._openRoots.values().next().value;
          if (oldest) RootSpanProcessor._forgetRoot(oldest);
        }
        return;
      }

      const parent = trace.getSpan(parentContext);
      const root =
        (parent && RootSpanProcessor._rootOf.get(parent)) ??
        // Unknown parent (e.g. trace.setSpanContext): use the trace's root only if it is unambiguous.
        RootSpanProcessor._onlyOpenRoot(ctx.traceId);
      if (root) RootSpanProcessor._rootOf.set(span, root);
    } catch (e) {
      NetraLogger.warn("RootSpanProcessor.onStart: unexpected error:", e);
    }
  }

  onEnd(span: ReadableSpan): void {
    try {
      const ctx = span.spanContext();
      if (!ctx || !trace.isSpanContextValid(ctx)) return;
      const roots = RootSpanProcessor._rootSpans.get(ctx.traceId);
      if (!roots) return;
      for (const root of roots) {
        if (root.spanId === ctx.spanId) {
          RootSpanProcessor._forgetRoot(root);
          break;
        }
      }
    } catch (e) {
      NetraLogger.warn("RootSpanProcessor.onEnd: unexpected error:", e);
    }
  }

  shutdown(): Promise<void> {
    RootSpanProcessor._rootSpans.clear();
    RootSpanProcessor._openRoots.clear();
    RootSpanProcessor._rootOf = new WeakMap();
    return Promise.resolve();
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  private static _forgetRoot(root: TrackedRoot): void {
    RootSpanProcessor._openRoots.delete(root);
    const roots = RootSpanProcessor._rootSpans.get(root.traceId);
    if (!roots) return;
    roots.delete(root);
    if (roots.size === 0) RootSpanProcessor._rootSpans.delete(root.traceId);
  }

  private static _onlyOpenRoot(traceId: string): Span | undefined {
    let only: Span | undefined;
    for (const root of RootSpanProcessor._rootSpans.get(traceId) ?? []) {
      const span = root.span.deref();
      if (!span) continue;
      if (only) return undefined;
      only = span;
    }
    return only;
  }

  private _isRootSpan(parentContext: Context | undefined): boolean {
    const parentSpan = parentContext ? trace.getSpan(parentContext) : undefined;
    if (!parentSpan) return true;
    const parentCtx = parentSpan.spanContext();
    // A remote parent means this span is the local root in this process.
    return !parentCtx || !trace.isSpanContextValid(parentCtx) || parentCtx.isRemote === true;
  }
}
