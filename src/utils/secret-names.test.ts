import { describe, expect, it } from "vitest";

import { isSecretName, redactUrlSecrets } from "./secret-names";

// Names and exceptions of the Python SDK's rule (netra/instrumentation/http/headers.py).
describe("isSecretName", () => {
  it.each([
    "authorization", "cookie", "set-cookie", "api_key", "apikey", "API-KEY", "x-api-keys", "auth", "x-auth",
    "code", "key", "sig", "token", "client_assertion", "assertion", "auth_code", "code_verifier", "SAMLResponse",
    "bearer", "otp", "pass", "password", "db_password", "secret", "clientsecret", "client_secrets", "accessToken",
    "x-goog-api-key", "X-Amz-Signature", "X-Amz-Credential", "X-Amz-Security-Token", "passwd", "pwd", "passphrase",
    "jwt", "x-cookie", "proxy-authorization", "session_token",
  ])("treats %s as a secret", (name) => {
    expect(isSecretName(name)).toBe(true);
  });

  it.each([
    "q", "page", "idempotency-key", "x-idempotency-key", "sec-websocket-key", "access-control-allow-credentials",
    "cache_key", "surrogate-key", "partition_key", "sort_key", "page_token", "pageToken", "nextPageToken",
    "token_count", "token_type", "token_type_hint", "monkey", "turkey", "hotkey", "cookie-consent-type",
    "authorization-id", "max_tokens", "x-ratelimit-remaining-tokens", "keyword", "zipcode", "design", "bypass",
  ])("keeps %s", (name) => {
    expect(isSecretName(name)).toBe(false);
  });
});

describe("redactUrlSecrets", () => {
  it.each([
    ["https://h/p?q=shoes&api_key=X", "https://h/p?q=shoes&api_key=REDACTED"],
    ["https://user:pass@h:8443/p", "https://REDACTED:REDACTED@h:8443/p"],
    ["/p?code=abc&state=1", "/p?code=REDACTED&state=1"],
    ["?token=a&token=b", "?token=REDACTED&token=REDACTED"],
    ["https://h/p?x=1?code=abc", "https://h/p?x=1?code=REDACTED"],
    ["https://h/#/login?token=abc", "https://h/#/login?token=REDACTED"],
    ["https://h/#access_token=abc&state=1", "https://h/#access_token=REDACTED&state=1"],
    ["https://h/p?api%5Fkey=X", "https://h/p?api%5Fkey=REDACTED"],
    ["https://h/p?api%5Fkey%ZZ=X&api%5Fkey=%ZZ", "https://h/p?api%5Fkey%ZZ=X&api%5Fkey=REDACTED"],
    ["https://h/p?%74oken%=X", "https://h/p?%74oken%=X"],
    ["https://h/p?+token+=X", "https://h/p?+token+=REDACTED"],
    ["/p?token=?SECRET", "/p?token=REDACTED"],
    ["/p?token=#SECRET&q=1", "/p?token=REDACTED&q=1"],
    ["/p?a=1?token=?SECRET", "/p?a=1?token=REDACTED"],
  ])("%s", (url, expected) => {
    expect(redactUrlSecrets(url)).toBe(expected);
  });

  it.each([
    "https://h/p?q=a%20b+c&empty=&&flag&page_token=abc",
    "https://h/p@v2/user:name?mail=a@b.c",
    "//cdn@host/path",
    "https://h/p?token=",
    "https://h/p?a=1?token=&b=?x",
    "https://h",
    "/",
    "",
  ])("leaves %s byte for byte", (url) => {
    expect(redactUrlSecrets(url)).toBe(url);
  });
});
