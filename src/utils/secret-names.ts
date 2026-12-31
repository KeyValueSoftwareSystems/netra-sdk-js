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

/** Whether one part of a name makes the whole name secret. */
function isSecretPart(part: string): boolean {
  return (
    SECRET_PARTS.has(part) ||
    (SECRET_PART_SUFFIXES.some((suffix) => part.endsWith(suffix)) && !ORDINARY_WORDS.has(part))
  );
}

/** Whether the value of a header or URL parameter with this name must not be recorded. Ignores case; `_` counts as `-`. */
export function isSecretName(name: string): boolean {
  const normalized = name.toLowerCase().replace(/_/g, "-");
  if (SECRET_NAMES.has(normalized)) return true;
  if (NOT_SECRET_NAMES.has(normalized.replace(/^x-/, "").replace(/-/g, ""))) return false;
  const parts = normalized.split("-");
  return (
    SECRET_LAST_PARTS.has(parts[parts.length - 1]) ||
    parts.some(isSecretPart)
  );
}

// The rest of this section is for scrubbing: names of attributes and of keys inside JSON.

/** Secret at the end of a part, on top of the parts above: `auth`, `oauth` and `basicauth`, but not `author`. */
const SCRUBBED_SUFFIXES = ["auth", "authorization", "bearer", "cookie", "cookies", "pwd"];
/** Lists often have plural names. */
const SCRUBBED_PLURAL_SUFFIXES = ["keys", "passwords"];
/** Secret anywhere in a part, for names without separators, such as `passwordhash`. Not `secretary` or `secretion`. */
const SCRUBBED_STEMS =
  /password|passwd|passphrase|secret(?!ar|ion|ed?$|es$|ly$|ive)|credential|apikey|privatekey|accesskey|accesstoken|refreshtoken|authtoken|authcode|setcookie/;

/** Names that hold no credential in application data, in the form of `NOT_SECRET_NAMES`. */
const ORDINARY_DATA_NAMES = new Set(
  [...NOT_SECRET_NAMES, "primarykey", "foreignkey", "objectkey", "rowkey", "answerkey"].filter((name) => name !== "tokencount"),
);

/** `<word>_tokens` holds credentials after one of these (`time` is for `one_time_tokens`). The same list as in Python. */
const CREDENTIAL_TOKEN_QUALIFIERS = new Set([
  "api", "private", "secret", "access", "refresh", "session", "id", "auth", "client", "encryption", "signing",
  "otp", "mfa", "pin", "time", "verification", "reset", "csrf", "xsrf", "jwt", "device", "bot", "github", "slack",
]);

/** A count, limit or duration, by the words of its name. */
const TOKEN_COUNT_WORDS = / (?:\S*tokens|token (?:count|limit|budget)) /;
const TOKEN_TIMING_WORDS = / time (?:to first|to first output|per output) token $/;
const OPENINFERENCE_TOKEN_COUNT = /^llm\.token_count\./;

function isScrubbedPart(part: string): boolean {
  if (isSecretPart(part) || SCRUBBED_STEMS.test(part)) return true;
  if (SCRUBBED_SUFFIXES.some((suffix) => part.endsWith(suffix))) return true;
  return SCRUBBED_PLURAL_SUFFIXES.some((suffix) => part.endsWith(suffix)) && !ORDINARY_WORDS.has(part.slice(0, -1));
}

/**
 * The parts of a name in lower case, without the numbers at their end: `dbPassword2`
 * and `x-api-key` as `db`, `password` and `x`, `api`, `key`. JSON keys can come from
 * the users of an app and have any length, so each step takes linear time.
 */
function nameParts(name: string): string[] {
  return name
    .replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .map((part) => part.replace(/(?<!\p{N})\p{N}+$/u, ""))
    .filter(Boolean);
}

/** Whether a word before `token` or `tokens` says that it is a credential, as in `otp_tokens`. */
function hasCredentialTokens(parts: string[]): boolean {
  return parts.some((part, i) => {
    const stem = /^(.*)tokens?$/.exec(part)?.[1];
    return stem !== undefined && CREDENTIAL_TOKEN_QUALIFIERS.has(stem || parts[i - 1]);
  });
}

type NameKind = "secret" | "count" | "ordinary";

/** Names repeat in every message, and classifying them took half of the time to scrub JSON. Bounded, because JSON keys can be anything. */
const classifiedNames = new Map<string, NameKind>();
const MAX_CACHED_NAMES = 1_000;
const MAX_CACHED_NAME_LENGTH = 100;

/**
 * How scrubbing treats the value under a name:
 * - `secret`: hidden
 * - `count`: a token count, limit or duration. Numbers are kept, anything else is hidden
 * - `ordinary`: only scrubbed for patterns
 */
export function classifyName(name: string): NameKind {
  const known = classifiedNames.get(name);
  if (known) return known;
  const kind = classify(name);
  if (name.length <= MAX_CACHED_NAME_LENGTH) {
    if (classifiedNames.size >= MAX_CACHED_NAMES) classifiedNames.clear();
    classifiedNames.set(name, kind);
  }
  return kind;
}

function classify(name: string): NameKind {
  const parts = nameParts(name);
  const lastDot = name.lastIndexOf(".");
  const lastParts = lastDot < 0 ? parts : nameParts(name.slice(lastDot + 1));
  // An exception is about the name after the last dot. The parts before it still count.
  const lastName = lastParts.join("").replace(/^x/, "");
  if (ORDINARY_DATA_NAMES.has(lastName) || ORDINARY_DATA_NAMES.has(lastName.replace(/s$/, ""))) {
    return parts.slice(0, parts.length - lastParts.length).some(isScrubbedPart) ? "secret" : "ordinary";
  }
  const words = ` ${parts.join(" ")} `;
  if (TOKEN_COUNT_WORDS.test(words) || TOKEN_TIMING_WORDS.test(words) || OPENINFERENCE_TOKEN_COUNT.test(name)) {
    const others = parts.filter((part) => !/tokens?$/.test(part));
    return hasCredentialTokens(parts) || others.some(isScrubbedPart) ? "secret" : "count";
  }
  return parts.some(isScrubbedPart) ? "secret" : "ordinary";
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
