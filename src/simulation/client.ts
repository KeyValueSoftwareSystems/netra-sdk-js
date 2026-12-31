import axios, { Axios, AxiosResponse, AxiosError } from "axios";
import { Config, hasHeader } from "../config";
import { NetraLogger } from "../netraLogger";
import { apiPath } from "../utils/api-path";
import { injectTraceContextHeaders } from "../utils/context-propagation";
import { MAX_API_REDIRECTS, MAX_API_RESPONSE_BYTES, resolveApiRedirect, resolveApiUrl } from "../utils/redirects";
import { ConversationResponse, SimulationItem } from "./models";
import { createPrivateAxios, MAX_TIMER_MS } from "./private-axios";
import { parseFiles } from "./utils";

const LOG_PREFIX = "netra.simulation";
const DEFAULT_TIMEOUT = 10000; // 10 seconds in milliseconds

/**
 * Result from initializing a simulation run (two-phase flow).
 */
export interface InitializeRunResult {
    runId: string;
    items: Array<{ runItemId: string; datasetItemId: string }>;
}

/**
 * Internal HTTP client for simulation API endpoints.
 */
export class SimulationHttpClient {
    private client: Axios | null = null;
    private timeoutMs = DEFAULT_TIMEOUT;

    constructor(config: Config) {
        this.client = this._createClient(config);
    }

    /**
     * Create and configure the HTTP client.
     */
    private _createClient(config: Config): Axios | null {
        const endpoint = (config.otlpEndpoint || "").trim();
        if (!endpoint) {
            // Debug only: init already shows one MISSING_ENDPOINT_NOTICE covering API calls.
            NetraLogger.debug(`${LOG_PREFIX}: NETRA_OTLP_ENDPOINT is required`);
            return null;
        }

        const baseURL = this._resolveBaseUrl(endpoint);
        const headers = this._buildHeaders(config);
        const timeout = this._getTimeout();
        this.timeoutMs = timeout;

        try {
            const instance = createPrivateAxios({
                baseURL,
                headers,
                timeout,
                maxContentLength: MAX_API_RESPONSE_BYTES,
                maxRedirects: MAX_API_REDIRECTS,
                beforeRedirect: (options, _response, request) => {
                    resolveApiRedirect(options.href, request.url);
                },
            });

            // Inject W3C trace context (traceparent/tracestate) into every
            // outgoing request so the Netra backend can join the active trace.
            instance.interceptors.request.use(
                (config) => {
                    resolveApiUrl("", baseURL); // Throws if the endpoint can't be used.
                    const traceHeaders = injectTraceContextHeaders({});
                    Object.assign(config.headers, traceHeaders);
                    // axios' own timeout ends when the response starts. The signal
                    // also covers the body and redirects, and keeps no process alive.
                    if (timeout > 0) {
                        config.signal = AbortSignal.timeout(Math.min(Math.ceil(timeout), MAX_TIMER_MS));
                    }
                    return config;
                },
                (error) => Promise.reject(error),
            );

            return instance;
        } catch (error) {
            NetraLogger.notice("error", `${LOG_PREFIX}: Failed to create HTTP client:`, error);
            return null;
        }
    }

    /**
     * Extract base URL, removing telemetry suffix if present.
     */
    private _resolveBaseUrl(endpoint: string): string {
        let baseUrl = endpoint.endsWith("/") ? endpoint.slice(0, -1) : endpoint;
        if (baseUrl.endsWith("/telemetry")) {
            baseUrl = baseUrl.slice(0, -"/telemetry".length);
        }
        return baseUrl;
    }

    /**
     * Build request headers from configuration.
     */
    private _buildHeaders(config: Config): Record<string, string> {
        const headers: Record<string, string> = { ...config.headers, "Content-Type": "application/json" };
        if (config.apiKey && !hasHeader(headers, "x-api-key")) {
            headers["x-api-key"] = config.apiKey;
        }
        return headers;
    }

    /**
     * Get timeout from environment or use default.
     */
    private _getTimeout(): number {
        const timeoutStr = process.env.NETRA_SIMULATION_TIMEOUT;
        if (!timeoutStr) {
            return DEFAULT_TIMEOUT;
        }

        const timeout = parseFloat(timeoutStr);
        if (isNaN(timeout)) {
            NetraLogger.notice("warn",
                `${LOG_PREFIX}: Invalid timeout '${timeoutStr}', using default ${DEFAULT_TIMEOUT}ms`,
            );
            return DEFAULT_TIMEOUT;
        }

        return timeout * 1000; // Convert seconds to milliseconds
    }

    /**
     * Initialize a simulation run without generating first user messages.
     *
     * Used in the two-phase flow so that beforeAll/before hooks can run
     * before any LLM spend.
     */
    async initializeRun(
        name: string,
        datasetId: string,
        context?: Record<string, any>,
        hooksMeta?: Record<string, any> | null,
    ): Promise<InitializeRunResult | null> {
        if (!this.client) {
            NetraLogger.notice("error", `${LOG_PREFIX}: Client not initialized`);
            return null;
        }

        try {
            const url = "/evaluations/test_run/multi-turn/initialize";
            const payload: Record<string, any> = {
                name,
                datasetId,
                context: context || {},
            };
            if (hooksMeta) {
                payload.lifecycleHooks = hooksMeta;
            }

            const response: AxiosResponse = await this.client.post(url, payload);
            const data = response.data;

            const responseData = data.data || {};
            const items = responseData.items || [];

            if (items.length === 0) {
                NetraLogger.warn(`${LOG_PREFIX}: No items returned from initialize_run`);
                return null;
            }

            const runId = responseData.id || "";
            return {
                runId,
                items: items.map((item: any) => ({
                    runItemId: item.testRunItemId || "",
                    datasetItemId: item.datasetItemId || "",
                })),
            };
        } catch (error) {
            const errorMsg = this._extractErrorMessage(error);
            NetraLogger.notice("error", `${LOG_PREFIX}: Failed to initialize run:`, errorMsg);
            return null;
        }
    }

    /**
     * Generate the first user message for a single test run item.
     *
     * Used in the two-phase flow after hooks have been executed.
     */
    async generateFirstTurn(
        runId: string,
        runItemId: string,
    ): Promise<SimulationItem | null> {
        if (!this.client) {
            NetraLogger.notice("error", `${LOG_PREFIX}: Client not initialized`);
            return null;
        }

        try {
            const url = apiPath`/evaluations/run/${runId}/item/${runItemId}/first-turn`;
            const response: AxiosResponse = await this.client.post(url, {});
            const data = response.data;

            const responseData = data.data || {};
            return {
                runItemId,
                datasetItemId: responseData.datasetItemId || "",
                message: responseData.userMessage || "",
                turnId: responseData.turnId || "",
                files: parseFiles(responseData.attachments),
            };
        } catch (error) {
            const errorMsg = this._extractErrorMessage(error);
            NetraLogger.notice("error",
                `${LOG_PREFIX}: Failed to generate first turn for item ${runItemId}:`,
                errorMsg,
            );
            return null;
        }
    }

    /**
     * Send a conversation turn to the backend and get the next response.
     * `output` holds optional structured fields stored on agentResponse next to `message`.
     */
    async triggerConversation(
        message: string,
        turnId: string,
        sessionId: string,
        traceId: string,
        output?: Record<string, unknown>,
    ): Promise<ConversationResponse | null> {
        if (!this.client) {
            NetraLogger.notice("error", `${LOG_PREFIX}: Client not initialized`);
            return null;
        }

        try {
            const url = "/evaluations/turn/agent-response";
            const payload = {
                turnId,
                agentResponse: { ...(output ?? {}), message },
                sessionId,
                traceId,
            };

            const response: AxiosResponse = await this.client.post(url, payload);
            const data = response.data;

            const responseData = data.data || {};
            const decision = responseData.decision || "continue";

            if (decision === "stop") {
                return {
                    decision,
                    reason: responseData.reason || "",
                };
            }

            const userMessages = responseData.userMessages || [];
            if (userMessages.length === 0) {
                NetraLogger.warn(`${LOG_PREFIX}: No user messages in continue response`);
                return null;
            }

            const nextMsg = userMessages[0];
            return {
                decision,
                nextTurnId: nextMsg.turnId || "",
                nextUserMessage: nextMsg.userMessage || "",
                nextRunItemId: nextMsg.testRunItemId || "",
                nextFiles: parseFiles(nextMsg.attachments),
            };
        } catch (error) {
            const errorMsg = this._extractErrorMessage(error);
            NetraLogger.notice("error", `${LOG_PREFIX}: Failed to trigger conversation:`, errorMsg);
            return null;
        }
    }

    /**
     * Report a task execution failure to the backend.
     *
     * @param runId - Identifier of the run.
     * @param runItemId - Identifier of the run item.
     * @param error - Error message describing the failure.
     * @param status - The run status to set on the item. Use `"prescript_failed"`
     *   when the failure originated from a beforeAll or before hook, or
     *   `"postscript_failed"` when an after/afterEach/afterAll hook failed on an
     *   otherwise successful item. Callers must not overwrite an existing real
     *   failure (e.g. `failed` / `prescript_failed`) with `postscript_failed`.
     *   Defaults to `"failed"`.
     */
    async reportFailure(
        runId: string,
        runItemId: string,
        error: string,
        status: string = "failed",
    ): Promise<void> {
        if (!this.client) {
            NetraLogger.notice("error", `${LOG_PREFIX}: Client not initialized`);
            return;
        }

        try {
            const url = apiPath`/evaluations/run/${runId}/item/${runItemId}/status`;
            const payload = { status, failureReason: error };
            await this.client.patch(url, payload);
            NetraLogger.info(`${LOG_PREFIX}: Reported failure - ${error}`);
        } catch (err) {
            const errorMsg = this._extractErrorMessage(err);
            NetraLogger.notice("error", `${LOG_PREFIX}: Failed to report failure:`, errorMsg);
        }
    }

    /**
     * Submit the run status.
     */
    async postRunStatus(runId: string, status: string): Promise<any> {
        if (!this.client) {
            NetraLogger.notice("error",
                `${LOG_PREFIX}: Client not initialized; cannot post run status`,
            );
            return { success: false };
        }

        try {
            const url = apiPath`/evaluations/run/${runId}/status`;
            const payload = { status };
            const response: AxiosResponse = await this.client.post(url, payload);
            const data = response.data;

            if (data && typeof data === "object" && "data" in data) {
                NetraLogger.info(`${LOG_PREFIX}: Completed test run successfully`);
                return data.data || {};
            }
            return data;
        } catch (error) {
            const errorMsg = this._extractErrorMessage(error);
            NetraLogger.notice("error",
                `${LOG_PREFIX}: Failed to post run status for run '${runId}':`,
                errorMsg,
            );
            return { success: false };
        }
    }

    /**
     * Extract error message from response or exception.
     */
    private _extractErrorMessage(error: any): string {
        // The time limit is the only thing that cancels a call.
        if (axios.isCancel(error)) {
            return `timed out after ${this.timeoutMs / 1000}s`;
        }
        if (axios.isAxiosError(error)) {
            const axiosError = error as AxiosError;
            if (axiosError.response?.data) {
                const responseData = axiosError.response.data as any;
                if (
                    typeof responseData === "object" &&
                    responseData.error &&
                    typeof responseData.error === "object"
                ) {
                    return responseData.error.message || error.message;
                }
            }
            return axiosError.message;
        }
        return error?.message || String(error);
    }
}
