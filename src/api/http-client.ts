/**
 * Base HTTP client for Netra API calls
 */

import { Config } from "../config";
import { NetraLogger } from "../netraLogger";
import { apiPath } from "../utils/api-path";
import { injectTraceContextHeaders } from "../utils/context-propagation";
import { MAX_API_REDIRECTS, MAX_API_RESPONSE_BYTES, resolveApiRedirect } from "../utils/redirects";

export interface HttpClientConfig {
  baseUrl: string;
  headers: Record<string, string>;
  timeout: number;
}

export interface HttpResponse<T = any> {
  data: T;
  status: number;
  ok: boolean;
}

const MAX_GET_ATTEMPTS = 3;
const RETRY_BASE_MS = 500;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

/** A response this client refuses. Asking again would give the same one, so it is not retried. */
class RefusedResponseError extends Error {}

/** Free the connection of a response that will not be read. A failure to cancel changes nothing for the caller. */
async function discardBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {});
}

/** `fetch` refuses a URL with credentials too, but its error prints them. */
function assertNoCredentials(url: URL): void {
  if (url.username || url.password) {
    throw new Error("the API URL must not contain credentials; check NETRA_OTLP_ENDPOINT");
  }
}

function parseJson<T>(text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new RefusedResponseError("the response is not valid JSON");
  }
}

/** Read a response body as text, failing once it passes `maxBytes`. */
async function readBodyCapped(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await discardBody(response);
    throw new RefusedResponseError(`response of ${declared} bytes exceeds the ${maxBytes}-byte limit`);
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new RefusedResponseError(`response exceeds the ${maxBytes}-byte limit`);
    }
    chunks.push(value);
  }
  // As response.json() does, this drops a leading byte order mark, which JSON.parse refuses.
  return new TextDecoder().decode(Buffer.concat(chunks));
}

export class NetraHttpClient {
  private baseUrl: string;
  private headers: Record<string, string>;
  private timeout: number;
  private initialized: boolean = false;

  constructor(config: Config, timeoutEnvVar: string, defaultTimeout: number) {
    const endpoint = config.otlpEndpoint?.trim() || "";
    if (!endpoint) {
      // Debug only: init already shows one MISSING_ENDPOINT_NOTICE covering API
      // calls, instead of one line per API client.
      NetraLogger.debug(
        "netra: NETRA_OTLP_ENDPOINT is required for API calls"
      );
      this.baseUrl = "";
      this.headers = {};
      this.timeout = defaultTimeout;
      return;
    }

    this.baseUrl = this.resolveBaseUrl(endpoint);
    this.headers = this.buildHeaders(config);
    this.timeout = this.getTimeout(timeoutEnvVar, defaultTimeout);
    this.initialized = true;
  }

  private resolveBaseUrl(endpoint: string): string {
    let baseUrl = endpoint.replace(/\/+$/, "");
    if (baseUrl.endsWith("/telemetry")) {
      baseUrl = baseUrl.slice(0, -"/telemetry".length);
    }
    return baseUrl;
  }

  private buildHeaders(config: Config): Record<string, string> {
    const headers: Record<string, string> = { ...config.headers };
    if (config.apiKey) {
      headers["x-api-key"] = config.apiKey;
    }
    headers["Content-Type"] = "application/json";
    return headers;
  }

  protected getTimeout(envVar: string, defaultValue: number): number {
    const envValue = process.env[envVar];
    if (!envValue) {
      return defaultValue;
    }
    const parsed = parseFloat(envValue);
    if (isNaN(parsed)) {
      NetraLogger.notice("warn",
        `netra: Invalid ${envVar} value '${envValue}', using default ${defaultValue}`
      );
      return defaultValue;
    }
    return parsed;
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  /**
   * Build an API path, percent-encoding every interpolated value.
   * Returns null (and logs) if a value is not a valid path segment;
   * `get`/`post` treat a null path as a failed request.
   */
  protected path(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): string | null {
    try {
      return apiPath(strings, ...values);
    } catch (error) {
      NetraLogger.notice("error", `netra: ${error instanceof Error ? error.message : error}`);
      return null;
    }
  }

  async get<T = any>(
    path: string | null,
    params?: Record<string, string | number | undefined>,
    timeoutSeconds: number = this.timeout,
  ): Promise<HttpResponse<T>> {
    if (!this.initialized) {
      NetraLogger.notice("error", "netra: HTTP client is not initialized");
      return { data: {} as T, status: 0, ok: false };
    }
    if (path === null) {
      return { data: {} as T, status: 0, ok: false };
    }

    try {
      const url = this.resolveUrl(path);
      if (params) {
        Object.entries(params).forEach(([key, value]) => {
          if (value !== undefined && value !== null) {
            url.searchParams.append(key, String(value));
          }
        });
      }

      return await this.request<T>("GET", url, undefined, timeoutSeconds);
    } catch (error) {
      NetraLogger.notice("error", `netra: GET ${path} failed:`, error);
      return { data: {} as T, status: 0, ok: false };
    }
  }

  async post<T = any>(
    path: string | null,
    body?: Record<string, any>
  ): Promise<HttpResponse<T>> {
    if (!this.initialized) {
      NetraLogger.notice("error", "netra: HTTP client is not initialized");
      return { data: {} as T, status: 0, ok: false };
    }
    if (path === null) {
      return { data: {} as T, status: 0, ok: false };
    }

    try {
      const url = this.resolveUrl(path);
      return await this.request<T>("POST", url, body ? JSON.stringify(body) : undefined);
    } catch (error) {
      NetraLogger.notice("error", `netra: POST ${path} failed:`, error);
      return { data: {} as T, status: 0, ok: false };
    }
  }

  /**
   * The value is left out of the message, because an endpoint can hold credentials.
   */
  private resolveUrl(path: string): URL {
    let url: URL;
    try {
      url = new URL(path, this.baseUrl);
    } catch {
      throw new Error("the API URL is not valid; check NETRA_OTLP_ENDPOINT");
    }
    assertNoCredentials(url);
    return url;
  }

  /**
   * One API call within `timeoutSeconds`, including retries, redirects
   * and reading the body. A GET is retried after a network error and after
   * 429, 502, 503 and 504. A POST is not, since it may not be idempotent.
   */
  private async request<T>(
    method: "GET" | "POST",
    url: URL,
    body: string | undefined,
    timeoutSeconds: number = this.timeout,
  ): Promise<HttpResponse<T>> {
    const deadline = Date.now() + timeoutSeconds * 1000;
    const maxAttempts = method === "GET" ? MAX_GET_ATTEMPTS : 1;
    const controller = new AbortController();
    const timeoutId = setTimeout(
      () => controller.abort(new DOMException(`timed out after ${timeoutSeconds}s`, "AbortError")),
      timeoutSeconds * 1000,
    );

    try {
      for (let attempt = 1; ; attempt++) {
        const wait = Math.round(RETRY_BASE_MS * 2 ** (attempt - 1) * (0.8 + Math.random() * 0.4));
        const canRetry = attempt < maxAttempts && Date.now() + wait < deadline;
        try {
          const response = await this.fetchWithRedirects(method, url, body, controller.signal);
          if (!canRetry || !RETRYABLE_STATUSES.has(response.status)) {
            const text = await readBodyCapped(response, MAX_API_RESPONSE_BYTES);
            return { data: parseJson<T>(text), status: response.status, ok: response.ok };
          }
          await discardBody(response);
        } catch (error) {
          if (controller.signal.aborted) throw controller.signal.reason;
          if (!canRetry || error instanceof RefusedResponseError) throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    } finally {
      // Also after a failure: a timer left armed keeps the process alive.
      clearTimeout(timeoutId);
    }
  }

  private async fetchWithRedirects(
    method: string,
    url: URL,
    body: string | undefined,
    signal: AbortSignal,
  ): Promise<Response> {
    for (let redirects = 0; ; redirects++) {
      const response = await fetch(url.toString(), {
        method,
        headers: injectTraceContextHeaders(this.headers),
        body,
        signal,
        redirect: "manual",
      });
      const location = REDIRECT_STATUSES.has(response.status) ? response.headers.get("location") : null;
      if (!location) return response;

      await discardBody(response);
      if (redirects === MAX_API_REDIRECTS) {
        throw new RefusedResponseError(`more than ${MAX_API_REDIRECTS} redirects`);
      }
      try {
        url = resolveApiRedirect(location, url);
        assertNoCredentials(url);
      } catch (error) {
        throw new RefusedResponseError(error instanceof Error ? error.message : String(error));
      }
      if (response.status === 303) {
        method = "GET";
        body = undefined;
      }
    }
  }

  /**
   * Extract data from nested response format
   * Netra API typically returns { data: { data: actualData } }
   */
  extractData<T>(response: HttpResponse<any>, defaultValue: T): T {
    if (!response.ok) {
      return defaultValue;
    }
    const data = response.data;
    if (data && typeof data === "object" && "data" in data) {
      return data.data ?? defaultValue;
    }
    return data ?? defaultValue;
  }
}
