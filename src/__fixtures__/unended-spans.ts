/// <reference lib="es2021.weakref" />
/** Fixture, run with `--expose-gc`: how many spans that never end stay in memory after the app dropped them. */
import { workflow } from "../decorators";
import { Netra } from "../index";
import { startCollector } from "./collector";

const collector = await startCollector();
process.env.NETRA_OTLP_ENDPOINT = collector.url;
await Netra.init({ registerShutdownHooks: false, disableBatch: true });

const COUNT = 2_000;
const turn = () => new Promise((resolve) => setTimeout(resolve, 10));
async function collect(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    (globalThis as { gc?: () => void }).gc!();
    await turn();
  }
}
/** In its own function, so that nothing here keeps the spans. */
function dropSpans(): WeakRef<object>[] {
  return Array.from({ length: COUNT }, () => new WeakRef(Netra.startSpan("dropped").getCurrentSpan()!));
}
async function stillHeld(): Promise<number> {
  const spans = dropSpans();
  await collect();
  return spans.filter((span) => span.deref()).length;
}

const outside = await stillHeld();
const inside = await workflow(async function running() {
  return stillHeld();
})();

// The app keeps nothing but the running child, whose root is still needed.
const child = await (async () => Netra.startSpan("root-in-use").withActive(async () => Netra.startSpan("child")))();
await stillHeld();
child.withActive(() => {
  Netra.setRootInput("kept-root-input");
  Netra.setRootOutput("kept-root-output");
});
const { RootSpanProcessor } = await import("../processors");
const root = RootSpanProcessor.getRootSpan(child.getCurrentSpan()!)!;
root.end();
child.end();
await Netra.shutdown();
console.log(
  `RESULT ${JSON.stringify({ outside, inside, root: [collector.spans("root-in-use"), collector.count("kept-root-input"), collector.count("kept-root-output")] })}`,
);
process.exit(0);
