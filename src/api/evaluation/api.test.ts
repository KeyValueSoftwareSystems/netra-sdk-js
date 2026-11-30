import { beforeEach, describe, expect, it, vi } from "vitest";
import { Config } from "../../config";
import { Evaluation } from "./api";
import { EvaluationHttpClient } from "./client";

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

    it("sends a DatasetEntry unchanged", async () => {
      const entry = { id: "e-1", input: "hi", datasetId: "dataset-1", expectedOutput: "ok" };

      await evaluation.addDatasetItem("dataset-1", entry);

      expect(sentPayload()).toBe(entry);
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
