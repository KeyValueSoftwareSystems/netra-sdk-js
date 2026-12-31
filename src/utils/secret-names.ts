/**
 * Which header and parameter names hold a secret, and how to hide secrets in a
 * URL. Ported from the Python SDK (`netra/instrumentation/http/headers.py` and
 * `url.py`), so both record the same URL for almost every request. One
 * difference is on purpose: a secret value that starts with `?` or `#` is
 * redacted here.
 */

const REDACTED_VALUE = "REDACTED";

const SECRET_NAMES = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "api-keys",
  "x-api-keys",
  "auth",
  "x-auth",
  // Mostly query parameters: OAuth codes and assertions, and Azure's signature.
  "code",
  "sig",
  "client-assertion",
  "assertion",
  "auth-code",
  "authorization-code",
  "code-verifier",
  "samlresponse",
  "bearer",
  "otp",
  "pass",
]);

// Secret as any whole part of the name.
const SECRET_PARTS = new Set([
  "signature",
  "credential",
  "credentials",
  "secrets",
  "passwd",
  "pwd",
  "passphrase",
  "jwt",
]);

// Secret only as the last part: `x-cookie` holds a credential, `cookie-consent-type` doesn't.
const SECRET_LAST_PARTS = new Set(["authorization", "cookie"]);

// Secret at the end of any part, which covers `apikey`, `authtoken` and `clientsecret`.
const SECRET_PART_SUFFIXES = ["key", "token", "secret", "password"];

const ORDINARY_WORDS = new Set(["monkey", "turkey", "donkey", "hotkey", "hockey", "jockey", "whiskey"]);

// Names that match the rule but hold no credential, without `x-` and separators, so `pageToken` is `page-token`.
const NOT_SECRET_NAMES = new Set(
  [
    "idempotency-key",
    "sec-websocket-key",
    "access-control-allow-credentials",
    "cache-key",
    "surrogate-key",
    "partition-key",
    "sort-key",
    "page-token",
    "next-page-token",
    "token-count",
    "token-type",
    "token-type-hint",
  ].map((name) => name.replace(/-/g, "")),
);

/** Whether the value of a header or URL parameter with this name must not be recorded. Ignores case; `_` counts as `-`. */
export function isSecretName(name: string): boolean {
  const normalized = name.toLowerCase().replace(/_/g, "-");
  if (SECRET_NAMES.has(normalized)) return true;
  if (NOT_SECRET_NAMES.has(normalized.replace(/^x-/, "").replace(/-/g, ""))) return false;
  const parts = normalized.split("-");
  return (
    SECRET_LAST_PARTS.has(parts[parts.length - 1]) ||
    parts.some(
      (part) =>
        SECRET_PARTS.has(part) ||
        (SECRET_PART_SUFFIXES.some((suffix) => part.endsWith(suffix)) && !ORDINARY_WORDS.has(part)),
    )
  );
}

function decodeParameterName(raw: string): string {
  const spaced = raw.replace(/\+/g, " ");
  try {
    return decodeURIComponent(spaced).trim();
  } catch {
    // One malformed escape must not hide the others: decode the ASCII ones.
    return spaced.replace(/%([0-7][0-9a-f])/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))).trim();
  }
}

/** Redacts an `&`-separated query string or fragment, which may hold a route before its parameters. */
function redactParameters(parameters: string): string {
  return parameters
    .split("&")
    .map((part) => {
      // A second `?` or `#` starts another parameter (`x=1?code=...`, `#/route?code=...`). Everything
      // after the first secret name goes, because its value may contain them too.
      let start = 0;
      for (const piece of part.split(/[?#]/)) {
        const equals = piece.indexOf("=");
        // The value may itself start with `?` or `#`, so look for one in the whole part.
        const hasValue = equals >= 0 && start + equals + 1 < part.length;
        if (hasValue && isSecretName(decodeParameterName(piece.slice(0, equals)))) {
          return `${part.slice(0, start + equals)}=${REDACTED_VALUE}`;
        }
        start += piece.length + 1;
      }
      return part;
    })
    .join("&");
}

/**
 * Replaces `user:pass@` and the values of secret query and fragment parameters
 * with `REDACTED`. Takes a full URL, a path or a query string. Works on the
 * text, so everything else, encoding included, is returned byte for byte.
 */
export function redactUrlSecrets(url: string): string {
  const withoutUserInfo = url.replace(
    /^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i,
    `$1${REDACTED_VALUE}:${REDACTED_VALUE}@`,
  );
  const start = withoutUserInfo.search(/[?#]/);
  if (start < 0) return withoutUserInfo;
  return withoutUserInfo.slice(0, start + 1) + redactParameters(withoutUserInfo.slice(start + 1));
}
