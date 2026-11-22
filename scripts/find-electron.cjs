const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const ISO = path.join(path.dirname(ROOT), "mosaic-build-isolated");

const candidates = [
  path.join(ROOT, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
  path.join(ISO, "out/mosaic-companion-darwin-x64/mosaic-companion.app/Contents/MacOS/mosaic-companion"),
];
for (const c of candidates) {
  let ok = false, size = 0;
  try { const st = fs.statSync(c); ok = st.isFile(); size = st.size; } catch {}
  console.log(`${ok ? "OK  " : "MISS"} ${c}  ${size}B`);
}

// electron version + abi hints
try {
  console.log("electron pkg version:", require(path.join(ROOT, "node_modules/electron/package.json")).version);
} catch (e) { console.log("electron pkg:", e.message); }
try {
  console.log("path.txt:", fs.readFileSync(path.join(ROOT, "node_modules/electron/path.txt"), "utf-8").trim());
} catch (e) { console.log("path.txt:", e.message); }
console.log("node in PATH is:", process.version, "modules", process.versions.modules);
