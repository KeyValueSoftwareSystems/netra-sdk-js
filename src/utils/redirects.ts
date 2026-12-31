/**
 * Rules for Netra API calls that carry the API key, shared by the `fetch`
 * client (`api/http-client.ts`) and the axios client (`simulation/client.ts`).
 */

export const MAX_API_REDIRECTS = 3;
/** API responses larger than this are refused. `getDataset` returns a whole dataset in one response. */
export const MAX_API_RESPONSE_BYTES = 50 * 1024 * 1024;

const effectivePort = (url: URL): string => url.port || (url.protocol === "https:" ? "443" : "80");

/** From http to https on the same hostname, to port 443 or the port already in use. */
function isHttpsUpgrade(from: URL, to: URL): boolean {
  if (from.protocol !== "http:" || to.protocol !== "https:") return false;
  if (from.hostname !== to.hostname) return false;
  return effectivePort(to) === "443" || effectivePort(to) === effectivePort(from);
}

/**
 * Resolve the redirect target of an API call. Only the same origin, or https
 * on the same host, is allowed, so `x-api-key` never reaches another server.
 *
 * @throws Error naming the refused origin
 */
export function resolveApiRedirect(location: string, from: string | URL): URL {
  const current = new URL(from);
  const target = new URL(location, current);
  if (target.origin !== current.origin && !isHttpsUpgrade(current, target)) {
    throw new Error(
      `refused a redirect from ${current.origin} to another origin (${target.protocol}//${target.host})`,
    );
  }
  return target;
}
