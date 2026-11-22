// Vector-path probe.
//
// Goal: prove the *semantic* path works, not just keyword search.
//
// Design notes (why it looks like this):
//  - One fact per FILE, so every fact is its own chunk. If all facts share one
//    file they collapse into a single chunk and "top hit" is meaningless.
//  - Assertions are on TOP-1 FILE IDENTITY, not "expected word appears
//    somewhere in the results". Substring matching passes trivially once only
//    one chunk exists.
//  - Queries are deliberately lexically disjoint from the target fact.
//  - A control run with textWeight=1/vectorWeight=0 (keyword only) tells us
//    whether the semantic run is actually doing anything extra.
import fs from "fs";
import os from "os";
import path from "path";
import { SqliteMemoryManager } from "../electron/integrations/mosaicbot/src/main/memory/sqlite-backend.ts";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mem-vec-"));
const memoryDir = path.join(scratch, "memory");
fs.mkdirSync(memoryDir, { recursive: true });

// file -> single fact
const corpus: Array<[string, string]> = [
  ["01-style.md", "Ole vil helst ha korte svar uten lange punktlister."],
  ["02-pet.md", "Hunden vår heter Baloo og elsker å svømme i sjøen om sommeren."],
  ["03-invoice.md", "Regningen fra revisoren må betales innen utgangen av mars."],
  ["04-arch.md", "MosAIC bruker SQLite med FTS5 for nøkkelord og vektorar for semantisk søk."],
  ["05-local.md", "Embedding-modellen kjører lokalt på maskinen, uten skytjenester."],
  ["06-coffee.md", "Kaffemaskinen på kontoret må avkalkes hver tredje måned."],
  ["07-deploy.md", "Utgivelser skjer på fredager etter klokken tre."],
];
for (const [name, fact] of corpus) {
  fs.writeFileSync(path.join(memoryDir, name), `# ${name}\n\n- ${fact}\n`, "utf8");
}

// query -> the ONE file that should come back first. Queries avoid the
// target fact's own vocabulary wherever possible.
const cases: Array<[string, string]> = [
  ["hvilket kjæledyr har jeg?", "02-pet.md"],
  ["når forfaller den økonomiske forpliktelsen?", "03-invoice.md"],
  ["jeg liker når du er ordknapp", "01-style.md"],
  ["kjører dette i nettskyen?", "05-local.md"],
  ["hvordan finner søket relevante notater?", "04-arch.md"],
];

function baseConfig(search: Record<string, unknown>) {
  return {
    dbPath: path.join(scratch, "main.sqlite"),
    workspaceDir: scratch,
    extraPaths: [memoryDir],
    embedding: {
      provider: "ollama",
      model: "nomic-embed-text",
      baseUrl: "http://localhost:11434",
    },
    search: {
      maxResults: 3,
      minScore: 0,
      temporalDecay: { enabled: false, halfLifeDays: 30 },
      mmr: { enabled: false, lambda: 0.7 },
      ...search,
    },
  };
}

type Run = { label: string; pass: number; total: number };

async function runMode(
  label: string,
  search: Record<string, unknown>,
  requireVector: boolean,
): Promise<Run> {
  console.log("\n" + "=".repeat(70));
  console.log("MODE: " + label);
  console.log("=".repeat(70));

  const mgr = await SqliteMemoryManager.create(baseConfig(search) as never);
  const status = (await mgr.status()) as {
    chunks: number;
    vector: { enabled: boolean; available: boolean };
    model: string;
  };
  console.log(
    `status: chunks=${status.chunks} vector.enabled=${status.vector.enabled} ` +
      `vector.available=${status.vector.available} model=${status.model}`,
  );

  // Hard gate: in the semantic run, if the vector index is not available then
  // any "pass" below would be keyword search wearing a costume.
  if (requireVector && !status.vector.available) {
    console.log("ABORT: vector index NOT available -> cannot claim semantic search works");
    await mgr.close();
    return { label, pass: 0, total: cases.length };
  }

  let pass = 0;
  for (const [q, expected] of cases) {
    const hits = await mgr.search(q, { maxResults: 3, minScore: 0 });
    const top = hits[0] as
      | { path: string; score: number; vectorScore?: number; textScore?: number }
      | undefined;
    const got = top ? path.basename(top.path) : "(none)";
    const ok = got === expected;
    if (ok) pass++;
    console.log(
      `\nQ ${JSON.stringify(q)}\n  want=${expected} got=${got} => ${ok ? "PASS" : "FAIL"}`,
    );
    hits.slice(0, 3).forEach((h, i) => {
      const anyH = h as never as Record<string, number>;
      console.log(
        `   ${i}. ${path.basename(h.path)} final=${h.score.toFixed(4)} ` +
          `vec=${(anyH.vectorScore ?? 0).toFixed(4)} txt=${(anyH.textScore ?? 0).toFixed(4)}`,
      );
    });
  }
  console.log(`\n${label}: ${pass}/${cases.length}`);
  await mgr.close();
  return { label, pass, total: cases.length };
}

async function main() {
  // 1. Semantic only: vector weight 1.0, keyword weight 0.0.
  const semantic = await runMode(
    "SEMANTIC (vector=1.0 text=0.0)",
    { vectorWeight: 1.0, textWeight: 0.0 },
    true,
  );

  // 2. Control: keyword only. Lexically-disjoint queries should mostly miss.
  const lexical = await runMode(
    "CONTROL (vector=0.0 text=1.0)",
    { vectorWeight: 0.0, textWeight: 1.0 },
    false,
  );

  console.log("\n" + "=".repeat(70));
  console.log("SUMMARY");
  console.log(`  semantic ${semantic.pass}/${semantic.total}`);
  console.log(`  keyword  ${lexical.pass}/${lexical.total} (control, expected to be low)`);
  const verdict = semantic.pass === semantic.total && semantic.pass > lexical.pass;
  console.log(`  verdict: ${verdict ? "VECTOR PATH WORKS" : "NOT PROVEN"}`);
  if (!verdict) process.exitCode = 1;
}

main().catch((e) => {
  console.error("FAILED", e);
  process.exit(1);
});
