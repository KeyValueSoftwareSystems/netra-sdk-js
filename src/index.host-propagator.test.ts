/**
 * An app that registered its own propagator before Netra.init() keeps its
 * header format, and Netra's baggage rules still apply (JS-SEC-001, JS-SEC-002).
 */
import {
  defaultTextMapGetter,
  defaultTextMapSetter,
  propagation,
  ROOT_CONTEXT,
  TextMapPropagator,
  trace,
} from "@opentelemetry/api";
import { CompositePropagator, W3CBaggagePropagator } from "@opentelemetry/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { Netra } from "./index";
import { NetraLogger } from "./netraLogger";

const appFormat: TextMapPropagator = {
  inject: (_ctx, carrier, setter) => setter.set(carrier, "x-app-trace", "1"),
  extract: (ctx) => ctx,
  fields: () => ["x-app-trace"],
};

describe("an app-owned propagator", () => {
  beforeAll(async () => {
    vi.spyOn(NetraLogger, "notice").mockImplementation(() => {});
    propagation.setGlobalPropagator(
      new CompositePropagator({ propagators: [appFormat, new W3CBaggagePropagator()] }),
    );
    await Netra.init({ appName: "host-propagator", disableBatch: true, registerShutdownHooks: false });
  }, 60_000);

  afterAll(async () => {
    await Netra.shutdown();
    trace.disable();
    propagation.disable();
    vi.restoreAllMocks();
  }, 30_000);

  it("does not let a caller set identity, custom attributes or blocked spans", () => {
    const ctx = propagation.extract(
      ROOT_CONTEXT,
      { baggage: "custom_keys=plan,custom.plan=x,session_id=s,netra.local_blocked_spans=*,region=eu" },
      defaultTextMapGetter,
    );
    expect(propagation.getBaggage(ctx)?.getAllEntries().map(([key]) => key)).toEqual(["region"]);
  });

  it("keeps the app's headers and sends custom attributes to no host by default", () => {
    const baggage = propagation.createBaggage({
      custom_keys: { value: "plan" },
      "custom.plan": { value: "x" },
      region: { value: "eu" },
    });
    const carrier: Record<string, string> = {};
    propagation.inject(propagation.setBaggage(ROOT_CONTEXT, baggage), carrier, defaultTextMapSetter);
    expect(carrier).toEqual({ "x-app-trace": "1", baggage: "region=eu" });
  });
});
