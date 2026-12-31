// Loads the CommonJS build and starts it, without an endpoint, so it contacts nobody.
const { Netra } = require("../../dist/index.cjs");

async function main() {
  await Netra.init({ registerShutdownHooks: false });
  await Netra.shutdown();
  console.log(`require("netra-sdk") works on Node ${process.version}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
