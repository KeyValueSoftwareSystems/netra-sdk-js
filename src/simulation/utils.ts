import axios from "axios";
import pLimit from "p-limit";
import { NetraLogger } from "../netraLogger";
import {
    assertSafeDownloadUrl,
    DownloadAgents,
    DownloadRefusedError,
    MAX_DOWNLOAD_REDIRECTS,
    maxDownloadBytes,
} from "./download-guard";
import { FileData, ProcessedFile, TaskResult } from "./models";
import { createPrivateAxios, MAX_TIMER_MS } from "./private-axios";
import { BaseTask } from "./task";

type LimitFunction = ReturnType<typeof pLimit>;

const LOG_PREFIX = "netra.simulation";
const DEFAULT_FILE_DOWNLOAD_TIMEOUT_S = 30;
const MAX_FILE_DOWNLOAD_WORKERS = 8;

let _cachedFileDownloadTimeoutMs: number | null = null;

/**
 * Format the trace ID as a 32-digit hexadecimal string.
 *
 * @param traceId - The integer trace ID to format
 * @returns The formatted trace ID as a hexadecimal string
 */
export function formatTraceId(traceId: number): string {
    return traceId.toString(16).padStart(32, "0");
}

/**
 * Validate required inputs for simulation.
 *
 * @param datasetId - The dataset identifier to validate
 * @param task - The task function to validate
 * @param maxTurns - The turn limit to validate
 * @returns True if inputs are valid, false otherwise
 */
export function validateSimulationInputs(
    datasetId: string,
    task: BaseTask,
    maxTurns: number,
): boolean {
    if (!datasetId) {
        NetraLogger.notice("error", `${LOG_PREFIX}: dataset_id is required`);
        return false;
    }
    if (!(task instanceof BaseTask)) {
        NetraLogger.notice("error", `${LOG_PREFIX}: task must be a BaseTask instance`);
        return false;
    }
    if (!Number.isInteger(maxTurns) || maxTurns <= 0) {
        NetraLogger.notice("error", `${LOG_PREFIX}: maxTurns must be a positive whole number, got ${maxTurns}`);
        return false;
    }
    return true;
}

/**
 * Get the file download timeout in milliseconds.
 *
 * Reads from the `NETRA_SIMULATION_FILE_DOWNLOAD_TIMEOUT` environment
 * variable (value in seconds) on first access and caches the result.
 * Falls back to the default of 30 s.
 *
 * @returns Timeout in milliseconds
 */
function _getFileDownloadTimeout(): number {
    if (_cachedFileDownloadTimeoutMs !== null) {
        return _cachedFileDownloadTimeoutMs;
    }

    const envVal = process.env.NETRA_SIMULATION_FILE_DOWNLOAD_TIMEOUT;
    if (envVal) {
        const parsed = parseFloat(envVal);
        if (!isNaN(parsed) && parsed > 0) {
            _cachedFileDownloadTimeoutMs = parsed * 1000;
            return _cachedFileDownloadTimeoutMs;
        }
        NetraLogger.notice("warn",
            `${LOG_PREFIX}: Invalid file download timeout '${envVal}', using default ${DEFAULT_FILE_DOWNLOAD_TIMEOUT_S}s`,
        );
    }
    _cachedFileDownloadTimeoutMs = DEFAULT_FILE_DOWNLOAD_TIMEOUT_S * 1000;
    return _cachedFileDownloadTimeoutMs;
}

/**
 * Sends no headers of its own beyond axios' `User-Agent` and `Accept-Encoding`.
 * A function, because creating the client on import would break an app whose
 * tests mock axios.
 */
const createDownloadClient = () =>
    createPrivateAxios({
        responseType: "arraybuffer",
        // Redirects are followed by hand, because each target needs a DNS check first.
        maxRedirects: 0,
        validateStatus: (status) => status >= 200 && status < 400,
        transformResponse: [],
    });

/**
 * Download a URL, following at most {@link MAX_DOWNLOAD_REDIRECTS} redirects.
 * Every target is checked before the request, and by the agents again when the
 * socket connects.
 */
async function _download(downloadUrl: string, signal: AbortSignal): Promise<Buffer> {
    const downloadClient = createDownloadClient();
    const agents = new DownloadAgents();
    try {
        let url = await assertSafeDownloadUrl(downloadUrl);
        for (let redirects = 0; ; redirects++) {
            agents.addTarget(url);
            const response = await downloadClient.get<Buffer>(url.href, {
                signal,
                maxContentLength: maxDownloadBytes(),
                httpAgent: agents.httpAgent,
                httpsAgent: agents.httpsAgent,
            });
            if (response.status < 300) return response.data;

            const location: unknown = response.headers.location;
            if (typeof location !== "string") throw new Error(`HTTP ${response.status}`);
            if (redirects === MAX_DOWNLOAD_REDIRECTS) {
                throw new Error(`more than ${MAX_DOWNLOAD_REDIRECTS} redirects`);
            }
            url = await assertSafeDownloadUrl(resolveLocation(location, url));
        }
    } finally {
        agents.destroy();
    }
}

function resolveLocation(location: string, from: URL): string {
    try {
        return new URL(location, from).href;
    } catch {
        // Not the original error: its `input` holds the whole URL.
        throw new Error("redirect target is not a valid URL");
    }
}

/**
 * What to tell Netra about a failed download. Network errors are reduced to
 * their code, because their text names addresses of the app's network.
 */
function _failureReason(error: unknown): string {
    if (axios.isAxiosError(error)) {
        if (error.response) return `HTTP ${error.response.status}`;
        // A Node error comes wrapped, as the cause. axios' own errors have no
        // cause, and their messages name no address.
        if (error.code && error.cause) return error.code;
    }
    return error instanceof Error ? error.message : String(error);
}

/** What the local log says on top of the reason, if there is more to say. */
function _failureDetail(error: unknown, reason: string): string {
    if (!(error instanceof Error)) return "";
    // A refusal by the agents arrives wrapped in an AxiosError.
    const cause = axios.isAxiosError(error) ? error.cause : undefined;
    const refusal = [error, cause].find((e) => e instanceof DownloadRefusedError);
    const detail = refusal ? refusal.detail : error.message;
    return detail === reason ? "" : ` (${detail})`;
}

/**
 * Download a single file from its pre-signed URL and base64-encode the content.
 *
 * @param fileData - Metadata with the download URL
 * @param timeoutMs - Time limit for the whole download: DNS check, redirects and body
 * @param batchSignal - AbortSignal to cancel the download if another file in
 *                      the batch fails
 * @returns ProcessedFile with base64-encoded data
 * @throws Error if the download fails, with contextual information about which
 *         file failed and the HTTP status (if available)
 */
async function _downloadSingleFile(
    fileData: FileData,
    timeoutMs: number,
    batchSignal: AbortSignal,
): Promise<ProcessedFile> {
    // One controller for both, as AbortSignal.any() needs Node 20.
    const controller = new AbortController();
    const cancel = () => controller.abort();
    if (batchSignal.aborted) cancel();
    batchSignal.addEventListener("abort", cancel, { once: true });

    // The race ends a DNS lookup too, which can't be aborted.
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
            reject(new Error(`timed out after ${timeoutMs / 1000}s (NETRA_SIMULATION_FILE_DOWNLOAD_TIMEOUT)`));
            cancel();
        }, Math.min(timeoutMs, MAX_TIMER_MS));
    });

    try {
        const content = await Promise.race([_download(fileData.downloadUrl, controller.signal), timeout]);
        return {
            fileName: fileData.fileName,
            contentType: fileData.contentType,
            description: fileData.description,
            data: content.toString("base64"),
        };
    } catch (error) {
        if (axios.isCancel(error)) {
            throw new Error(
                `Download of '${fileData.fileName}' was cancelled`,
            );
        }

        const reason = _failureReason(error);
        NetraLogger.notice("error",
            `${LOG_PREFIX}: Failed to download file '${fileData.fileName}': ${reason}${_failureDetail(error, reason)}`,
        );

        throw new Error(
            `Failed to download file '${fileData.fileName}': ${reason}`,
        );
    } finally {
        clearTimeout(timer);
        batchSignal.removeEventListener("abort", cancel);
    }
}

/**
 * Parse raw attachment entries from the backend into typed FileData objects.
 *
 * Entries missing a `fileName` or `downloadUrl` are skipped with a warning.
 *
 * @param rawFiles - Array of attachment objects from the API response
 * @returns Parsed FileData array (empty when input is null/undefined)
 */
export function parseFiles(
    rawFiles: Array<Record<string, string>> | null | undefined,
): FileData[] {
    if (!rawFiles) {
        return [];
    }

    const parsed: FileData[] = [];
    for (const entry of rawFiles) {
        const fileName = entry.fileName || "";
        const downloadUrl = entry.downloadUrl || "";

        if (!fileName || !downloadUrl) {
            NetraLogger.warn(
                `${LOG_PREFIX}: Skipping malformed file attachment (missing fileName or downloadUrl)`,
            );
            continue;
        }

        parsed.push({
            fileName,
            contentType: entry.contentType || "",
            description: entry.description || undefined,
            downloadUrl,
        });
    }

    return parsed;
}

/**
 * Download and base64-encode a batch of files concurrently.
 *
 * Uses up to {@link MAX_FILE_DOWNLOAD_WORKERS} parallel downloads.  If any
 * single download fails, outstanding downloads are cancelled via
 * AbortController and the error propagates to the caller.
 *
 * @param files - Array of FileData objects to download
 * @returns Array of ProcessedFile objects with base64-encoded data, or null
 *          when the input array is empty / undefined
 * @throws Error if any file download fails
 */
export async function processFiles(
    files: FileData[] | null | undefined,
): Promise<ProcessedFile[] | null> {
    if (!files || files.length === 0) {
        return null;
    }

    const timeoutMs = _getFileDownloadTimeout();
    const limit: LimitFunction = pLimit(MAX_FILE_DOWNLOAD_WORKERS);
    const controller = new AbortController();

    const downloadPromises = files.map((file) =>
        limit(() => _downloadSingleFile(file, timeoutMs, controller.signal)),
    );

    try {
        return await Promise.all(downloadPromises);
    } catch (error) {
        controller.abort();
        limit.clearQueue();
        throw error;
    }
}

/**
 * Execute a task function (sync or async) and return its TaskResult.
 *
 * When `rawFiles` is provided, the files are downloaded and base64-encoded
 * before being passed to the task's `run` method.
 *
 * @param task - The task function to execute
 * @param message - The input message to pass to the task
 * @param sessionId - The current session identifier
 * @param rawFiles - Optional array of file metadata to download and forward
 * @param setupContext - Optional dict from beforeAll / before hooks
 * @returns The TaskResult the task returned (message, sessionId and optional output)
 * @throws Error if the task returns an unsupported type, an invalid `output`, or file download fails
 */
export async function executeTask(
    task: BaseTask,
    message: string,
    sessionId: string | null,
    rawFiles?: FileData[] | null,
    setupContext?: Record<string, any> | null,
): Promise<TaskResult> {
    const processedFiles = rawFiles && rawFiles.length > 0
        ? await processFiles(rawFiles)
        : null;

    const result = task.run(message, sessionId, processedFiles, setupContext);

    const resolvedResult = result instanceof Promise ? await result : result;

    if (
        typeof resolvedResult === "object" &&
        resolvedResult !== null &&
        "message" in resolvedResult &&
        "sessionId" in resolvedResult
    ) {
        validateTaskOutput(resolvedResult.output);
        return resolvedResult;
    }

    throw new Error(
        `Task must return TaskResult, got ${typeof resolvedResult}`,
    );
}

/**
 * Checks `TaskResult.output`: a plain object that survives JSON serialization and has no `message`
 * key (the reply text travels as `message`).
 */
/**
 * Checks `TaskResult.output.files`: absent, or an array of URL strings. Netra reads `files` only as a
 * list of strings (the `{{agent_documents}}` variable) and refuses any other shape, so a mistake fails
 * here, in the task, instead of in the middle of a run.
 */
function validateOutputFiles(files: unknown): void {
    if (files === undefined || files === null) return;
    const expected = 'TaskResult.output.files must be an array of file URL strings, e.g. ["https://..."]';
    if (!Array.isArray(files)) {
        throw new Error(`${expected}; got ${typeof files}`);
    }
    const bad = files.findIndex((file) => typeof file !== "string");
    if (bad >= 0) {
        const value: unknown = files[bad];
        throw new Error(`${expected}; item ${bad} is ${value === null ? "null" : Array.isArray(value) ? "an array" : typeof value}`);
    }
}

export function validateTaskOutput(output: unknown): void {
    if (output === undefined || output === null) return;
    if (typeof output !== "object" || Array.isArray(output) || Object.getPrototypeOf(output) !== Object.prototype) {
        throw new Error(`TaskResult.output must be a plain object, got ${Array.isArray(output) ? "array" : typeof output}`);
    }
    if ("message" in output) {
        throw new Error("TaskResult.output must not contain 'message'; pass the reply text as message");
    }
    validateOutputFiles((output as { files?: unknown }).files);
    try {
        JSON.stringify(output);
    } catch (error) {
        throw new Error(`TaskResult.output must be JSON-serializable: ${(error as Error).message}`);
    }
}
