// Build runner for the WP2 live pipeline test (esbuild JS API).
const esbuild = require("esbuild");

esbuild
  .build({
    entryPoints: ["tests/services/wp2-live-pipeline.test.ts"],
    bundle: true,
    platform: "node",
    outfile: "dist/wp2-live-pipeline.test.cjs",
    logLevel: "error",
  })
  .then(() => {
    console.log("BUILD OK");
    process.exit(0);
  })
  .catch((e) => {
    console.error("BUILD FAILED:", e.message || e);
    process.exit(1);
  });
