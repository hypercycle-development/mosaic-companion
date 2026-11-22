// Runs a script with Electron's Node runtime (ELECTRON_RUN_AS_NODE=1) so that
// native modules compiled for Electron's ABI (better-sqlite3, MODULE_VERSION 140)
// load correctly. Usage: node scripts/run-in-electron-node.cjs <script> [args...]
const { spawn } = require("child_process");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const ELECTRON = path.join(
  ROOT,
  "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
);

const [script, ...rest] = process.argv.slice(2);
if (!script) {
  console.error("usage: node scripts/run-in-electron-node.cjs <script> [args...]");
  process.exit(2);
}

const child = spawn(ELECTRON, [path.resolve(ROOT, script), ...rest], {
  cwd: ROOT,
  env: {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    // keep probe runs from touching a real user profile
    MOSAIC_PROBE: "1",
  },
  stdio: ["ignore", "pipe", "pipe"],
});

const out = [];
const err = [];
child.stdout.on("data", (d) => out.push(d));
child.stderr.on("data", (d) => err.push(d));

const timer = setTimeout(() => {
  child.kill("SIGKILL");
  console.error("TIMEOUT after 240s");
}, 240000);

child.on("close", (code, signal) => {
  clearTimeout(timer);
  process.stdout.write(Buffer.concat(out).toString("utf8"));
  const e = Buffer.concat(err).toString("utf8");
  if (e.trim()) {
    process.stdout.write("\n--- stderr ---\n");
    process.stdout.write(e);
  }
  console.log(`\n[exit] code=${code} signal=${signal || "none"}`);
  process.exit(code === 0 ? 0 : 1);
});
