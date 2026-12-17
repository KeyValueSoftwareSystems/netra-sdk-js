import { describe, expect, it, vi } from "vitest";
import { Config } from "../config";
import { SimulationHttpClient } from "./client";
import { TaskResult } from "./models";
import { BaseTask } from "./task";
import { executeTask, validateTaskOutput } from "./utils";

class FixedTask extends BaseTask {
    constructor(private readonly result: TaskResult) {
        super();
    }

    run(): TaskResult {
        return this.result;
    }
}

describe("executeTask", () => {
    it("returns the task result without output", async () => {
        const result = await executeTask(new FixedTask({ message: "hi", sessionId: "s1" }), "hello", null);
        expect(result).toEqual({ message: "hi", sessionId: "s1" });
    });

    it("returns the task's structured output", async () => {
        const task = new FixedTask({ message: "report ready", sessionId: "s1", output: { files: ["https://x/r.pdf"] } });
        const result = await executeTask(task, "hello", null);
        expect(result.output).toEqual({ files: ["https://x/r.pdf"] });
    });

    it("rejects output that carries its own message", async () => {
        const task = new FixedTask({ message: "hi", sessionId: "s1", output: { message: "other" } });
        await expect(executeTask(task, "hello", null)).rejects.toThrow("must not contain 'message'");
    });
});

describe("validateTaskOutput", () => {
    it("accepts a missing output", () => {
        expect(() => validateTaskOutput(undefined)).not.toThrow();
    });

    it("rejects arrays and non-objects", () => {
        expect(() => validateTaskOutput(["https://x/a.pdf"])).toThrow("must be a plain object, got array");
        expect(() => validateTaskOutput("https://x/a.pdf")).toThrow("must be a plain object, got string");
        expect(() => validateTaskOutput(new Date())).toThrow("must be a plain object");
    });

    it("accepts files as an array of URL strings, or no files", () => {
        expect(() => validateTaskOutput({ files: ["https://x/a.pdf", "https://x/b.docx"] })).not.toThrow();
        expect(() => validateTaskOutput({ files: [] })).not.toThrow();
        expect(() => validateTaskOutput({ other: 1 })).not.toThrow();
    });

    it.each([
        ["https://x/a.pdf", "got string"],
        [{ url: "https://x/a.pdf" }, "got object"],
        [[{ url: "https://x/a.pdf" }], "item 0 is object"],
        [["https://x/a.pdf", 3], "item 1 is number"],
        [[null], "item 0 is null"],
    ])("rejects files %j, saying why", (files, why) => {
        expect(() => validateTaskOutput({ files })).toThrow(
            `TaskResult.output.files must be an array of file URL strings, e.g. ["https://..."]; ${why}`,
        );
    });

    it("rejects values JSON cannot serialize", () => {
        const cyclic: Record<string, unknown> = {};
        cyclic.self = cyclic;
        expect(() => validateTaskOutput(cyclic)).toThrow("JSON-serializable");
    });
});

describe("SimulationHttpClient.triggerConversation", () => {
    function clientWithPost() {
        const post = vi.fn().mockResolvedValue({ data: { data: { decision: "stop" } } });
        const client = new SimulationHttpClient(new Config());
        (client as unknown as { client: { post: typeof post } }).client = { post };
        return { client, post };
    }

    it("sends only the message when there is no output", async () => {
        const { client, post } = clientWithPost();
        await client.triggerConversation("hi", "t1", "s1", "trace");
        expect(post.mock.calls[0][1].agentResponse).toEqual({ message: "hi" });
    });

    it("sends the output next to the message", async () => {
        const { client, post } = clientWithPost();
        await client.triggerConversation("here it is", "t1", "s1", "trace", { files: ["https://x/a.pdf"] });
        expect(post.mock.calls[0][1].agentResponse).toEqual({ files: ["https://x/a.pdf"], message: "here it is" });
    });
});
