/**
 * Hooks for the HTTP and undici instrumentations that hide secrets in the URL
 * attributes, and correct the host where the instrumentation gets it wrong:
 * NetraBaggagePropagator decides by it who receives the user. They run before the span starts, so every exporter on the
 * provider gets the redacted URL (JS-SEC-004).
 *
 * Each hook returns only the attributes that must differ from what the
 * instrumentation records by itself, so other URLs stay exactly as they were.
 */
import type { IncomingMessage, OutgoingHttpHeaders, RequestOptions } from "node:http";
import { isIPv6 } from "node:net";
import type { Attributes } from "@opentelemetry/api";

import { redactUrlSecrets } from "../utils/secret-names";
import { REDACTED } from "./utils";

/** The attribute names instrumentation-http writes, by its own reading of the variable. */
function httpAttributeNames(): { old: boolean; stable: boolean } {
  const optIn = (process.env.OTEL_SEMCONV_STABILITY_OPT_IN ?? "").split(",").map((s) => s.trim());
  const both = optIn.includes("http/dup");
  return { old: both || !optIn.includes("http"), stable: both || optIn.includes("http") };
}

/** Keeps the entries that redaction changes. */
function redacted(urls: Record<string, string>): Attributes {
  const changed: Attributes = {};
  for (const [key, url] of Object.entries(urls)) {
    const safe = redactUrlSecrets(url);
    if (safe !== url) changed[key] = safe;
  }
  return changed;
}

/** Every key as `[REDACTED]`, for a URL that can't be processed. */
function unreadable(keys: string[]): Attributes {
  return Object.fromEntries(keys.map((key) => [key, REDACTED]));
}

export function incomingUrlHook(): (request: IncomingMessage) => Attributes {
  const names = httpAttributeNames();
  return (request) => {
    try {
      const scheme = "encrypted" in request.socket ? "https" : "http";
      const { host } = request.headers;
      const url = new URL(request.url ?? "/", `${scheme}://${host || "localhost"}`);
      const target = url.pathname + url.search;
      const query = redactUrlSecrets(url.search);
      return {
        // Without a Host header the instrumentation records only the path.
        ...(names.old && redacted({ "http.url": host ? url.toString() : target, "http.target": target })),
        // Recorded without its "?", which redaction needs to find the parameters.
        ...(names.stable && query !== url.search && { "url.query": query.slice(1) }),
      };
    } catch {
      return unreadable([...(names.old ? ["http.url", "http.target"] : []), ...(names.stable ? ["url.query"] : [])]);
    }
  };
}

export function outgoingUrlHook(): (request: RequestOptions) => Attributes {
  const names = httpAttributeNames();
  const fullUrlKeys = [...(names.old ? ["http.url"] : []), ...(names.stable ? ["url.full"] : [])];
  const hostKeys = [...(names.old ? ["net.peer.name"] : []), ...(names.stable ? ["server.address"] : [])];
  return (request) => {
    // The instrumentation reads an IPv6 address in `host` up to its first ":", or as "localhost".
    const { hostname, host: address } = request;
    const connection: Attributes =
      !hostname && address && isIPv6(address) ? Object.fromEntries(hostKeys.map((key) => [key, address])) : {};
    try {
      const path = request.path || "/";
      const safePath = redactUrlSecrets(path);
      if (safePath === path) return connection;
      // Built as in the instrumentation, which already hides `auth` and AWSAccessKeyId here.
      const port = String(request.port || "");
      const headers = Array.isArray(request.headers) ? undefined : (request.headers as OutgoingHttpHeaders | undefined);
      let host = request.host || request.hostname || String(headers?.host ?? "") || "localhost";
      if (!host.includes(":") && port && port !== "80" && port !== "443") host += `:${port}`;
      const auth = request.auth ? "REDACTED:REDACTED@" : "";
      const url = `${request.protocol || "http:"}//${auth}${host}${safePath}`.replace(
        /([?&]AWSAccessKeyId=)[^&#]+/g,
        "$1REDACTED",
      );
      return {
        ...connection,
        ...(names.old && { "http.target": safePath }),
        ...Object.fromEntries(fullUrlKeys.map((key) => [key, url])),
      };
    } catch {
      return { ...connection, ...unreadable([...fullUrlKeys, ...(names.old ? ["http.target"] : [])]) };
    }
  };
}

export function fetchUrlHook(request: { origin?: string | URL; path?: string }): Attributes {
  try {
    const path = String(request.path);
    const origin = new URL(String(request.origin));
    // The instrumentation resolves the path against the origin, which reads "//corp.net/x" as another host.
    const recorded = new URL(path, origin);
    // A request to a proxy has a whole URL as its path.
    const url = /^https?:\/\//i.test(path) ? recorded : new URL(origin.origin + path);
    return {
      ...(url.href !== recorded.href && { "url.full": url.href, "url.path": url.pathname, "url.query": url.search }),
      ...redacted({ "url.full": url.href, "url.query": url.search }),
      ...(origin.host !== recorded.host && {
        "server.address": origin.hostname,
        "server.port": Number(origin.port) || (origin.protocol === "https:" ? 443 : 80),
      }),
    };
  } catch {
    // Without a readable host, the user must not be sent either.
    return unreadable(["url.full", "url.query", "server.address"]);
  }
}
