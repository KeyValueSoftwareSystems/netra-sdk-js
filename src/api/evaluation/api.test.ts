import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Config } from "../../config";
import { NetraLogger } from "../../netraLogger";
import { Evaluation } from "./api";
import { EvaluationHttpClient } from "./client";
import { buildItemPayload } from "./utils";

describe("Evaluation dataset item name and tags", () => {
  let evaluation: Evaluation;
  let addDatasetItem: ReturnType<typeof vi.fn>;
  let getDataset: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    evaluation = new Evaluation(new Config());
    addDatasetItem = vi.fn().mockResolvedValue({ id: "item-1" });
    getDataset = vi.fn();
    (evaluation as unknown as { client: EvaluationHttpClient }).client = {
      addDatasetItem,
      getDataset,
    } as unknown as EvaluationHttpClient;
  });

  const sentPayload = () => addDatasetItem.mock.calls[0][1];

  describe("addDatasetItem", () => {
    it("sends name as metadata.scenarioName and drops the name key", async () => {
      await evaluation.addDatasetItem("dataset-1", {
        input: "hi",
        name: "Refund flow",
        tags: ["billing"],
      });

      expect(sentPayload()).toEqual({
        input: "hi",
        tags: ["billing"],
        metadata: { scenarioName: "Refund flow" },
      });
    });

    it("merges name into existing metadata", async () => {
      await evaluation.addDatasetItem("dataset-1", {
        input: "hi",
        name: "Refund flow",
        metadata: { cost: 1 },
      });

      expect(sentPayload().metadata).toEqual({ cost: 1, scenarioName: "Refund flow" });
    });

    it("keeps an explicit metadata.scenarioName", async () => {
      await evaluation.addDatasetItem("dataset-1", {
        input: "hi",
        name: "From name",
        metadata: { scenarioName: "From metadata" },
      });

      expect(sentPayload()).toEqual({
        input: "hi",
        metadata: { scenarioName: "From metadata" },
      });
    });

    it("does not mutate the caller's metadata", async () => {
      const metadata = { cost: 1 };

      await evaluation.addDatasetItem("dataset-1", { input: "hi", name: "Refund flow", metadata });

      expect(metadata).toEqual({ cost: 1 });
    });

    it("sends only accepted fields for a DatasetEntry (no id or datasetId)", async () => {
      const entry = { id: "e-1", input: "hi", datasetId: "dataset-1", expectedOutput: "ok" };

      await evaluation.addDatasetItem("dataset-1", entry);

      expect(sentPayload()).toEqual({ input: "hi", expectedOutput: "ok" });
    });

    it("re-adds a fetched record with its name and tags, without id or datasetId", async () => {
      const record = {
        id: "item-1",
        datasetId: "dataset-1",
        input: "hi",
        expectedOutput: "ok",
        name: "Refund flow",
        tags: ["a"],
      };

      await evaluation.addDatasetItem("dataset-2", record);

      expect(sentPayload()).toEqual({
        input: "hi",
        expectedOutput: "ok",
        tags: ["a"],
        metadata: { scenarioName: "Refund flow" },
      });
    });
  });

  describe("runTestSuite with local items", () => {
    const contextFor = (item: unknown) =>
      (evaluation as unknown as { createItemContext: (i: number, item: unknown) => any }).createItemContext(0, item);

    it("sends the name as metadata.scenarioName on the run item", () => {
      const payload = buildItemPayload(contextFor({ input: "hi", name: "Refund flow" }), "pending");

      expect(payload.metadata).toEqual({ scenarioName: "Refund flow" });
      expect(payload.datasetItemId).toBeUndefined();
    });

    it("merges the name into existing metadata, and an explicit scenarioName wins", () => {
      expect(contextFor({ input: "hi", name: "Refund flow", metadata: { cost: 1 } }).metadata).toEqual({
        cost: 1,
        scenarioName: "Refund flow",
      });
      expect(
        contextFor({ input: "hi", name: "From name", metadata: { scenarioName: "From metadata" } }).metadata,
      ).toEqual({ scenarioName: "From metadata" });
    });

    it("does not mutate the caller's metadata, and leaves unnamed items unchanged", () => {
      const metadata = { cost: 1 };

      contextFor({ input: "hi", name: "Refund flow", metadata });

      expect(metadata).toEqual({ cost: 1 });
      expect(contextFor({ input: "hi", metadata }).metadata).toBe(metadata);
      expect(contextFor({ input: "hi" }).metadata).toBeUndefined();
    });

    it("sends a fetched record by id", () => {
      const payload = buildItemPayload(
        contextFor({ id: "item-1", datasetId: "dataset-1", input: "hi", name: "Refund flow" }),
        "pending",
      );

      expect(payload.datasetItemId).toBe("item-1");
      expect(payload.metadata).toBeUndefined();
    });
  });

  describe("getDataset", () => {
    it("reads name and tags", async () => {
      getDataset.mockResolvedValue([
        { id: "item-1", datasetId: "dataset-1", input: "hi", name: "Refund flow", tags: ["a"] },
      ]);

      const result = await evaluation.getDataset("dataset-1");

      expect(result?.items).toEqual([
        {
          id: "item-1",
          input: "hi",
          datasetId: "dataset-1",
          expectedOutput: "",
          name: "Refund flow",
          tags: ["a"],
        },
      ]);
    });

    it("defaults missing name and tags", async () => {
      getDataset.mockResolvedValue([{ id: "item-1", datasetId: "dataset-1", input: "hi" }]);

      const [record] = (await evaluation.getDataset("dataset-1"))!.items;

      expect(record.name).toBeUndefined();
      expect(record.tags).toEqual([]);
    });

    it("ignores malformed name and tags", async () => {
      getDataset.mockResolvedValue([
        { id: "item-1", datasetId: "dataset-1", input: "hi", name: 5, tags: ["a", 3, null] },
        { id: "item-2", datasetId: "dataset-1", input: "hi", tags: "a" },
      ]);

      const [first, second] = (await evaluation.getDataset("dataset-1"))!.items;

      expect(first.name).toBeUndefined();
      expect(first.tags).toEqual(["a"]);
      expect(second.tags).toEqual([]);
    });
  });
});

describe("Evaluation dataset writes", () => {
  const dataset = {
    id: "dataset-1",
    name: "Refunds",
    tags: ["billing"],
    projectId: "project-1",
    organizationId: "org-1",
    createdBy: "user-1",
    updatedBy: "user-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    deletedAt: null,
  };
  const item = {
    id: "item-1",
    datasetId: "dataset-1",
    projectId: "project-1",
    organizationId: "org-1",
    source: "sdk",
    sourceId: null,
    input: "hi",
    expectedOutput: "ok",
    isActive: true,
    tags: ["billing"],
    metadata: { cost: 1 },
    createdBy: "user-1",
    updatedBy: "user-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    deletedAt: null,
  };

  let fetchMock: ReturnType<typeof vi.fn>;
  let logNotice: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.stubEnv("NETRA_OTLP_ENDPOINT", "https://netra.test");
    vi.stubEnv("NETRA_EVALUATION_TIMEOUT", "10");
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    logNotice = vi.spyOn(NetraLogger, "notice").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const respondWith = (status: number, body: unknown) =>
    fetchMock.mockResolvedValue(new Response(JSON.stringify(body), { status }));

  describe.each([
    {
      method: "createDataset",
      call: () => new Evaluation(new Config()).createDataset("Refunds", ["billing"]),
      created: dataset,
      failure: "Failed to create dataset",
    },
    {
      method: "addDatasetItem",
      call: () => new Evaluation(new Config()).addDatasetItem("dataset-1", { input: "hi" }),
      created: item,
      failure: "Failed to add item to dataset 'dataset-1'",
    },
  ])("$method", ({ call, created, failure }) => {
    it("returns the created record on success", async () => {
      respondWith(201, { success: true, data: created });

      expect(await call()).toEqual(created);
      expect(logNotice).not.toHaveBeenCalled();
    });

    it("returns null and logs the backend message on an HTTP error", async () => {
      respondWith(400, { success: false, data: null, error: { code: 400, message: "Bad name" } });

      expect(await call()).toBeNull();
      expect(logNotice).toHaveBeenCalledExactlyOnceWith("error", `netra.evaluation: ${failure}: Bad name`);
    });

    it("returns null and logs the status on an HTTP error without a message", async () => {
      respondWith(502, {});

      expect(await call()).toBeNull();
      expect(logNotice).toHaveBeenCalledExactlyOnceWith("error", `netra.evaluation: ${failure}: HTTP 502`);
    });

    it("returns null and logs once on a network error", async () => {
      const networkError = new TypeError("fetch failed");
      fetchMock.mockRejectedValue(networkError);

      expect(await call()).toBeNull();
      expect(logNotice).toHaveBeenCalledExactlyOnceWith(
        "error",
        expect.stringMatching(/^netra: POST .* failed:$/),
        networkError,
      );
    });

    it("returns null and logs once on a timeout", async () => {
      vi.useFakeTimers();
      fetchMock.mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          }),
      );

      const result = call();
      await vi.advanceTimersByTimeAsync(10_000);

      expect(await result).toBeNull();
      expect(logNotice).toHaveBeenCalledExactlyOnceWith(
        "error",
        expect.stringMatching(/^netra: POST .* failed:$/),
        expect.objectContaining({ name: "AbortError" }),
      );
    });

    it("returns null, logs and sends nothing when the client is not initialized", async () => {
      vi.stubEnv("NETRA_OTLP_ENDPOINT", "");

      expect(await call()).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(logNotice).toHaveBeenCalledExactlyOnceWith(
        "error",
        expect.stringContaining("Evaluation client is not initialized"),
      );
    });

    it.each([
      ["no data key", { success: true }],
      ["an empty body", {}],
      ["a null body", null],
      ["null data", { success: true, data: null }],
      ["empty object data", { success: true, data: {} }],
      ["empty array data", { success: true, data: [] }],
    ])("returns null and logs on a successful status with %s", async (_case, body) => {
      respondWith(200, body);

      expect(await call()).toBeNull();
      expect(logNotice).toHaveBeenCalledExactlyOnceWith(
        "error",
        `netra.evaluation: ${failure}: response has no data`,
      );
    });
  });
});

describe("Evaluation.runTestSuite concurrency", () => {
  it("runs an item's evaluators only once its span has arrived", async () => {
    const evaluation = new Evaluation(new Config());
    const events: string[] = [];
    (evaluation as unknown as { client: Partial<EvaluationHttpClient> }).client = {
      createRun: async () => ({ id: "run-1" }),
      postRunItem: async () => "item-1",
      waitForSpanIngestion: async (spanId) => {
        expect(spanId).toMatch(/^[0-9a-f]{16}$/);
        await new Promise((resolve) => setTimeout(resolve, 20));
        events.push("span arrived");
        return true;
      },
      submitLocalEvaluations: async () => ({}),
      postRunStatus: async () => ({}),
    };
    const evaluate = () => {
      events.push("evaluated");
      return { evaluatorName: "check", result: true, isPassed: true };
    };

    await evaluation.runTestSuite(
      "suite",
      { items: [{ input: "q" }] } as never,
      async () => "answer",
      [{ config: { name: "check", label: "Check", scoreType: "boolean" }, evaluate }],
    );

    expect(events).toEqual(["span arrived", "evaluated"]);
  });

  it("does not hold an evaluator slot while waiting for a span", async () => {
    const evaluation = new Evaluation(new Config());
    let waiting = 0;
    let spansArrived: () => void = () => {};
    const arrival = new Promise<void>((resolve) => (spansArrived = resolve));
    const evaluate = vi.fn(() => ({ evaluatorName: "check", result: true, isPassed: true }));
    (evaluation as unknown as { client: Partial<EvaluationHttpClient> }).client = {
      createRun: async () => ({ id: "run-1" }),
      postRunItem: async () => "item-1",
      // No span arrives until all 10 items wait, which needs more than the 2 slots.
      waitForSpanIngestion: async () => {
        if (++waiting === 10) spansArrived();
        await arrival;
        return true;
      },
      submitLocalEvaluations: async () => ({}),
      postRunStatus: async () => ({}),
    };
    const items = Array.from({ length: 10 }, (_, i) => ({ input: `q${i}` }));

    await evaluation.runTestSuite(
      "suite",
      { items } as never,
      async () => "answer",
      [{ config: { name: "check", label: "Check", scoreType: "boolean" }, evaluate }],
      2,
    );

    expect(evaluate).toHaveBeenCalledTimes(10);
  });

  it("runs at most maxConcurrency evaluators at once", async () => {
    const evaluation = new Evaluation(new Config());
    (evaluation as unknown as { client: Partial<EvaluationHttpClient> }).client = {
      createRun: async () => ({ id: "run-1" }),
      postRunItem: async () => "item-1",
      waitForSpanIngestion: async () => true,
      submitLocalEvaluations: async () => ({}),
      postRunStatus: async () => ({}),
    };
    let running = 0;
    let mostAtOnce = 0;
    let evaluated = 0;
    const evaluator = {
      config: { name: "check", label: "Check", scoreType: "boolean" },
      evaluate: async () => {
        mostAtOnce = Math.max(mostAtOnce, ++running);
        await new Promise((resolve) => setTimeout(resolve, 10));
        running--;
        evaluated++;
        return { evaluatorName: "check", result: true, isPassed: true };
      },
    };
    const items = Array.from({ length: 20 }, (_, i) => ({ input: `q${i}` }));

    const result = await evaluation.runTestSuite("suite", { items } as never, async () => "answer", [evaluator], 2);

    expect(result?.items).toHaveLength(20);
    expect(evaluated).toBe(20);
    expect(mostAtOnce).toBe(2);
  });
});
