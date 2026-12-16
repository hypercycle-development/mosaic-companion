---
name: memory-curator
description: Kurater hukommelseslagene — capture, consolidate, link, prune, promote og audit av working memory, Vault, kunnskapsbase og arkiv
user-invocable: true
disable-model-invocation: false
metadata:
  {
    "OpenMosaic":
      { "emoji": "🗂️", "always": false, "requires": { "bins": [] } },
  }
---

# memory-curator — Memory Curator

Use this skill to keep the memory layers healthy: capture new information in the
right layer, deduplicate, link, prune and promote — without writing directly to
the Vault (agents are read-only; the user approves every write).

## Memory layers

| Layer | Location | Rule |
|---|---|---|
| Working memory | `working-memory.md` | < 6 KB, rev-header bumped on every edit |
| Vault | 3 boxes | agent read-only, only UI writes |
| Knowledge base | `knowledge-index.jsonl` + embeddings + graph | hybrid search |
| Archive | `memory-archive/`, `archive-YYYY-MM.md` | read on request |
| Skills | procedure skills | procedures, not facts |

## Commands

- `/memory-curator capture <text>` — Triage new information: procedure → Skill,
  session state → working memory, durable fact → Vault proposal, large artifact
  → file with pointer.
- `/memory-curator consolidate` — Deduplicate on normalized URL + entry label;
  merge duplicates, keep the best wording, mark the date.
- `/memory-curator link` — Apply the Vault cross-box linking protocol and
  maintain `knowledge-graph.jsonl`.
- `/memory-curator prune` — Move history to the archive, condense working
  memory, flag outdated entries (duplicates / stale / misplaced / oversized).
- `/memory-curator promote` — Propose working-memory items for the Vault when
  they are durable + reusable + verified. User approval is always the gate.
- `/memory-curator audit` — Weekly report: sizes, ages, duplicate counts,
  proposal list.

## Rules

- Never write directly to the Vault — propose, and let the user approve.
- Keep `working-memory.md` with rev header bumped on every edit.
- After significant knowledge changes, update the knowledge index and graph in
  the same flow.
