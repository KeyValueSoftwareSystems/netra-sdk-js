import {
  Baggage,
  Context,
  propagation,
  SpanKind,
  TextMapGetter,
  TextMapPropagator,
  TextMapSetter,
  trace,
} from "@opentelemetry/api";
import { W3CBaggagePropagator } from "@opentelemetry/core";
import { NetraLogger } from "../netraLogger";
import {
  contextWithSessionScope,
  CUSTOM_BAGGAGE_PREFIX,
  CUSTOM_KEYS_BAGGAGE_KEY,
  getSessionValues,
  SessionKey,
} from "../processors/session-span-processor";

const RESERVED_BAGGAGE_PREFIX = "netra.";
const SESSION_BAGGAGE_KEYS: readonly SessionKey[] = ["session_id", "user_id", "tenant_id"];

export interface BaggagePolicy {
  propagateHosts: string[];
  trustInbound: boolean;
}

interface BaggagePolicyState {
  policy: BaggagePolicy;
  inboundIdentityNoticeLogged: boolean;
}

// Global, because the ES module and CommonJS copies of the SDK can both be loaded: the first one's
// propagator is installed, and `Netra.init()` may run in the other.
const POLICY_STATE_KEY = Symbol.for("netra.baggage_policy");
const globalState = globalThis as { [POLICY_STATE_KEY]?: BaggagePolicyState };
const state: BaggagePolicyState = (globalState[POLICY_STATE_KEY] ??= {
  policy: { propagateHosts: [], trustInbound: false },
  inboundIdentityNoticeLogged: false,
});

/** Lowercase, without a trailing dot, and without the brackets a URL puts around an IPv6 address. */
function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/\.+$/, "").replace(/^\[(.*)\]$/, "$1");
}

export function configureBaggagePolicy(next: Partial<BaggagePolicy>): void {
  state.policy = {
    propagateHosts: (next.propagateHosts ?? []).map(normalizeHost).filter(Boolean),
    trustInbound: next.trustInbound === true,
  };
  state.inboundIdentityNoticeLogged = false;
}

function isReservedKey(key: string): boolean {
  return key.toLowerCase().startsWith(RESERVED_BAGGAGE_PREFIX);
}

function isSessionKey(key: string): key is SessionKey {
  return (SESSION_BAGGAGE_KEYS as readonly string[]).includes(key);
}

function isCustomKey(key: string): boolean {
  return key === CUSTOM_KEYS_BAGGAGE_KEY || key.startsWith(CUSTOM_BAGGAGE_PREFIX);
}

function isIdentityKey(key: string): boolean {
  return isSessionKey(key) || isCustomKey(key);
}

function withoutEntries(ctx: Context, baggage: Baggage, keys: string[]): Context {
  if (keys.length === 0) return ctx;
  const cleaned = baggage.removeEntries(...keys);
  return cleaned.getAllEntries().length > 0
    ? propagation.setBaggage(ctx, cleaned)
    : propagation.deleteBaggage(ctx);
}

function keysWhere(baggage: Baggage, test: (key: string) => boolean): string[] {
  return baggage
    .getAllEntries()
    .map(([key]) => key)
    .filter(test);
}

export function stripReservedBaggage(ctx: Context): Context {
  const baggage = propagation.getBaggage(ctx);
  if (!baggage) return ctx;
  return withoutEntries(ctx, baggage, keysWhere(baggage, isReservedKey));
}

function hostnameOf(url: unknown): string | undefined {
  if (typeof url !== "string") return undefined;
  try {
    return new URL(url).hostname || undefined;
  } catch {
    return undefined;
  }
}

// Destination host from the client span the http/undici instrumentations start before injecting.
function destinationHost(ctx: Context): string | undefined {
  const span = trace.getSpan(ctx) as any;
  if (span?.kind !== SpanKind.CLIENT && span?.kind !== SpanKind.PRODUCER) return undefined;
  const attrs = span.attributes as Record<string, unknown> | undefined;
  if (!attrs) return undefined;
  // The host the socket connects to. The URL can name another one, so it is only for spans without these.
  for (const key of ["server.address", "net.peer.name"]) {
    const host = attrs[key];
    if (typeof host === "string" && host) return host;
  }
  return hostnameOf(attrs["url.full"]) ?? hostnameOf(attrs["http.url"]);
}

export function isBaggageHostAllowed(host: string | undefined): boolean {
  if (!host || state.policy.propagateHosts.length === 0) return false;
  const normalizedHost = normalizeHost(host);
  if (!normalizedHost) return false;
  return state.policy.propagateHosts.some(
    (entry) => normalizedHost === entry || normalizedHost.endsWith(`.${entry}`),
  );
}

function logInboundIdentityIgnored(keys: string[]): void {
  if (state.inboundIdentityNoticeLogged) return;
  state.inboundIdentityNoticeLogged = true;
  // The caller chooses the text of custom keys, so it could forge log lines with them.
  const names = new Set(keys.map((key) => (isSessionKey(key) ? key : `${CUSTOM_BAGGAGE_PREFIX}*`)));
  NetraLogger.notice(
    "warn",
    `A calling service sent a user, session, tenant or custom attributes (${[...names].sort().join(", ")}), which was not used. To record requests under the values your own services send, set NETRA_TRUST_INBOUND_BAGGAGE=true on this service. This message is shown once.`,
  );
}

/** Marks Netra's propagator, also one from another loaded copy of the SDK. */
export const NETRA_PROPAGATOR = Symbol.for("netra.baggage_propagator");

/**
 * Wraps the propagator that reads and writes the headers. Applies Netra's
 * rules to the baggage on both sides, and gives every extracted context its
 * own session scope.
 */
export class NetraBaggagePropagator implements TextMapPropagator {
  readonly [NETRA_PROPAGATOR] = true;

  constructor(private readonly inner: TextMapPropagator = new W3CBaggagePropagator()) {}

  inject(ctx: Context, carrier: unknown, setter: TextMapSetter): void {
    let out = stripReservedBaggage(ctx);
    const baggage = propagation.getBaggage(out) ?? propagation.createBaggage();

    if (isBaggageHostAllowed(destinationHost(ctx))) {
      let withIdentity = baggage;
      for (const [key, value] of Object.entries(getSessionValues(ctx))) {
        if (value) withIdentity = withIdentity.setEntry(key, { value });
      }
      if (withIdentity.getAllEntries().length > 0) {
        out = propagation.setBaggage(out, withIdentity);
      }
    } else {
      out = withoutEntries(out, baggage, keysWhere(baggage, isIdentityKey));
    }

    this.inner.inject(out, carrier, setter);
  }

  extract(ctx: Context, carrier: unknown, getter: TextMapGetter): Context {
    const extracted = this.inner.extract(ctx, carrier, getter);
    const own = propagation.getBaggage(ctx);
    const inbound = propagation.getBaggage(extracted);
    if (!inbound || inbound === own) {
      return contextWithSessionScope(stripReservedBaggage(extracted));
    }

    const callerKeys = keysWhere(inbound, isIdentityKey);
    const session: Partial<Record<SessionKey, string>> = {};
    let baggage = inbound;

    if (callerKeys.length > 0 && !state.policy.trustInbound) {
      logInboundIdentityIgnored(callerKeys);
      baggage = baggage.removeEntries(...callerKeys);
    } else if (callerKeys.length > 0) {
      const sessionKeys = callerKeys.filter(isSessionKey);
      const appSession = getSessionValues(ctx);
      for (const key of sessionKeys) {
        if (!appSession[key]) session[key] = inbound.getEntry(key)?.value || undefined;
      }
      baggage = baggage.removeEntries(...sessionKeys);
      if (own?.getEntry(CUSTOM_KEYS_BAGGAGE_KEY)) {
        baggage = baggage.removeEntries(...callerKeys.filter(isCustomKey));
      }
    }

    // The inbound header replaced the app's own baggage; put back what the app itself had set.
    for (const [key, entry] of own?.getAllEntries() ?? []) {
      if (isIdentityKey(key)) baggage = baggage.setEntry(key, entry);
    }

    const out = baggage.getAllEntries().length > 0
      ? propagation.setBaggage(extracted, baggage)
      : propagation.deleteBaggage(extracted);
    return contextWithSessionScope(stripReservedBaggage(out), session);
  }

  fields(): string[] {
    return this.inner.fields();
  }
}
