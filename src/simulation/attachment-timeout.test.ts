/**
 * `NETRA_SIMULATION_FILE_DOWNLOAD_TIMEOUT` covers a whole download. The setting is
 * read once per process, so these tests have a file of their own.
 */
import dns from "node:dns";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closeServers, redirect, SeenRequest, sendJson, serve } from "../__fixtures__/local-server";
import { Config } from "../config";
import { NetraLogger } from "../netraLogger";
import { Simulation } from "./api";
import { BaseTask } from "./task";

class NeverReachedTask extends BaseTask {
    run() {
        return { message: "reply", sessionId: "session-1" };
    }
}

beforeEach(() => {
    vi.stubEnv("NETRA_SIMULATION_FILE_DOWNLOAD_TIMEOUT", "0.4");
    vi.stubEnv("NETRA_SIMULATION_ALLOWED_FILE_HOSTS", "127.0.0.1");
    vi.spyOn(NetraLogger, "notice").mockImplementation(() => {});
});

afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await closeServers();
});

async function runWithAttachments(...downloadUrls: string[]) {
    const attachments = downloadUrls.map((downloadUrl, i) => ({ fileName: `${i}.txt`, contentType: "text/plain", downloadUrl }));
    const api = await serve((request: SeenRequest, res) => {
        if (request.url.endsWith("/initialize")) return sendJson(res, { id: "run-1", items: [{ testRunItemId: "item-1" }] });
        sendJson(res, { userMessage: "hello", turnId: "turn-1", attachments });
    });
    vi.stubEnv("NETRA_OTLP_ENDPOINT", `http://localhost:${api.port}/telemetry`);
    const started = Date.now();
    const result = await new Simulation(new Config()).runSimulation({ name: "sim", datasetId: "d", task: new NeverReachedTask(), maxTurns: 1 });
    return { error: result?.failed[0]?.error, ms: Date.now() - started };
}

describe("attachment time limit", () => {
    it("stops a file that arrives a byte at a time", async () => {
        const files = await serve((_request, res) => {
            const drip = setInterval(() => res.write("x"), 50);
            res.on("close", () => clearInterval(drip));
        });
        const { error, ms } = await runWithAttachments(`${files.url}/a`);
        expect(error).toContain("timed out after 0.4s");
        expect(error).toContain("NETRA_SIMULATION_FILE_DOWNLOAD_TIMEOUT");
        expect(ms).toBeLessThan(2000);
    }, 4000);

    it("counts redirects against the same limit", async () => {
        const files = await serve((request, res) => {
            setTimeout(() => (request.url === "/xxx" ? res.end("ok") : redirect(res, 302, `${request.url}x`)), 180);
        });
        const { error } = await runWithAttachments(`${files.url}/`);
        expect(error).toContain("timed out after 0.4s");
    }, 4000);

    it("counts the DNS lookup too", async () => {
        vi.spyOn(dns.promises, "lookup").mockReturnValue(new Promise(() => {}) as never);
        const { error } = await runWithAttachments("https://files.example.test/a");
        expect(error).toContain("timed out after 0.4s");
    }, 4000);

    it("cancels the other downloads of a turn when one fails", async () => {
        let closed: () => void = () => {};
        const slowRequestClosed = new Promise<void>((resolve) => (closed = resolve));
        const files = await serve((request, res) => {
            if (request.url === "/slow") {
                res.on("close", closed);
                res.write("x");
                return;
            }
            setTimeout(() => res.writeHead(404).end(), 50);
        });
        const { error, ms } = await runWithAttachments(`${files.url}/slow`, `${files.url}/missing`);
        expect(error).toBe("Failed to download file '1.txt': HTTP 404");
        expect(ms).toBeLessThan(350);
        await slowRequestClosed;
    }, 4000);
});
