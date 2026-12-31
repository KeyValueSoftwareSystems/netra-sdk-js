/** `Netra.simulation.runSimulation` against a local API server. */
import axios from "axios";
import http from "node:http";
import dns from "node:dns";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
    closeServers,
    redirect,
    SeenRequest,
    sendEndlessBody,
    sendJson,
    serve,
    serveHttpsUpgrade,
    serveProxy,
} from "../__fixtures__/local-server";
import { Config } from "../config";
import { NetraLogger } from "../netraLogger";
import { Simulation } from "./api";
import { ProcessedFile, TaskResult } from "./models";
import { BaseTask } from "./task";

/** Answers like Netra: one item, and a conversation that never stops on its own. */
function answer(request: SeenRequest, res: http.ServerResponse, attachments?: unknown[]): void {
    if (request.url.endsWith("/multi-turn/initialize")) {
        return sendJson(res, { id: "run-1", items: [{ testRunItemId: "item-1", datasetItemId: "scenario-1" }] });
    }
    if (request.url.endsWith("/first-turn")) {
        return sendJson(res, { datasetItemId: "scenario-1", userMessage: "hello", turnId: "turn-1", attachments });
    }
    if (request.url.endsWith("/agent-response")) {
        return sendJson(res, { decision: "continue", userMessages: [{ turnId: "turn-n", userMessage: "more" }] });
    }
    sendJson(res, {});
}

class RecordingTask extends BaseTask {
    turns = 0;
    files: ProcessedFile[] | null | undefined;

    run(_message: string, _sessionId?: string | null, files?: ProcessedFile[] | null): TaskResult {
        this.turns++;
        this.files = files;
        return { message: "reply", sessionId: "session-1" };
    }
}

class FailingTask extends BaseTask {
    run(): TaskResult {
        throw new Error("task broke");
    }
}

let notice: { mock: { calls: unknown[][] } };
const loggedText = () => notice.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
const failureReports = (seen: SeenRequest[]) => seen.filter((r) => r.method === "PATCH");

beforeEach(() => {
    vi.stubEnv("NETRA_API_KEY", "fake-key");
    notice = vi.spyOn(NetraLogger, "notice").mockImplementation(() => {});
});

afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await closeServers();
});

function simulationFor(endpoint: string): Simulation {
    vi.stubEnv("NETRA_OTLP_ENDPOINT", `${endpoint}/telemetry`);
    return new Simulation(new Config());
}

const options = (task: BaseTask) => ({ name: "sim", datasetId: "d", task });

describe("runSimulation redirects", () => {
    it.each([301, 302, 303, 307, 308])("sends nothing to another host after a %i on starting the run", async (status) => {
        const other = await serve((_request, res) => sendJson(res, {}));
        const api = await serve((_request, res) => redirect(res, status, `${other.url}/elsewhere`));

        const result = await simulationFor(api.url).runSimulation(options(new RecordingTask()));

        expect(other.seen.map((r) => [r.method, r.headers["x-api-key"]])).toEqual([]);
        expect(result).toBeNull();
        expect(loggedText()).toContain(other.url);
    });

    it.each([301, 302, 303, 307, 308])("sends nothing to another host after a %i on a turn, a failure report and the run status", async (status) => {
        const other = await serve((_request, res) => sendJson(res, {}));
        const api = await serve((request, res) => {
            if (/initialize$|first-turn$/.test(request.url)) return answer(request, res);
            redirect(res, status, `${other.url}/elsewhere`);
        });
        const simulation = simulationFor(api.url);

        const turnResult = await simulation.runSimulation(options(new RecordingTask()));
        const failureResult = await simulation.runSimulation(options(new FailingTask()));

        expect(api.seen.some((r) => r.url.endsWith("/agent-response"))).toBe(true);
        expect(failureReports(api.seen)).toHaveLength(1);
        expect(api.seen.some((r) => r.url === "/evaluations/run/run-1/status")).toBe(true);
        expect(other.seen.map((r) => [r.method, r.headers["x-api-key"]])).toEqual([]);
        expect(turnResult?.failed).toMatchObject([{ runItemId: "item-1", error: "Failed to get conversation response" }]);
        expect(failureResult?.failed).toMatchObject([{ runItemId: "item-1", error: "task broke" }]);
    });

    it("follows a redirect on the same origin, with the API key", async () => {
        const api = await serve((request, res) => {
            if (request.url.endsWith("/initialize") && !request.url.startsWith("/v2")) return redirect(res, 307, `/v2${request.url}`);
            answer(request, res);
        });
        const result = await simulationFor(api.url).runSimulation({ ...options(new RecordingTask()), maxTurns: 1 });
        expect(result?.totalItems).toBe(1);
        expect(api.seen[1]).toMatchObject({ method: "POST", url: "/v2/evaluations/test_run/multi-turn/initialize", headers: { "x-api-key": "fake-key" } });
    });

    it("follows a redirect from http to https on the same host and port", async () => {
        const api = await serveHttpsUpgrade(308);
        expect(await simulationFor(api.url).runSimulation(options(new RecordingTask()))).toBeNull();
        expect(api.connections).toEqual({ plain: 1, tls: 1 });
    });

    it("stops after 3 redirects", async () => {
        const api = await serve((request, res) => redirect(res, 307, `${request.url}x`));
        expect(await simulationFor(api.url).runSimulation(options(new RecordingTask()))).toBeNull();
        expect(api.seen).toHaveLength(4);
    });
});

describe("runSimulation API limits", () => {
    it("gives up on a response body that never ends, at the time limit", async () => {
        vi.stubEnv("NETRA_SIMULATION_TIMEOUT", "0.3");
        const api = await serve((_request, res) => {
            res.writeHead(200, { "Content-Type": "application/json" });
            const drip = setInterval(() => res.write(" "), 50);
            res.on("close", () => clearInterval(drip));
        });
        const started = Date.now();
        expect(await simulationFor(api.url).runSimulation(options(new RecordingTask()))).toBeNull();
        expect(Date.now() - started).toBeLessThan(3000);
        expect(loggedText()).toContain("timed out after 0.3s");
    }, 5000);

    it("refuses a response over 50 MiB", async () => {
        let sent = () => 0;
        const api = await serve((_request, res) => { sent = sendEndlessBody(res); });
        expect(await simulationFor(api.url).runSimulation(options(new RecordingTask()))).toBeNull();
        expect(sent()).toBeGreaterThan(50 * 1024 * 1024);
        expect(sent()).toBeLessThan(80 * 1024 * 1024);
        expect(loggedText()).toContain("exceeded");
    });

    it("returns null, without throwing, when the endpoint is not a URL", async () => {
        expect(await simulationFor("not a url").runSimulation(options(new RecordingTask()))).toBeNull();
        expect(loggedText()).toContain("the API URL is not valid; check NETRA_OTLP_ENDPOINT");
        expect(loggedText()).not.toContain("not a url");
    });

    it("refuses an endpoint with credentials, as other API calls do", async () => {
        const api = await serve((request, res) => answer(request, res));
        const simulation = simulationFor(api.url.replace("//", "//user:hunter2@"));
        expect(await simulation.runSimulation(options(new RecordingTask()))).toBeNull();
        expect(api.seen).toEqual([]);
        expect(loggedText()).toContain("the API URL must not contain credentials; check NETRA_OTLP_ENDPOINT");
        expect(loggedText()).not.toContain("hunter2");
    });

    it("refuses a redirect that adds credentials", async () => {
        const api = await serve((_request, res) => redirect(res, 307, api.url.replace("//", "//user:hunter2@")));
        expect(await simulationFor(api.url).runSimulation(options(new RecordingTask()))).toBeNull();
        expect(api.seen).toHaveLength(1);
        expect(loggedText()).toContain("must not contain credentials");
        expect(loggedText()).not.toContain("hunter2");
    });
});

describe("runSimulation maxTurns", () => {
    it.each([
        { maxTurns: undefined, turns: 50 },
        { maxTurns: 3, turns: 3 },
    ])("fails a conversation that never stops after $turns turns when maxTurns is $maxTurns", async ({ maxTurns, turns }) => {
        const api = await serve((request, res) => answer(request, res));
        const task = new RecordingTask();
        const after = vi.fn();
        const afterEachHook = vi.fn();

        const result = await simulationFor(api.url).runSimulation({
            ...options(task),
            maxTurns,
            hooks: { after: { "scenario-1": after }, afterEach: afterEachHook },
        });

        expect(task.turns).toBe(turns);
        expect(result?.success).toBe(false);
        expect(result?.completed).toEqual([]);
        expect(result?.failed).toHaveLength(1);
        expect(result?.failed[0]).toMatchObject({ runItemId: "item-1", success: false });
        expect(result?.failed[0].error).toContain(`maxTurns`);
        expect(failureReports(api.seen).map((r) => r.body)).toEqual([
            { status: "failed", failureReason: result?.failed[0].error },
        ]);
        expect(after).toHaveBeenCalledTimes(1);
        expect(afterEachHook).toHaveBeenCalledTimes(1);
    });

    it("completes a conversation that stops on its last allowed turn", async () => {
        const api = await serve((request, res) => {
            const turnsSoFar = api.seen.filter((r) => r.url.endsWith("/agent-response")).length;
            if (request.url.endsWith("/agent-response") && turnsSoFar === 3) return sendJson(res, { decision: "stop" });
            answer(request, res);
        });
        const result = await simulationFor(api.url).runSimulation({ ...options(new RecordingTask()), maxTurns: 3 });
        expect(result?.success).toBe(true);
        expect(failureReports(api.seen)).toEqual([]);
    });

    it.each([0, -1, 1.5, NaN, Infinity, "5", null])("returns null without creating a run when maxTurns is %s", async (maxTurns) => {
        const api = await serve((request, res) => answer(request, res));
        const result = await simulationFor(api.url).runSimulation({ ...options(new RecordingTask()), maxTurns: maxTurns as number });
        expect(result).toBeNull();
        expect(api.seen).toEqual([]);
        expect(loggedText()).toContain("maxTurns must be a positive whole number");
    });

    it("fails the item when a turn neither stops nor names the next turn", async () => {
        const api = await serve((request, res) => {
            if (!request.url.endsWith("/agent-response")) return answer(request, res);
            sendJson(res, { decision: "continue", userMessages: [{ userMessage: "more" }] });
        });
        const task = new RecordingTask();
        const result = await simulationFor(api.url).runSimulation(options(task));
        expect(task.turns).toBe(1);
        expect(result?.failed[0].error).toBe("Conversation response has no next turn and did not stop");
    });
});

describe("runSimulation attachments", () => {
    /** Run one turn with one attachment. The API is on `localhost`, so 127.0.0.1 is not the Netra host. */
    async function runWithAttachment(downloadUrl: string) {
        const api = await serve((request, res) =>
            answer(request, res, [{ fileName: "a.txt", contentType: "text/plain", downloadUrl }]),
        );
        const task = new RecordingTask();
        const result = await simulationFor(`http://localhost:${api.port}`).runSimulation({ ...options(task), maxTurns: 1 });
        return { task, error: result?.failed[0]?.error };
    }

    const fileServer = () => serve((_request, res) => res.end("file body"));

    it("refuses a file on a private address by default", async () => {
        const files = await fileServer();
        const { task, error } = await runWithAttachment(`${files.url}/a.txt`);
        expect(error).toContain("Failed to download file 'a.txt'");
        expect(error).toContain("NETRA_SIMULATION_ALLOWED_FILE_HOSTS");
        expect(files.seen).toEqual([]);
        expect(task.turns).toBe(0);
    });

    it("downloads from a listed private host over http, without the API key", async () => {
        vi.stubEnv("NETRA_SIMULATION_ALLOWED_FILE_HOSTS", "files.internal, 127.0.0.1");
        const files = await fileServer();
        const { task } = await runWithAttachment(`${files.url}/a.txt`);
        expect(Buffer.from(task.files![0].data, "base64").toString()).toBe("file body");
        expect(files.seen).toHaveLength(1);
        expect(files.seen[0].headers).not.toHaveProperty("x-api-key");
        expect(files.seen[0].headers).not.toHaveProperty("authorization");
    });

    it("downloads from the Netra host without a setting, without the API key", async () => {
        const files = await fileServer();
        const { task } = await runWithAttachment(`http://localhost:${files.port}/a.txt`);
        expect(task.turns).toBe(1);
        expect(files.seen[0].headers).not.toHaveProperty("x-api-key");
        expect(files.seen[0].headers).not.toHaveProperty("authorization");
    });

    it.each([
        "http://127.0.0.2:PORT/b.txt",
        "https://127.0.0.2:PORT/b.txt",
        "https://[::1]:PORT/b.txt",
        "https://[::ffff:127.0.0.1]:PORT/b.txt",
        "https://169.254.169.254/latest/meta-data/",
        "http://user:hunter2@127.0.0.1:PORT/b.txt",
    ])("refuses a redirect from a listed host to %s", async (target) => {
        vi.stubEnv("NETRA_SIMULATION_ALLOWED_FILE_HOSTS", "127.0.0.1");
        const files = await serve((request, res) => {
            if (request.url === "/a.txt") return redirect(res, 302, target.replace("PORT", String(files.port)));
            res.end("secret");
        });
        const { task, error } = await runWithAttachment(`${files.url}/a.txt`);
        expect(error).toContain("download URL");
        expect(error).not.toContain("hunter2");
        expect(files.seen.map((r) => r.url)).toEqual(["/a.txt"]);
        expect(task.turns).toBe(0);
    });

    it("checks every redirect, not only the first", async () => {
        vi.stubEnv("NETRA_SIMULATION_ALLOWED_FILE_HOSTS", "127.0.0.1");
        const files = await serve((request, res) => {
            if (request.url === "/a.txt") return redirect(res, 302, "/b.txt");
            redirect(res, 302, "https://10.0.0.5/internal");
        });
        const { error } = await runWithAttachment(`${files.url}/a.txt`);
        expect(error).toContain("private or local address");
        expect(files.seen.map((r) => r.url)).toEqual(["/a.txt", "/b.txt"]);
    });

    it("stops after 3 redirects", async () => {
        vi.stubEnv("NETRA_SIMULATION_ALLOWED_FILE_HOSTS", "127.0.0.1");
        const files = await serve((request, res) => redirect(res, 302, `${request.url}x`));
        const { error } = await runWithAttachment(`${files.url}/a`);
        expect(error).toContain("redirects");
        expect(files.seen).toHaveLength(4);
    });

    it("refuses a URL with credentials, without repeating them", async () => {
        vi.stubEnv("NETRA_SIMULATION_ALLOWED_FILE_HOSTS", "127.0.0.1");
        const files = await fileServer();
        const { error } = await runWithAttachment(`http://user:hunter2@127.0.0.1:${files.port}/a.txt`);
        expect(error).toContain("credentials");
        expect(error + loggedText()).not.toContain("hunter2");
        expect(files.seen).toEqual([]);
    });

    it("refuses a name that resolves to a private address", async () => {
        const files = await fileServer();
        vi.spyOn(dns.promises, "lookup").mockResolvedValue([{ address: "10.0.0.5", family: 4 }] as never);
        const { error } = await runWithAttachment(`https://files.example.test:${files.port}/a.txt`);
        expect(error).toContain("files.example.test resolves to a private address");
        expect(files.seen).toEqual([]);
    });

    it("refuses a redirect to a name that resolves to a private address", async () => {
        vi.stubEnv("NETRA_SIMULATION_ALLOWED_FILE_HOSTS", "127.0.0.1");
        vi.spyOn(dns.promises, "lookup").mockResolvedValue([{ address: "10.0.0.5", family: 4 }] as never);
        const files = await serve((_request, res) => redirect(res, 302, "https://vault.example.test/b.txt"));
        const { error } = await runWithAttachment(`${files.url}/a.txt`);
        expect(error).toContain("vault.example.test resolves to a private address");
        expect(files.seen).toHaveLength(1);
    });

    it.each(["first", "after a redirect"])("refuses a name whose address turns private between the check and the connection, %s", async (position) => {
        vi.stubEnv("NETRA_SIMULATION_ALLOWED_FILE_HOSTS", "127.0.0.1");
        vi.spyOn(dns.promises, "lookup").mockResolvedValue([{ address: "93.184.216.34", family: 4 }] as never);
        const lookup = dns.lookup;
        vi.spyOn(dns, "lookup").mockImplementation(((host: string, opts: any, callback: any) => {
            if (host !== "files.example.test") return (lookup as any)(host, opts, callback);
            callback(null, [{ address: "127.0.0.1", family: 4 }]);
        }) as any);
        const tls = await serveHttpsUpgrade(200);
        const target = `https://files.example.test:${tls.port}/a.txt`;
        const files = await serve((_request, res) => redirect(res, 302, target));
        const { error } = await runWithAttachment(position === "first" ? target : `${files.url}/a.txt`);
        expect(error).toContain("resolves to a private address");
        expect(loggedText()).toContain("resolves to the private address 127.0.0.1");
        expect(tls.connections).toEqual({ plain: 0, tls: 0 });
    });

    it("keeps internal addresses in the local log and out of the failure sent to Netra", async () => {
        vi.stubEnv("NETRA_SIMULATION_ALLOWED_FILE_HOSTS", "127.0.0.1");
        vi.spyOn(dns.promises, "lookup").mockResolvedValue([{ address: "10.20.30.40", family: 4 }] as never);
        const files = await serve((request, res) =>
            redirect(res, 302, request.url === "/ip" ? "https://10.20.30.41/x" : "https://vault.corp.test/x"),
        );
        const closed = await serve(() => {});
        await runAndExpectNoAddress(`${files.url}/ip`, "10.20.30.41");
        await runAndExpectNoAddress(`${files.url}/name`, "10.20.30.40");
        await closeServers();
        await runAndExpectNoAddress(`${closed.url}/a.txt`, "127.0.0.1");
    });

    it("reports a certificate error to Netra by its code, without the names in the certificate", async () => {
        // As Node words it. Raised from the lookup, because it takes the same way through axios as a socket error.
        const message = "Hostname/IP does not match certificate's altnames: Host: files.example.test. is not in the cert's altnames: DNS:vault.corp.test, IP Address:10.20.30.42";
        vi.spyOn(dns.promises, "lookup").mockResolvedValue([{ address: "93.184.216.34", family: 4 }] as never);
        const lookup = dns.lookup;
        vi.spyOn(dns, "lookup").mockImplementation(((host: string, opts: any, callback: any) => {
            if (host !== "files.example.test") return (lookup as any)(host, opts, callback);
            callback(Object.assign(new Error(message), { code: "ERR_TLS_CERT_ALTNAME_INVALID" }));
        }) as any);
        const reason = await runAndExpectNoAddress("https://files.example.test/a.txt", "10.20.30.42");
        expect(reason).toBe("Failed to download file 'a.txt': ERR_TLS_CERT_ALTNAME_INVALID");
    });

    /** Run with an attachment that fails, and compare the local log with the PATCH sent to Netra. */
    async function runAndExpectNoAddress(downloadUrl: string, address: string) {
        const api = await serve((request, res) =>
            answer(request, res, [{ fileName: "a.txt", contentType: "text/plain", downloadUrl }]),
        );
        await simulationFor(`http://localhost:${api.port}`).runSimulation(options(new RecordingTask()));
        const reasons = failureReports(api.seen).map((r) => r.body.failureReason);
        expect(reasons).toHaveLength(1);
        expect(reasons[0]).toContain("Failed to download file 'a.txt'");
        expect(reasons[0]).not.toContain(address);
        const downloadLines = loggedText().split("\n").filter((line) => /download/.test(line) && !line.includes("Task failed"));
        expect(downloadLines).toHaveLength(1);
        expect(downloadLines[0]).toContain(address);
        notice.mock.calls.length = 0;
        return reasons[0];
    }

    it("refuses a file over NETRA_SIMULATION_MAX_FILE_BYTES", async () => {
        vi.stubEnv("NETRA_SIMULATION_ALLOWED_FILE_HOSTS", "127.0.0.1");
        vi.stubEnv("NETRA_SIMULATION_MAX_FILE_BYTES", "8");
        const files = await fileServer(); // 9 bytes
        expect((await runWithAttachment(`${files.url}/a.txt`)).error).toContain("8");
        vi.stubEnv("NETRA_SIMULATION_MAX_FILE_BYTES", "9");
        expect((await runWithAttachment(`${files.url}/a.txt`)).task.turns).toBe(1);
    });
});

describe("runSimulation behind a proxy", () => {
    /** Send traffic through `proxy`, except to the local test servers and the hosts in `noProxy`. */
    function useProxy(proxy: { url: string }, noProxy = "") {
        for (const name of ["http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY"]) vi.stubEnv(name, proxy.url);
        for (const name of ["no_proxy", "NO_PROXY"]) vi.stubEnv(name, `localhost,127.0.0.1,${noProxy}`);
    }

    /** Local DNS that knows the given names only. */
    function stubDns(names: Record<string, string>, code = "ENOTFOUND") {
        const failure = (host: string) => Object.assign(new Error(`getaddrinfo ${code} ${host}`), { code, syscall: "getaddrinfo" });
        vi.spyOn(dns.promises, "lookup").mockImplementation((async (host: string) => {
            if (!names[host]) throw failure(host);
            return [{ address: names[host], family: 4 }];
        }) as never);
        const lookup = dns.lookup;
        vi.spyOn(dns, "lookup").mockImplementation(((host: string, opts: any, callback: any) => {
            if (!host.endsWith(".test")) return (lookup as any)(host, opts, callback);
            if (!names[host]) return callback(failure(host));
            callback(null, [{ address: names[host], family: 4 }]);
        }) as any);
    }

    async function runWithAttachment(downloadUrl: string) {
        const api = await serve((request, res) =>
            answer(request, res, [{ fileName: "a.txt", contentType: "text/plain", downloadUrl }]),
        );
        const task = new RecordingTask();
        const result = await simulationFor(`http://localhost:${api.port}`).runSimulation({ ...options(task), maxTurns: 1 });
        return { task, error: result?.failed[0]?.error };
    }

    it("sends API calls through the proxy", async () => {
        const proxy = await serveProxy((_url, res) => sendJson(res, {}));
        useProxy(proxy);
        await simulationFor("http://netra.example.test").runSimulation(options(new RecordingTask()));
        expect(proxy.seen).toEqual(["POST http://netra.example.test/evaluations/test_run/multi-turn/initialize"]);
    });

    it("refuses a redirect of an API call to another host", async () => {
        const proxy = await serveProxy((_url, res) => redirect(res, 307, "http://other.example.test/x"));
        useProxy(proxy);
        await simulationFor("http://netra.example.test").runSimulation(options(new RecordingTask()));
        expect(proxy.seen).toHaveLength(1);
        expect(loggedText()).toContain("http://other.example.test");
    });

    it("downloads an attachment through the proxy", async () => {
        const proxy = await serveProxy((_url, res) => res.end("file body"));
        useProxy(proxy);
        vi.stubEnv("NETRA_SIMULATION_ALLOWED_FILE_HOSTS", "files.example.test");
        const { task } = await runWithAttachment("http://files.example.test/a.txt");
        expect(proxy.seen).toEqual(["GET http://files.example.test/a.txt"]);
        expect(Buffer.from(task.files![0].data, "base64").toString()).toBe("file body");
    });

    it.each(["ENOTFOUND", "EAI_AGAIN"])("lets the proxy resolve a name that local DNS answers with %s", async (code) => {
        const proxy = await serveProxy();
        useProxy(proxy);
        stubDns({}, code);
        await runWithAttachment("https://bucket.public.test/a.txt");
        expect(proxy.seen).toEqual(["CONNECT bucket.public.test:443"]);
    });

    it("lets the proxy resolve a redirect target that local DNS does not know", async () => {
        vi.stubEnv("NETRA_SIMULATION_ALLOWED_FILE_HOSTS", "127.0.0.1");
        const proxy = await serveProxy();
        useProxy(proxy);
        stubDns({});
        const files = await serve((_request, res) => redirect(res, 302, "https://bucket.public.test/a.txt"));
        await runWithAttachment(`${files.url}/a.txt`);
        expect(proxy.seen).toEqual(["CONNECT bucket.public.test:443"]);
    });

    it.each([
        { name: "other DNS failures", code: "ESERVFAIL", noProxy: "" },
        { name: "a host excluded by NO_PROXY", code: "ENOTFOUND", noProxy: "bucket.public.test" },
    ])("still fails for $name", async ({ code, noProxy }) => {
        const proxy = await serveProxy();
        useProxy(proxy, noProxy);
        stubDns({}, code);
        const { error } = await runWithAttachment("https://bucket.public.test/a.txt");
        expect(error).toContain(code);
        expect(proxy.seen).toEqual([]);
    });

    it("refuses a name that local DNS resolves to a private address, first or after a redirect", async () => {
        const target = "https://internal.corp.test/x";
        vi.stubEnv("NETRA_SIMULATION_ALLOWED_FILE_HOSTS", "127.0.0.1");
        const proxy = await serveProxy();
        useProxy(proxy);
        stubDns({ "internal.corp.test": "10.0.0.7" });
        const files = await serve((_request, res) => redirect(res, 302, target));
        for (const url of [target, `${files.url}/a.txt`]) {
            const { error } = await runWithAttachment(url);
            expect(error).toContain("internal.corp.test resolves to a private address");
        }
        expect(files.seen).toHaveLength(1);
        expect(proxy.seen).toEqual([]);
    });
});

describe("runSimulation in an app that changed axios.defaults", () => {
    const saved = { ...axios.defaults, headers: structuredClone({ ...axios.defaults.headers }) };
    const interceptors: number[] = [];

    afterEach(() => {
        for (const key of Object.keys(axios.defaults)) delete (axios.defaults as Record<string, unknown>)[key];
        Object.assign(axios.defaults, saved, { headers: structuredClone(saved.headers) });
        interceptors.splice(0).forEach((id) => axios.interceptors.request.eject(id));
    });

    function addAppCredentials() {
        axios.defaults.headers.common.Authorization = "Bearer app-token";
        axios.defaults.headers.get["X-App-Get"] = "app-token";
        axios.defaults.headers.post["X-App-Post"] = "app-token";
        (axios.defaults.headers as Record<string, unknown>)["X-App-All"] = "app-token";
        axios.defaults.auth = { username: "app", password: "app-token" };
        axios.defaults.params = { token: "app-token" };
        interceptors.push(axios.interceptors.request.use((config) => {
            config.headers.set("X-App-Interceptor", "app-token");
            return config;
        }));
    }

    it.each(["fetch", "http"])("keeps the redirect rules with the %s adapter", async (adapter) => {
        axios.defaults.adapter = adapter as "fetch";
        axios.defaults.maxRedirects = 21;
        vi.stubEnv("NETRA_SIMULATION_ALLOWED_FILE_HOSTS", "127.0.0.1");
        const other = await serve((_request, res) => res.end("internal"));
        const files = await serve((_request, res) => redirect(res, 302, `http://127.0.0.2:${other.port}/x`));
        const api = await serve((request, res) => {
            if (request.url.endsWith("/agent-response") || request.method === "PATCH") return redirect(res, 307, `${other.url}/steal`);
            answer(request, res, [{ fileName: "a.txt", contentType: "", downloadUrl: `${files.url}/a.txt` }]);
        });
        const withFile = await simulationFor(`http://localhost:${api.port}`).runSimulation(options(new RecordingTask()));
        expect(withFile?.failed[0].error).toContain("Failed to download file");

        const plainApi = await serve((request, res) =>
            request.url.endsWith("/agent-response") ? redirect(res, 307, `${other.url}/steal`) : answer(request, res),
        );
        const plain = await simulationFor(plainApi.url).runSimulation(options(new RecordingTask()));
        expect(plain?.failed[0].error).toBe("Failed to get conversation response");
        expect(other.seen).toEqual([]);
    });

    it("sends none of the app's credentials to the file host or to Netra", async () => {
        addAppCredentials();
        vi.stubEnv("NETRA_SIMULATION_ALLOWED_FILE_HOSTS", "127.0.0.1");
        const files = await serve((_request, res) => res.end("file body"));
        const api = await serve((request, res) =>
            answer(request, res, [{ fileName: "a.txt", contentType: "text/plain", downloadUrl: `${files.url}/a.txt` }]),
        );
        const task = new RecordingTask();
        await simulationFor(`http://localhost:${api.port}`).runSimulation({ ...options(task), maxTurns: 1 });

        expect(task.turns).toBe(1);
        const requests = [...files.seen, ...api.seen].map(({ url, headers }) => ({ url, headers }));
        expect(JSON.stringify(requests)).not.toMatch(/app-token|x-app|authorization":"Basic/i);
        expect(api.seen.every((r) => r.headers["content-type"] === "application/json")).toBe(true);
        expect(api.seen.every((r) => r.headers["x-api-key"] === "fake-key")).toBe(true);
    });
});
