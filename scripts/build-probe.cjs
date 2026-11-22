// Bundles a TS probe to CJS with the esbuild JS API (the CLI shim is a native
// binary here, so we call the API directly). Native modules stay external.
const esbuild = require("esbuild");
const path = require("path");

const entry = process.argv[2];
const outfile = process.argv[3] || entry.replace(/\.ts$/, ".cjs");

esbuild
  .build({
    entryPoints: [path.resolve(__dirname, "..", entry)],
    outfile: path.resolve(__dirname, "..", outfile),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    external: ["better-sqlite3", "chokidar", "fsevents", "electron"],
    logLevel: "warning",
  })
  .then(() => console.log("bundled ->", outfile))
  .catch((e) => {
    console.error("BUILD FAILED", e.message);
    process.exit(1);
  });
