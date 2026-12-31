/**
 * Internal HTTP client for Evaluation APIs
 */

import { Config } from "../../config";
import { NetraLogger } from "../../netraLogger";
import { HttpResponse, NetraHttpClient } from "../http-client";
import { EntryStatus, EvaluationScore, RunStatus } from "./models";

const TIMEOUT_ENV_VAR = "NETRA_EVALUATION_TIMEOUT";
const DEFAULT_TIMEOUT_SECONDS = 10.0;
/** A whole dataset comes in one response, which takes long on a slow connection. */
const DEFAULT_DATASET_TIMEOUT_SECONDS = 60.0;

export class EvaluationHttpClient extends NetraHttpClient {
  private readonly datasetTimeoutSeconds: number;

  constructor(config: Config) {
    super(config, TIMEOUT_ENV_VAR, DEFAULT_TIMEOUT_SECONDS);
    this.datasetTimeoutSeconds = this.getTimeout(TIMEOUT_ENV_VAR, DEFAULT_DATASET_TIMEOUT_SECONDS);
  }

  /**
   * Fetch dataset items for a dataset id
   */
  async getDataset(datasetId: string): Promise<any[]> {
    if (!this.isInitialized()) {
      NetraLogger.notice("error",
        `netra.evaluation: Evaluation client is not initialized; cannot fetch dataset '${datasetId}'`,
      );
      return [];
    }

    const response = await this.get(
      this.path`/evaluations/dataset/${datasetId}`,
      undefined,
      this.datasetTimeoutSeconds,
    );
    return this.extractData(response, []);
  }

  /**
   * Create a run for a dataset
   */
  async createRun(
    name: string,
    datasetId?: string,
    evaluatorsConfig?: Record<string, any>[],
  ): Promise<any> {
    if (!this.isInitialized()) {
      NetraLogger.notice("error",
        `netra.evaluation: Evaluation client is not initialized; cannot create run for dataset '${datasetId}'`,
      );
      return { success: false };
    }

    const payload = {
      name,
      datasetId,
      localEvaluators: evaluatorsConfig,
    };
    const response = await this.post("/evaluations/test_run", payload);

    if (!response.ok) {
      return { success: false };
    }

    return this.extractData(response, { success: false });
  }

  /**
   * Create an empty dataset and return backend data, or null on failure
   */
  async createDataset(name: string, tags?: string[]): Promise<Record<string, any> | null> {
    if (!this.isInitialized()) {
      NetraLogger.notice("error",
        "netra.evaluation: Evaluation client is not initialized; cannot create dataset",
      );
      return null;
    }

    const payload = {
      name,
      tags: tags ?? [],
    };

    const response = await this.post("/evaluations/dataset", payload);
    return this.extractCreatedRecord(response, "Failed to create dataset");
  }

  /**
   * Add a single item to an existing dataset and return backend data, or null on failure
   */
  async addDatasetItem(
    datasetId: string,
    itemPayload: Record<string, any>,
  ): Promise<Record<string, any> | null> {
    if (!this.isInitialized()) {
      NetraLogger.notice("error",
        `netra.evaluation: Evaluation client is not initialized; cannot add item to dataset '${datasetId}'`,
      );
      return null;
    }

    const response = await this.post(
      this.path`/evaluations/dataset/${datasetId}/items`,
      itemPayload,
    );
    return this.extractCreatedRecord(
      response,
      `Failed to add item to dataset '${datasetId}'`,
    );
  }

  /**
   * Return the record in the response's `data`, or null (and log) when the
   * request failed or `data` is missing or empty
   */
  private extractCreatedRecord(
    response: HttpResponse,
    failureMessage: string,
  ): Record<string, any> | null {
    if (!response.ok) {
      // Status 0 means no usable response, which the base client already logged.
      if (response.status !== 0) {
        const reason =
          response.data?.error?.message ?? `HTTP ${response.status}`;
        NetraLogger.notice("error", `netra.evaluation: ${failureMessage}: ${reason}`);
      }
      return null;
    }

    const record = response.data?.data;
    if (!record || typeof record !== "object" || Object.keys(record).length === 0) {
      NetraLogger.notice("error",
        `netra.evaluation: ${failureMessage}: response has no data`,
      );
      return null;
    }
    return record;
  }

  /**
   * Fetch test run results by run ID
   * @param runId The id of the run to fetch
   * @returns The run results data
   */
  async getRunResults(runId: string): Promise<any> {
    if (!this.isInitialized()) {
      NetraLogger.notice("error",
        "netra.evaluation: Evaluation client is not initialized; cannot fetch run",
      );
      return { success: false };
    }

    try {
      const response = await this.get(this.path`/evaluations/run/${runId}`);
      if (!response.ok) {
        const errorMessage =
          response.data?.error?.message ?? "Unknown error";
        NetraLogger.notice("error",
          `netra.evaluation: Failed to fetch run results for run '${runId}': ${errorMessage}`,
        );
        return null;
      }
      const data = this.extractData(response, null);
      if (data !== null) {
        NetraLogger.info("netra.evaluation: Run fetched successfully");
      }
      return data;
    } catch {
      NetraLogger.notice("error",
        `netra.evaluation: Failed to fetch run results for run '${runId}'`,
      );
      return null;
    }
  }

  /**
   * Submit a new run item to the backend
   */
  async postRunItem(runId: string, payload: Record<string, any>): Promise<any> {
    if (!this.isInitialized()) {
      NetraLogger.notice("error",
        "netra.evaluation: Evaluation client is not initialized; cannot post run item",
      );
      return { success: false };
    }

    const response = await this.post(this.path`/evaluations/run/${runId}/item`, payload);

    if (!response.ok) {
      return { success: false };
    }

    const data = this.extractData(response, { success: false });
    if (data && typeof data === "object" && "item" in data) {
      const runItem = data.item;
      if (runItem && typeof runItem === "object" && "id" in runItem) {
        return runItem.id;
      }
    }
    return data;
  }

  /**
   * Submit local evaluations result
   */
  async submitLocalEvaluations(
    runId: string,
    testRunItemId: string,
    evaluatorResults: Array<Record<string, any>>,
  ): Promise<any> {
    if (!this.isInitialized()) {
      NetraLogger.notice("error",
        "netra.evaluation: Evaluation client is not initialized; cannot submit local evaluations",
      );
      return { success: false };
    }

    const payload = { evaluatorResults };
    const response = await this.post(
      this.path`/evaluations/run/${runId}/item/${testRunItemId}/local-evaluations`,
      payload,
    );

    if (!response.ok) {
      return { success: false };
    }

    return this.extractData(response, { success: false });
  }

  /**
   * Submit the run status
   */
  async postRunStatus(runId: string, status: string): Promise<any> {
    if (!this.isInitialized()) {
      NetraLogger.notice("error",
        "netra.evaluation: Evaluation client is not initialized; cannot post run status",
      );
      return { success: false };
    }

    const payload = { status };
    const response = await this.post(
      this.path`/evaluations/run/${runId}/status`,
      payload,
    );

    if (!response.ok) {
      return { success: false };
    }

    const data = this.extractData(response, { success: false });
    if (data && typeof data === "object") {
      NetraLogger.info("netra.evaluation: Completed test run successfully");
    }
    return data;
  }

  /**
   * Check if a span exists in the backend
   */
  async getSpanById(spanId: string): Promise<any> {
    if (!this.isInitialized()) {
      NetraLogger.notice("error",
        "netra.evaluation: Evaluation client is not initialized; cannot get span",
      );
      return null;
    }

    try {
      const response = await this.get(this.path`sdk/traces/spans/${spanId}`);
      if (!response.ok) {
        return null;
      }
      return this.extractData(response, null);
    } catch {
      return null;
    }
  }

  /**
   * Wait until a span is available in the backend
   * Polls the GET /spans/:id endpoint to verify span availability before running evaluators
   */
  async waitForSpanIngestion(
    spanId?: string,
    timeoutSeconds: number = 60.0,
    pollIntervalSeconds: number = 1.0,
    initialDelaySeconds: number = 0.5,
  ): Promise<boolean> {
    if (!spanId) {
      return false;
    }

    await new Promise((resolve) =>
      setTimeout(resolve, initialDelaySeconds * 1000),
    );

    const deadline = Date.now() + timeoutSeconds * 1000;
    while (Date.now() < deadline) {
      const spanData = await this.getSpanById(spanId);
      if (spanData !== null) {
        return true;
      }
      await new Promise((resolve) =>
        setTimeout(resolve, pollIntervalSeconds * 1000),
      );
    }

    return false;
  }
}
