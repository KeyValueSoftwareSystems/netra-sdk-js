/**
 * Identity where Netra sees no request: jobs and scripts, and apps with HTTP
 * tracing off (spec rules ID-5, ID-6 and ID-9).
 */
import { context, ROOT_CONTEXT } from "@opentelemetry/api";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

vi.mock("./exporters/trialAwareOtlpExporter", async () =>
  (await import("./__fixtures__/netra-app")).memoryOtlpExporter(),
);

import { delay, exported, get, startApp, warmUpExport } from "./__fixtures__/netra-app";
import { Netra, NetraInstruments, netraExpressMiddleware } from "./index";

const mark = (name: string) => Netra.startSpan(name).end();

beforeAll(async () => {
  vi.stubEnv("NETRA_OTLP_ENDPOINT", "http://netra.invalid/telemetry");
  await Netra.init({
    appName: "identity-without-http-test",
    disableBatch: true,
    registerShutdownHooks: false,
    instruments: new Set([NetraInstruments.LANGGRAPH]),
    blockInstruments: new Set([NetraInstruments.HTTP]),
  });
  await warmUpExport();
}, 60_000);

beforeEach(() => exported.reset());

afterAll(async () => {
  await Netra.shutdown();
  vi.unstubAllEnvs();
}, 30_000);

// AC-7
it("a setter applies to later spans of the same flow", async () => {
  await context.with(ROOT_CONTEXT, async () => {
    Netra.setUserId("script-user");
    mark("now");
    await delay(1);
    mark("later");
  });
  expect(exported.user("now")).toBe("script-user");
  expect(exported.user("later")).toBe("script-user");
});

// AC-7
it("parallel jobs in withSession keep their own identity", async () => {
  await Promise.all(
    ["a", "b", "c", "d"].map((id, i) =>
      Netra.withSession({ userId: id === "d" ? undefined : `user-${id}` }, async () => {
        await delay(8 - 2 * i);
        const helper = async () => {
          await delay(1);
          Netra.setSessionId(`session-${id}`);
        };
        await helper();
        mark(`job-${id}`);
      }),
    ),
  );
  for (const id of ["a", "b", "c"]) expect(exported.user(`job-${id}`)).toBe(`user-${id}`);
  expect(exported.user("job-d")).toBeUndefined();
  for (const id of ["a", "b", "c", "d"]) expect(exported.session(`job-${id}`)).toBe(`session-${id}`);
});

// AC-8
it("netraExpressMiddleware keeps a user set in an awaited helper, and the next request starts clean", async () => {
  const app = await startApp(
    (req) =>
      new Promise<void>((resolve, reject) => {
        netraExpressMiddleware()(req, undefined, () => {
          (async () => {
            const authenticate = async () => {
              await delay(1);
              Netra.setUserId("alice");
            };
            if (req.url === "/first") await authenticate();
            mark(`handler${req.url}`);
          })().then(resolve, reject);
        });
      }),
  );
  try {
    await get(`${app.url}/first`);
    await get(`${app.url}/second`);
  } finally {
    await app.close();
  }
  expect(exported.user("handler/first")).toBe("alice");
  expect(exported.user("handler/second")).toBeUndefined();
});
