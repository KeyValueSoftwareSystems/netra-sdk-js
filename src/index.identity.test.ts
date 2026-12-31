/**
 * Identity and propagation through the whole SDK, with HTTP tracing on
 * (JS-SEC-001, JS-SEC-002, JS-SEC-003; spec sections 4 and 5).
 */
import http from "node:http";
import https from "node:https";
import { context, propagation, ROOT_CONTEXT, trace } from "@opentelemetry/api";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./exporters/trialAwareOtlpExporter", async () =>
  (await import("./__fixtures__/netra-app")).memoryOtlpExporter(),
);

import { delay, exported, get, listen, loadPatchedHttp, startApp, startReceiver, warmUpExport, type App } from "./__fixtures__/netra-app";
import { workflow } from "./decorators";
import { BaseTask, Netra, NetraInstruments, netraExpressMiddleware, runWithExtractedContext } from "./index";
import { configureBaggagePolicy } from "./utils/netra-baggage-propagator";

const mark = (name: string) => Netra.startSpan(name).end();
const CALLER_BAGGAGE = "user_id=caller,tenant_id=caller-corp,session_id=caller-session";

const apps: App[] = [];
async function serve(handler: Parameters<typeof startApp>[0]): Promise<App> {
  const app = await startApp(handler);
  apps.push(app);
  return app;
}

beforeAll(async () => {
  vi.stubEnv("NETRA_OTLP_ENDPOINT", "http://netra.invalid/telemetry");
  await Netra.init({
    appName: "identity-test",
    disableBatch: true,
    traceContent: true,
    registerShutdownHooks: false,
    instruments: new Set([NetraInstruments.HTTP]),
  });
  loadPatchedHttp();
  await warmUpExport();
}, 60_000);

beforeEach(() => exported.reset());

afterEach(async () => {
  configureBaggagePolicy({});
  vi.restoreAllMocks();
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

afterAll(async () => {
  await Netra.shutdown();
  vi.unstubAllEnvs();
}, 30_000);

describe("identity set in a request", () => {
  // AC-1
  it("applies to the rest of the request when set in an awaited helper", async () => {
    const authenticate = async () => {
      await delay(2);
      Netra.setUserId("alice");
    };
    const app = await serve(async () => {
      await authenticate();
      mark("after-helper");
      await delay(1);
      mark("later");
    });
    await get(app.url);
    expect(exported.user("after-helper")).toBe("alice");
    expect(exported.user("later")).toBe("alice");
  });

  // AC-1
  it("applies to the rest of the request when set in a decorated function", async () => {
    const login = workflow(async function login() {
      await delay(1);
      Netra.setUserId("alice");
    });
    const app = await serve(async () => {
      await login();
      mark("after-decorated");
    });
    await get(app.url);
    expect(exported.user("after-decorated")).toBe("alice");
  });

  // AC-1
  it("applies to the rest of the request when set in a startActiveSpan callback, and to that span", async () => {
    const app = await serve(async () => {
      await Netra.startActiveSpan("login", async () => {
        await delay(1);
        Netra.setUserId("alice");
      });
      mark("after-active-span");
    });
    await get(app.url);
    expect(exported.user("login")).toBe("alice");
    expect(exported.user("after-active-span")).toBe("alice");
  });

  // AC-2
  it("stays with its own request under 50 concurrent requests", async () => {
    const app = await serve(async (req) => {
      const id = Number(new URL(req.url!, "http://x").searchParams.get("id"));
      await delay(id % 7);
      if (id % 2 === 0) await (async () => { await delay(id % 5); Netra.setUserId(`user-${id}`); })();
      await delay((50 - id) % 7);
      mark(`work-${id}`);
    });
    await Promise.all(Array.from({ length: 50 }, (_, id) => get(`${app.url}/?id=${id}`)));
    for (let id = 0; id < 50; id++) {
      expect(exported.user(`work-${id}`)).toBe(id % 2 === 0 ? `user-${id}` : undefined);
    }
  });

  // AC-3
  it("is shared by parallel branches: the last value set wins", async () => {
    const app = await serve(async () => {
      const branch = async (user: string, setAfter: number) => {
        await delay(setAfter);
        Netra.setUserId(user);
        await delay(40 - setAfter);
        mark(`branch-${user}`);
      };
      await Promise.all([branch("a", 1), branch("b", 20)]);
      mark("joined");
    });
    await get(app.url);
    expect(exported.user("branch-a")).toBe("b");
    expect(exported.user("branch-b")).toBe("b");
    expect(exported.user("joined")).toBe("b");
  });

  // AC-3
  it("is kept apart by withSession in each branch, and the request keeps its own", async () => {
    const app = await serve(async () => {
      Netra.setUserId("request");
      const branch = (user: string) =>
        Netra.withSession({}, async () => {
          Netra.setUserId(user);
          await delay(5);
          mark(`own-${user}`);
        });
      await Promise.all([branch("a"), branch("b")]);
      mark("request-after");
    });
    await get(app.url);
    expect(exported.user("own-a")).toBe("a");
    expect(exported.user("own-b")).toBe("b");
    expect(exported.user("request-after")).toBe("request");
  });

  // AC-5
  it("is removed for new spans by clearSession, also when called in a helper", async () => {
    const app = await serve(async () => {
      Netra.setUserId("alice");
      Netra.setSessionId("s-1");
      const logout = async () => {
        await delay(1);
        Netra.clearSession();
      };
      await logout();
      mark("cleared");
    });
    await get(app.url);
    expect(exported.user("cleared")).toBeUndefined();
    expect(exported.session("cleared")).toBeUndefined();
  });

  // AC-6
  it("does not come from startup code or from an earlier request", async () => {
    await context.with(ROOT_CONTEXT, async () => {
      Netra.setTenantId("startup-tenant");
      mark("startup");
      const app = await serve(async (req) => {
        if (req.url === "/first") Netra.setUserId("alice");
        mark(`request${req.url}`);
      });
      await get(`${app.url}/first`);
      await get(`${app.url}/second`);
      await Netra.withSession({}, async () => mark("job"));

      expect(exported.tenant("startup")).toBe("startup-tenant");
      expect(exported.tenant("request/first")).toBeUndefined();
      expect(exported.tenant("request/second")).toBeUndefined();
      expect(exported.user("request/first")).toBe("alice");
      expect(exported.user("request/second")).toBeUndefined();
      expect(exported.user("job")).toBeUndefined();
    });
  });
});

describe("Netra.withSession", () => {
  const outer = { sessionId: "s-out", userId: "u-out", tenantId: "t-out" };
  const identity = (name: string) => [exported.session(name), exported.user(name), exported.tenant(name)];

  // AC-4
  it.each([
    ["undefined keeps the outer value", undefined, "u-out"],
    ["a string replaces it", "u-in", "u-in"],
    ["an empty string removes it", "", undefined],
  ])("%s", (_label, userId, expected) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    Netra.withSession(outer, () => {
      Netra.withSession({ userId }, () => mark("inner"));
      mark("outer-after");
    });
    expect(identity("inner")).toEqual(["s-out", expected, "t-out"]);
    expect(identity("outer-after")).toEqual(["s-out", "u-out", "t-out"]);
    expect(error).not.toHaveBeenCalled();
  });

  // AC-4
  it.each([
    [123, "number"],
    [null, "null"],
  ])("removes the value and logs one error for %s", (userId, type) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    Netra.withSession(outer, () => {
      Netra.withSession({ userId: userId as unknown as string }, () => mark("inner"));
      mark("outer-after");
    });
    expect(identity("inner")).toEqual(["s-out", undefined, "t-out"]);
    expect(identity("outer-after")).toEqual(["s-out", "u-out", "t-out"]);
    expect(error).toHaveBeenCalledTimes(1);
    const message = error.mock.calls[0].join(" ");
    expect(message).toContain("userId");
    expect(message).toContain(type);
    expect(message).not.toContain("123");
  });

  // AC-4
  it("gives the outer values back after fn returns, throws or rejects", async () => {
    await Netra.withSession(outer, async () => {
      expect(Netra.withSession({ userId: "in" }, () => 7)).toBe(7);
      mark("after-return");
      expect(() => Netra.withSession({ userId: "in" }, () => { throw new Error("boom"); })).toThrow("boom");
      mark("after-throw");
      await expect(
        Netra.withSession({ userId: "in" }, async () => {
          await delay(1);
          throw new Error("late");
        }),
      ).rejects.toThrow("late");
      mark("after-reject");
    });
    for (const name of ["after-return", "after-throw", "after-reject"]) expect(exported.user(name)).toBe("u-out");
  });

  // AC-5
  it("keeps setters and clearSession in fn from changing the code outside", async () => {
    await Netra.withSession(outer, async () => {
      await Netra.withSession({}, async () => {
        Netra.setUserId("changed");
        await delay(1);
        mark("changed");
      });
      mark("after-setter");
      await Netra.withSession({}, async () => {
        Netra.clearSession();
        mark("cleared");
      });
      mark("after-clear");
    });
    expect(identity("changed")).toEqual(["s-out", "changed", "t-out"]);
    expect(identity("after-setter")).toEqual(["s-out", "u-out", "t-out"]);
    expect(identity("cleared")).toEqual([undefined, undefined, undefined]);
    expect(identity("after-clear")).toEqual(["s-out", "u-out", "t-out"]);
  });

  // ID-4
  it("does not let a later change outside reach fn", async () => {
    await Netra.withSession(outer, async () => {
      const inner = Netra.withSession({}, async () => {
        await delay(10);
        mark("inner-late");
      });
      Netra.setUserId("outer-changed");
      await inner;
      mark("outer-late");
    });
    expect(exported.user("inner-late")).toBe("u-out");
    expect(exported.user("outer-late")).toBe("outer-changed");
  });
});

describe("test runs and simulations", () => {
  const swapClient = (target: object, field: string, client: object) => {
    (target as Record<string, unknown>)[field] = client;
  };

  // AC-9
  it("keeps the user of parallel test items apart and links them to the outer session", async () => {
    const posted: Array<Record<string, unknown>> = [];
    swapClient(Netra.evaluation, "client", {
      createRun: async () => ({ id: "run-1" }),
      postRunItem: async (_run: string, payload: Record<string, unknown>) => {
        posted.push(payload);
        return "item";
      },
      postRunStatus: async () => {},
    });
    await Netra.withSession({ sessionId: "outer-session", userId: "runner" }, async () => {
      await Netra.evaluation.runTestSuite(
        "suite",
        { items: ["a", "b", "c"].map((input) => ({ input })) },
        async (input: string) => {
          Netra.setUserId(`user-${input}`);
          await delay(input === "a" ? 15 : 3);
          mark(`item-${input}`);
          return input;
        },
      );
      mark("after-suite");
    });
    for (const input of ["a", "b", "c"]) {
      expect(exported.user(`item-${input}`)).toBe(`user-${input}`);
      expect(exported.session(`item-${input}`)).toBe("outer-session");
    }
    expect(posted.map((p) => p.sessionId)).toEqual(["outer-session", "outer-session", "outer-session"]);
    expect(exported.user("after-suite")).toBe("runner");
  });

  // AC-9
  it("keeps the user of parallel simulated conversations apart, also when a before hook sets it", async () => {
    swapClient(Netra.simulation, "_client", {
      initializeRun: async () => ({
        runId: "run-1",
        items: ["a", "b"].map((id) => ({ runItemId: `run-${id}`, datasetItemId: id })),
      }),
      generateFirstTurn: async (_run: string, runItemId: string) => ({
        runItemId,
        datasetItemId: runItemId.slice(4),
        message: runItemId.slice(4),
        turnId: "t1",
        files: [],
      }),
      triggerConversation: async () => ({ decision: "stop", reason: "done" }),
      reportFailure: async () => {},
      postRunStatus: async () => {},
    });
    class Conversation extends BaseTask {
      async run(message: string) {
        mark(`hook-user-${message}`);
        Netra.setUserId(`user-${message}`);
        await delay(message === "a" ? 15 : 3);
        mark(`turn-${message}`);
        return { message: "reply", sessionId: "s" };
      }
    }
    await Netra.withSession({ sessionId: "outer-session", userId: "runner" }, async () => {
      const result = await Netra.simulation.runSimulation({
        name: "sim",
        datasetId: "d-1",
        task: new Conversation(),
        hooks: { before: { a: async () => { await delay(1); Netra.setUserId("hook-a"); } } },
      });
      expect(result?.success).toBe(true);
      mark("after-simulation");
    });
    expect(exported.user("hook-user-a")).toBe("hook-a");
    expect(exported.user("hook-user-b")).toBe("runner");
    for (const id of ["a", "b"]) {
      expect(exported.user(`turn-${id}`)).toBe(`user-${id}`);
      expect(exported.session(`turn-${id}`)).toBe("outer-session");
    }
    expect(exported.user("after-simulation")).toBe("runner");
  });
});

describe("identity sent by a caller", () => {
  const forged =
    `${CALLER_BAGGAGE},custom_keys=plan,custom.plan=caller-plan,` +
    `netra.local_blocked_spans=${encodeURIComponent('["*"]')}`;
  const appCustom = (fn: () => unknown) =>
    context.with(
      propagation.setBaggage(
        context.active(),
        propagation.createBaggage({ custom_keys: { value: "plan" }, "custom.plan": { value: "app-plan" } }),
      ),
      fn,
    );
  const identityOf = (name: string) => {
    const { attributes } = exported.one(name);
    return Object.fromEntries(
      Object.entries(attributes).filter(([k]) => /^netra\.(user_id|tenant_id|session_id|custom\.|local_blocked)/.test(k)),
    );
  };

  // AC-10
  it("changes nothing on recorded spans, and none is blocked", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const app = await serve(() => mark("handler"));
    await get(app.url, { baggage: forged });
    expect(identityOf("handler")).toEqual({});
    const server = exported.all().filter((s) => s.attributes["http.target"] === "/");
    expect(server.length).toBeGreaterThan(0);
    for (const span of server) expect(span.attributes["netra.user_id"]).toBeUndefined();
  });

  // AC-10, PR-2
  it("does not remove the custom attributes and user the app already set", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    Netra.withSession({ userId: "app-user" }, () =>
      appCustom(() => runWithExtractedContext({ baggage: forged }, () => mark("extracted"))),
    );
    expect(identityOf("extracted")).toEqual({ "netra.user_id": "app-user", "netra.custom.plan": "app-plan" });
  });

  describe("with NETRA_TRUST_INBOUND_BAGGAGE=true", () => {
    beforeEach(() => configureBaggagePolicy({ trustInbound: true }));
    const viaMiddleware = (req: http.IncomingMessage, fn: () => Promise<void>) =>
      new Promise<void>((resolve, reject) =>
        netraExpressMiddleware()(req, undefined, () => fn().then(resolve, reject)),
      );

    // AC-11
    it("fills only the fields the app did not set", async () => {
      const app = await serve(async (req) => {
        await viaMiddleware(req, async () => void mark("caller-only"));
        Netra.setUserId("app-before");
        await viaMiddleware(req, async () => void mark("set-before"));
        await viaMiddleware(req, async () => {
          Netra.setUserId("app-after");
          mark("set-after");
        });
      });
      await get(app.url, { baggage: CALLER_BAGGAGE });
      const caller = { "netra.tenant_id": "caller-corp", "netra.session_id": "caller-session" };
      expect(identityOf("caller-only")).toEqual({ ...caller, "netra.user_id": "caller" });
      expect(identityOf("set-before")).toEqual({ ...caller, "netra.user_id": "app-before" });
      expect(identityOf("set-after")).toEqual({ ...caller, "netra.user_id": "app-after" });
    });

    // PR-3
    it("records the app's custom attributes and not the caller's when the app has a set", () => {
      const baggage = "custom_keys=plan%2Cregion,custom.plan=caller-plan,custom.region=eu";
      runWithExtractedContext({ baggage }, () => mark("caller-custom"));
      appCustom(() => runWithExtractedContext({ baggage }, () => mark("app-custom")));
      expect(identityOf("caller-custom")).toEqual({ "netra.custom.plan": "caller-plan", "netra.custom.region": "eu" });
      expect(identityOf("app-custom")).toEqual({ "netra.custom.plan": "app-plan" });
    });
  });

  // AC-13
  it("is reported once, without the text the caller chose", () => {
    configureBaggagePolicy({});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let i = 0; i < 3; i++) {
      runWithExtractedContext({ baggage: "custom.a%0AFAKE=1,user_id=u" }, () => {});
    }
    expect(warn).toHaveBeenCalledTimes(1);
    const message = warn.mock.calls[0].join(" ");
    expect(message).toContain("custom.*");
    expect(message).toContain("user_id");
    expect(message).not.toContain("FAKE");
  });
});

// AC-12
describe("identity sent to other services", () => {
  const toLoopback: http.RequestOptions["lookup"] = (_host, options, callback) =>
    (options as { all?: boolean }).all
      ? (callback as unknown as (e: null, a: object[]) => void)(null, [{ address: "127.0.0.1", family: 4 }])
      : callback(null, "127.0.0.1", 4);

  function send(module: typeof http | typeof https, options: https.RequestOptions): Promise<void> {
    return new Promise((resolve, reject) => {
      const request = module.request({ lookup: toLoopback, ...options }, (res) => {
        res.resume();
        res.on("end", () => resolve());
      });
      request.on("error", reject).end();
    });
  }

  const asAlice = (fn: () => Promise<void>) =>
    Netra.withSession({ userId: "alice", sessionId: "s-1", tenantId: "acme" }, () =>
      context.with(
        propagation.setBaggage(context.active(), propagation.createBaggage({ region: { value: "eu" } })),
        fn,
      ),
    );
  const FULL = ["region=eu", "session_id=s-1", "tenant_id=acme", "user_id=alice"];
  const entries = (headers: http.IncomingHttpHeaders) => String(headers.baggage).split(",").sort();

  it("is off by default; the app's other baggage still arrives", async () => {
    const receiver = await startReceiver();
    apps.push(receiver);
    await asAlice(async () => {
      await send(http, { host: "orders.corp.net", port: receiver.port });
      await fetch(receiver.url);
    });
    expect(receiver.headers.map(entries)).toEqual([["region=eu"], ["region=eu"]]);
  });

  it("reaches only listed hosts, over http and fetch", async () => {
    configureBaggagePolicy({ propagateHosts: ["corp.net", "localhost"] });
    const receiver = await startReceiver();
    apps.push(receiver);
    await asAlice(async () => {
      await send(http, { host: "orders.corp.net", port: receiver.port });
      await send(http, { host: "notcorp.net", port: receiver.port });
      await fetch(`http://localhost:${receiver.port}`);
      await fetch(receiver.url);
    });
    expect(receiver.headers.map(entries)).toEqual([FULL, ["region=eu"], FULL, ["region=eu"]]);
  });

  // The span's URL can name another host than the one the socket connects to.
  it("goes by the host it connects to, not the one in the recorded URL", async () => {
    configureBaggagePolicy({ propagateHosts: ["corp.net", "localhost"] });
    const receiver = await startReceiver();
    apps.push(receiver);
    const { port } = receiver;
    await asAlice(async () => {
      await fetch(`http://127.0.0.1:${port}//corp.net/x`);
      await fetch(`http://127.0.0.1:${port}/\\corp.net/x`);
      await send(http, { hostname: "other.test", host: "corp.net", port });
      // Node takes an IPv6 address in `host`; the instrumentation reads this one as "localhost".
      await send(http, { host: "::ffff:127.0.0.1", port, lookup: undefined });
      await fetch(`http://localhost:${port}//other.test/x`);
      await send(http, { hostname: "corp.net", host: "other.test", port });
    });
    const none = ["region=eu"];
    expect(receiver.headers.map(entries)).toEqual([none, none, none, none, FULL, FULL]);
  });

  it("reaches only listed hosts, over https", async () => {
    configureBaggagePolicy({ propagateHosts: ["corp.net"] });
    const headers: http.IncomingHttpHeaders[] = [];
    // A pre-shared key gives a TLS connection without a certificate in the repo.
    const psk = Buffer.from("test-only");
    const tls = { ciphers: "PSK+AES128", maxVersion: "TLSv1.2" as const };
    const app = await listen(
      https.createServer({ ...tls, pskCallback: () => psk }, (req, res) => {
        headers.push(req.headers);
        res.end();
      }) as unknown as http.Server,
      "https",
    );
    apps.push(app);
    const client = {
      ...tls,
      port: app.port,
      agent: false as const,
      pskCallback: () => ({ psk, identity: "test" }),
      checkServerIdentity: () => undefined,
    };
    await asAlice(async () => {
      await send(https, { ...client, host: "orders.corp.net" });
      await send(https, { ...client, host: "notcorp.net" });
    });
    expect(headers.map(entries)).toEqual([FULL, ["region=eu"]]);
  });
});

it("keeps the trace of a caller", async () => {
  const app = await serve(() => mark("traced"));
  const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
  await runWithExtractedContext({ traceparent: `00-${traceId}-00f067aa0ba902b7-01` }, async () => {
    expect(trace.getSpanContext(context.active())?.traceId).toBe(traceId);
    await get(app.url);
  });
  expect(exported.one("traced").spanContext().traceId).toBe(traceId);
});
