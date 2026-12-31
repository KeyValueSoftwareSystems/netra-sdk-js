/** The hooks must write the attribute names that the installed instrumentation is set to use (spec rule SEC-3). */
import type { IncomingMessage } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchUrlHook, incomingUrlHook, outgoingUrlHook } from "./url-hooks";

const incoming = (url: string, host: string | undefined = "shop.test") =>
  ({ url, headers: { host }, socket: {} }) as unknown as IncomingMessage;

const OLD_IN = { "http.url": "http://shop.test/a?token=REDACTED", "http.target": "/a?token=REDACTED" };
const STABLE_IN = { "url.query": "token=REDACTED" };
const OLD_OUT = { "http.url": "https://shop.test:8443/a?token=REDACTED", "http.target": "/a?token=REDACTED" };
const STABLE_OUT = { "url.full": "https://shop.test:8443/a?token=REDACTED" };

describe("URL hooks", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ["", OLD_IN, OLD_OUT],
    ["http", STABLE_IN, STABLE_OUT],
    ["database, http/dup", { ...OLD_IN, ...STABLE_IN }, { ...OLD_OUT, ...STABLE_OUT }],
  ])("follow OTEL_SEMCONV_STABILITY_OPT_IN=%s", (optIn, expectedIncoming, expectedOutgoing) => {
    vi.stubEnv("OTEL_SEMCONV_STABILITY_OPT_IN", optIn);
    expect(incomingUrlHook()(incoming("/a?token=SECRET"))).toEqual(expectedIncoming);
    const request = { protocol: "https:", hostname: "shop.test", port: 8443, path: "/a?token=SECRET" };
    expect(outgoingUrlHook()(request)).toEqual(expectedOutgoing);
  });

  it("return nothing for a URL without secrets", () => {
    expect(incomingUrlHook()(incoming("/a?q=1"))).toEqual({});
    expect(outgoingUrlHook()({ hostname: "shop.test", path: "/a?q=1", auth: "user:pw" })).toEqual({});
  });

  it("record the host fetch connects to when the path starts with //", () => {
    expect(fetchUrlHook({ origin: "https://other.test:8443", path: "//corp.net/a%20b?token=SECRET&q=1" })).toEqual({
      "url.full": "https://other.test:8443//corp.net/a%20b?token=REDACTED&q=1",
      "url.path": "//corp.net/a%20b",
      "url.query": "?token=REDACTED&q=1",
      "server.address": "other.test",
      "server.port": 8443,
    });
    expect(fetchUrlHook({ origin: "https://other.test", path: "//corp.net:99/" })).toMatchObject({
      "url.full": "https://other.test//corp.net:99/",
      "server.address": "other.test",
      "server.port": 443,
    });
  });

  it("keep the URL and name the proxy as the server for a request sent to a proxy", () => {
    expect(fetchUrlHook({ origin: "http://proxy.test:3128", path: "http://corp.net/x?token=SECRET" })).toEqual({
      "url.full": "http://corp.net/x?token=REDACTED",
      "url.query": "?token=REDACTED",
      "server.address": "proxy.test",
      "server.port": 3128,
    });
  });

  it("return nothing for an ordinary fetch", () => {
    expect(fetchUrlHook({ origin: "https://other.test", path: "/a//b?q=1" })).toEqual({});
  });

  it("record only the path of a request without a Host header, as the instrumentation does", () => {
    const request = { url: "/a?token=SECRET", headers: {}, socket: {} } as unknown as IncomingMessage;
    expect(incomingUrlHook()(request)).toEqual({ "http.url": "/a?token=REDACTED", "http.target": "/a?token=REDACTED" });
  });
});
