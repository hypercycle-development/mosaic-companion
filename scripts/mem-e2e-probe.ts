import fs from "fs";
import os from "os";
import path from "path";
import { SqliteMemoryManager } from "../electron/integrations/mosaicbot/src/main/memory/sqlite-backend.js";

// Note: this path is macOS-specific (Application Support). The probe is a
// developer tool for this platform; running it on Linux/Windows would need a
// different location for the live memory database.
const LIVE = path.join(os.homedir(), "Library/Application Support/mosaic-companion/mosaicbot/memory/main.sqlite");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mem-probe-"));
const dbPath = path.join(scratch, "main.sqlite");
const memoryDir = path.join(scratch, "memory");
fs.mkdirSync(memoryDir, { recursive: true });
fs.copyFileSync(LIVE, dbPath);
for (const s of ["-wal", "-shm"]) { const p = LIVE + s; if (fs.existsSync(p)) fs.copyFileSync(p, dbPath + s); }
const mdText = fs.readFileSync(path.join(os.homedir(), "Desktop/mosaicbot-memory/MEMORY.md"), "utf8");
fs.writeFileSync(path.join(memoryDir, "MEMORY.md"), mdText);

async function main() {
  const mgr = await SqliteMemoryManager.create({
    dbPath,
    workspaceDir: scratch,
    extraPaths: [memoryDir],
    embedding: { provider: "none" },
    search: { maxResults: 5, minScore: 0.01, vectorWeight: 0.7, textWeight: 0.3,
      temporalDecay: { enabled: false, halfLifeDays: 30 },
      mmr: { enabled: false, lambda: 0.7 } },
  });
  const status = await mgr.status();
  console.log("STATUS", JSON.stringify(status));
  for (const q of ["pending", "memory test", "MOSAIC_MEMORY_TEST_20261113"]) {
    const hits = await mgr.search(q, { maxResults: 5, minScore: 0 });
    console.log("");
    console.log("QUERY " + JSON.stringify(q) + " -> " + hits.length + " hit(s)");
    for (const h of hits) console.log("  score=" + h.score.toFixed(4) + " src=" + h.source + " path=" + h.path + " lines=" + h.startLine + "-" + h.endLine + " snippet=" + JSON.stringify(h.snippet.slice(0,80)));
  }
  await mgr.close();
}
main().catch(e => { console.error("FAILED", e); process.exit(1); });
