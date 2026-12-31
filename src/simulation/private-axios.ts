import axios, { Axios, AxiosRequestConfig } from "axios";

/** Longest delay `setTimeout` accepts; a longer one fires at once. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

function parseJsonBody(data: unknown): unknown {
    if (typeof data !== "string" || !data) return data;
    try {
        return JSON.parse(data);
    } catch {
        // As axios does by default: a body that is not JSON stays text, such as a gateway's error page.
        return data;
    }
}

/**
 * An axios client that takes nothing from the app's `axios.defaults` or global
 * interceptors. Those could replace the adapter or agents that the redirect and
 * address checks depend on, or add the app's own credentials to a request.
 * `axios.create()` would copy the defaults. Proxy environment variables apply.
 */
export function createPrivateAxios(config: AxiosRequestConfig): Axios {
    return new axios.Axios({
        adapter: "http",
        validateStatus: (status) => status >= 200 && status < 300,
        transformRequest: [(data) => (data === undefined ? data : JSON.stringify(data))],
        transformResponse: [parseJsonBody],
        ...config,
    });
}
