// Diagnostic probe: prove (or disprove) the JS-cosine vector path end-to-end
// against the real SqliteMemoryManager, with real Ollama embeddings.
import fs from "fs";
import os from "os";
import path from "path";
import { SqliteMemoryManager } from "../electron/integrations/mosaicbot/src/main/memory/sqlite-backend.js";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "diag-mem-"));
const memDir = path.join(scratch, "memory");
fs.mkdirSync(memDir, { recursive: true });

// One fact per file so each fact is its own chunk.
fs.writeFileSync(path.join(memDir, "02-pet.md"), "# Kjæledyr\nJeg har en hund som heter Buster.\n");
fs.writeFileSync(path.join(memDir, "03-invoice.md"), "# Faktura\nFakturaen forfaller 14. mars 2026.\n");
fs.writeFileSync(path.join(memDir, "04-arch.md"), "# Arkitektur\nMosAIC bruker SQLite med FTS5 for nøkkelord.\n");

const cfg = {
  dbPath: path.join(scratch, "main.sqlite"),
  workspaceDir: memDir,
  extraPaths: [memDir],
  search: { maxResults: 5, minScore: 0, vectorWeight: 1, textWeight: 0 },
  embedding: { provider: "ollama", model: "nomic-embed-text" },
};

(async () => {
  const mgr = await SqliteMemoryManager.create(cfg as never);
  console.log("STATUS create:", JSON.stringify(await mgr.status()));
  await mgr.sync({ reason: "diag", force: true });
  console.log("STATUS sync  :", JSON.stringify(await mgr.status()));

  const q = "hvilket kjæledyr har jeg?";
  const hits = await mgr.search(q, { maxResults: 3 });
  console.log(`\nQUERY (semantic, lexically disjoint): "${q}"`);
  for (const h of hits) {
    console.log(`  ${h.score.toFixed(4)}  ${h.path}  ::  ${h.snippet.replace(/\n/g, " ").slice(0, 70)}`);
  }
  if (hits.length === 0) console.log("  (no hits)");

  await mgr.close();
  console.log("\nscratch:", scratch);
})().catch((e) => {
  console.log("PROBE ERROR:", e?.stack ?? e);
  process.exitCode = 1;
});
