/**
 * Vault Proposal Queue (vault-proposal-workflow-design, WP1) — the module on
 * its own. Run with:
 *
 *   npm run test:vault-proposals
 *
 * Plain assertions, no test framework, same shape as tests/vault/bucket-bridge.test.ts.
 *
 * The invariant this file exists for: **a proposal is data, not action.**
 * Phase A/B (propose) may only ever write vault-proposals.json; Phase C
 * (decide) is the single path from a proposal to a box entry, and it goes
 * through the same sealed addEntry the UI uses. Covered here:
 *
 *   - propose: request shape, empty content, size cap, unknown box
 *   - propose never touches a box
 *   - dedup: in-box content, own pending, per-agent/per-box scoping
 *   - rejection memory: a remembered "no" is not re-proposed, and is scoped
 *   - quotas: 20 pending per agent, 1 MB file cap refuses explicitly
 *   - approve: exactly one entry, with proposal provenance
 *   - approve completes instead of duplicating an entry already written
 *   - unreadable box -> approve refuses, proposal stays pending for retry
 *   - reject: no write, and the decision is remembered
 *   - TTL: expired pending is hidden from lists and is not decidable
 *   - unreadable proposal file: reads degrade, writes refuse, nothing lost
 */

import assert from "assert";
import fs from "fs";
import path from "path";
import { userDataDir, resetUserData, resetSafeStorage, enableStubRoundTrip } from "../stubs/electron";
import { getBoxContent, addBox, addEntry } from "../../electron/integrations/vault/index";
import {
  proposeEntry,
  decideProposal,
  listProposals,
  listPendingProposals,
  proposalsError,
} from "../../electron/integrations/vault/proposals";

// ---------------------------------------------------------------- helpers

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(name: string, fn: () => void): void {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    failed += 1;
    const message = error instanceof Error ? error.message : String(error);
    failures.push(`${name}: ${message}`);
    console.log(`  FAIL  ${name}\n        ${message}`);
  }
}

function section(name: string): void {
  console.log(`\n${name}`);
}

const proposalsPath = path.join(userDataDir, "vault-proposals.json");
const boxContentPath = (boxId: string) =>
  path.join(userDataDir, "vault-content", `${boxId}.json`);

function freshProfile(): void {
  resetUserData();
  // Box content is encrypted at rest; without a working decrypt every box read
  // below would report "unreadable" for reasons this file does not test.
  resetSafeStorage();
  enableStubRoundTrip();
}

function makeBox(name = "Box"): string {
  const res = addBox({ name });
  assert.equal(res.success, true, res.error);
  return res.box!.id;
}

interface Entry {
  id: string;
  content: string;
  label?: string;
  source?: { via?: string; agentId?: string; proposalId?: string };
}

function entriesOf(boxId: string): Entry[] {
  const loaded = getBoxContent(boxId);
  assert.equal(loaded.state, "ok");
  return (loaded as unknown as { entries: Entry[] }).entries;
}

function propose(over: Record<string, unknown> = {}) {
  return proposeEntry({
    agentId: "agent-a",
    boxId: "unset",
    content: "Some finished text",
    ...over,
  } as Parameters<typeof proposeEntry>[0]);
}

// ---------------------------------------------------------------- tests

section("propose - validation, no writes");

check("a fresh profile has an empty queue", () => {
  freshProfile();
  assert.deepEqual(listProposals(), []);
  assert.deepEqual(listPendingProposals(), []);
  assert.equal(fs.existsSync(proposalsPath), false);
});

check("missing agentId is refused", () => {
  freshProfile();
  const boxId = makeBox();
  assert.equal(propose({ agentId: "", boxId }).success, false);
  assert.deepEqual(listProposals(), []);
});

check("empty or whitespace-only content is refused", () => {
  freshProfile();
  const boxId = makeBox();
  assert.equal(propose({ boxId, content: "" }).success, false);
  assert.equal(propose({ boxId, content: "   \n\t " }).success, false);
  assert.deepEqual(listProposals(), []);
});

check("a non-string label or rationale is refused", () => {
  freshProfile();
  const boxId = makeBox();
  assert.equal(propose({ boxId, label: 42 }).success, false);
  assert.equal(propose({ boxId, rationale: { deep: true } }).success, false);
  assert.deepEqual(listProposals(), []);
});

check("a proposal over the 256 KB cap is refused", () => {
  freshProfile();
  const boxId = makeBox();
  const res = propose({ boxId, content: "x".repeat(300 * 1024) });
  assert.equal(res.success, false);
  if (res.success) return;
  assert.match(res.error, /byte limit/i);
  assert.deepEqual(listProposals(), []);
});

check("an unknown box is refused", () => {
  freshProfile();
  const res = propose({ boxId: "box-does-not-exist" });
  assert.equal(res.success, false);
  if (res.success) return;
  assert.match(res.error, /not found/i);
  assert.deepEqual(listProposals(), []);
});

check("proposing writes no entry - the box is untouched", () => {
  freshProfile();
  const boxId = makeBox();
  const res = propose({ boxId, content: "Draft text", label: "Draft" });
  assert.equal(res.success, true);
  // Phase B stored a pending record...
  assert.equal(listPendingProposals().length, 1);
  // ...and the box still holds nothing.
  assert.deepEqual(entriesOf(boxId), []);
});

check("a stored proposal is trimmed and carries the 14-day TTL", () => {
  freshProfile();
  const boxId = makeBox();
  const res = propose({ boxId, content: "  padded text  ", label: "  Label  " });
  assert.equal(res.success, true);
  if (!res.success) return;
  assert.equal(res.proposal.content, "padded text");
  assert.equal(res.proposal.label, "Label");
  assert.equal(res.proposal.status, "pending");
  const span = Date.parse(res.proposal.expiresAt) - Date.parse(res.proposal.createdAt);
  assert.equal(span, 14 * 24 * 60 * 60 * 1000);
});

section("propose - dedup");

check("content already in the box is refused", () => {
  freshProfile();
  const boxId = makeBox();
  addEntry(boxId, { content: "Already here", label: "Note" });
  assert.equal(propose({ boxId, content: "Already here", label: "Note" }).success, false);
  assert.deepEqual(listProposals(), []);
});

check("the same content under a different label is not a duplicate", () => {
  freshProfile();
  const boxId = makeBox();
  addEntry(boxId, { content: "Body", label: "One" });
  assert.equal(propose({ boxId, content: "Body", label: "Two" }).success, true);
});

check("an identical pending proposal from the same agent is 'already-proposed'", () => {
  freshProfile();
  const boxId = makeBox();
  const first = propose({ boxId, content: "Same text" });
  assert.equal(first.success, true);
  const second = propose({ boxId, content: "  Same text  " });
  assert.equal(second.success, true);
  if (!first.success || !second.success) return;
  assert.equal(second.status, "already-proposed");
  assert.equal(second.proposal.id, first.proposal.id);
  // Exactly one record: nothing was appended.
  assert.equal(listProposals().length, 1);
});

check("a second agent may propose the same content to the same box", () => {
  freshProfile();
  const boxId = makeBox();
  assert.equal(propose({ boxId, content: "Shared text" }).success, true);
  const other = propose({ boxId, agentId: "agent-b", content: "Shared text" });
  assert.equal(other.success, true);
  if (!other.success) return;
  assert.equal(other.status, "proposed");
  assert.equal(listProposals().length, 2);
});

check("the same content in a different box is a new proposal", () => {
  freshProfile();
  const a = makeBox("A");
  const b = makeBox("B");
  assert.equal(propose({ boxId: a, content: "Same" }).success, true);
  const res = propose({ boxId: b, content: "Same" });
  assert.equal(res.success, true);
  if (!res.success) return;
  assert.equal(res.status, "proposed");
  assert.equal(listProposals().length, 2);
});

section("propose - rejection memory");

check("a rejected proposal is not re-proposed", () => {
  freshProfile();
  const boxId = makeBox();
  const first = propose({ boxId, content: "Rejected text" });
  assert.equal(first.success, true);
  if (!first.success) return;
  assert.equal(decideProposal(first.proposal.id, "reject").success, true);

  const again = propose({ boxId, content: "Rejected text" });
  assert.equal(again.success, false);
  if (again.success) return;
  assert.match(again.error, /previously rejected/i);
});

check("rejection memory is scoped to the box", () => {
  freshProfile();
  const a = makeBox("A");
  const b = makeBox("B");
  const first = propose({ boxId: a, content: "Text" });
  assert.equal(first.success, true);
  if (!first.success) return;
  decideProposal(first.proposal.id, "reject");
  // Same agent, same text, different box: the "no" was about box A.
  assert.equal(propose({ boxId: b, content: "Text" }).success, true);
});

check("rejection memory is scoped to the agent", () => {
  freshProfile();
  const boxId = makeBox();
  const first = propose({ boxId, content: "Contested" });
  assert.equal(first.success, true);
  if (!first.success) return;
  decideProposal(first.proposal.id, "reject");
  assert.equal(propose({ boxId, agentId: "agent-b", content: "Contested" }).success, true);
});

section("propose - quotas");

check("20 pending per agent; the 21st is refused, another agent is not", () => {
  freshProfile();
  const boxId = makeBox();
  for (let i = 0; i < 20; i += 1) {
    const res = propose({ boxId, content: `Note ${i}` });
    assert.equal(res.success, true, `proposal ${i} should be accepted`);
  }
  const over = propose({ boxId, content: "Note 20" });
  assert.equal(over.success, false);
  if (over.success) return;
  assert.match(over.error, /quota/i);
  assert.equal(listPendingProposals("agent-a").length, 20);

  const other = propose({ boxId, agentId: "agent-b", content: "Note 20" });
  assert.equal(other.success, true);
});

check("the 1 MB file cap refuses explicitly instead of dropping pending work", () => {
  freshProfile();
  const boxId = makeBox();
  const chunk = "y".repeat(250 * 1024);
  let accepted = 0;
  let fullError: string | null = null;
  // A fresh agent per proposal, so the per-agent quota cannot trip first.
  for (let i = 0; i < 6 && fullError === null; i += 1) {
    const res = propose({ boxId, agentId: `agent-${i}`, content: `${i}${chunk}` });
    if (res.success) accepted += 1;
    else fullError = res.error;
  }
  assert.notEqual(fullError, null, "the file cap should have been hit");
  assert.match(fullError!, /storage full/i);
  // Everything accepted before the cap is still there - nothing was dropped.
  assert.equal(listProposals().length, accepted);
  assert.deepEqual(entriesOf(boxId), []);
});

section("decide - approve");

check("approve writes exactly one entry, with proposal provenance", () => {
  freshProfile();
  const boxId = makeBox();
  const p = propose({ boxId, content: "Approved body", label: "Note" });
  assert.equal(p.success, true);
  if (!p.success) return;

  const res = decideProposal(p.proposal.id, "approve");
  assert.equal(res.success, true);
  if (!res.success) return;
  assert.equal(res.status, "approved");
  assert.ok(res.entryId);

  const entries = entriesOf(boxId);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].content, "Approved body");
  assert.equal(entries[0].label, "Note");
  assert.equal(entries[0].source?.via, "proposal");
  assert.equal(entries[0].source?.agentId, "agent-a");
  assert.equal(entries[0].source?.proposalId, p.proposal.id);
  assert.equal(entries[0].id, res.entryId);

  // The proposal left the pending queue.
  assert.equal(listPendingProposals().length, 0);
});

check("a second approve is refused and does not duplicate the entry", () => {
  freshProfile();
  const boxId = makeBox();
  const p = propose({ boxId, content: "Once only" });
  assert.equal(p.success, true);
  if (!p.success) return;
  assert.equal(decideProposal(p.proposal.id, "approve").success, true);

  const second = decideProposal(p.proposal.id, "approve");
  assert.equal(second.success, false);
  if (second.success) return;
  assert.match(second.error, /already approved/i);
  assert.equal(entriesOf(boxId).length, 1);
});

check("approve completes instead of duplicating an entry already written", () => {
  freshProfile();
  const boxId = makeBox();
  const p = propose({ boxId, content: "Written by an earlier attempt", label: "L" });
  assert.equal(p.success, true);
  if (!p.success) return;

  // The crash window: the entry landed, the status update did not.
  const seeded = addEntry(boxId, { content: "Written by an earlier attempt", label: "L" });
  assert.equal(seeded.success, true);
  const existingId = seeded.entry!.id;

  const res = decideProposal(p.proposal.id, "approve");
  assert.equal(res.success, true);
  if (!res.success) return;
  assert.equal(res.entryId, existingId);
  assert.equal(entriesOf(boxId).length, 1);
  assert.equal(listPendingProposals().length, 0);
});

check("an unreadable box refuses the approval and keeps the proposal pending", () => {
  freshProfile();
  const boxId = makeBox();
  const p = propose({ boxId, content: "Blocked text" });
  assert.equal(p.success, true);
  if (!p.success) return;

  // Break the box's content file underneath the module: unreadable, not empty.
  fs.writeFileSync(boxContentPath(boxId), "{ this is not json", "utf8");

  const res = decideProposal(p.proposal.id, "approve");
  assert.equal(res.success, false);
  if (res.success) return;
  assert.match(res.error, /could not be read/i);

  // Nothing was written, and the proposal is still there to retry.
  assert.equal(listPendingProposals().length, 1);
  assert.equal(listProposals()[0].status, "pending");
});

section("decide - reject and unknown ids");

check("reject marks the proposal rejected and leaves the box empty", () => {
  freshProfile();
  const boxId = makeBox();
  const p = propose({ boxId, content: "Nope" });
  assert.equal(p.success, true);
  if (!p.success) return;

  const res = decideProposal(p.proposal.id, "reject");
  assert.equal(res.success, true);
  if (!res.success) return;
  assert.equal(res.status, "rejected");
  assert.deepEqual(entriesOf(boxId), []);
  assert.equal(listPendingProposals().length, 0);
  // Rejections stay in the file: they are the memory the next propose reads.
  assert.equal(listProposals().length, 1);
  assert.equal(listProposals()[0].status, "rejected");
  assert.ok(listProposals()[0].decidedAt);
});

check("an unknown proposal id is refused", () => {
  freshProfile();
  makeBox();
  const res = decideProposal("prop-does-not-exist", "approve");
  assert.equal(res.success, false);
  if (res.success) return;
  assert.match(res.error, /not found/i);
});

check("listPendingProposals filters by agent when asked", () => {
  freshProfile();
  const boxId = makeBox();
  propose({ boxId, content: "From A" });
  propose({ boxId, agentId: "agent-b", content: "From B" });
  assert.equal(listPendingProposals().length, 2);
  const onlyB = listPendingProposals("agent-b");
  assert.equal(onlyB.length, 1);
  assert.equal(onlyB[0].agentId, "agent-b");
});

section("TTL - expired pending proposals");

check("an expired pending proposal is hidden from lists and is not decidable", () => {
  freshProfile();
  const boxId = makeBox();
  const p = propose({ boxId, content: "Stale idea" });
  assert.equal(p.success, true);
  if (!p.success) return;

  // Age the record on disk rather than waiting 14 days: same shape, expiry past.
  const file = JSON.parse(fs.readFileSync(proposalsPath, "utf8"));
  const expiredAt = new Date(Date.now() - 1000).toISOString();
  file.proposals[0].expiresAt = expiredAt;
  fs.writeFileSync(proposalsPath, JSON.stringify(file, null, 2));

  assert.deepEqual(listProposals(), [], "an expired pending proposal is not listed");
  assert.deepEqual(listPendingProposals(), [], "an expired pending proposal is not pending");

  const res = decideProposal(p.proposal.id, "approve");
  assert.equal(res.success, false);
  if (res.success) return;
  assert.match(res.error, /expired/i);
  assert.deepEqual(entriesOf(boxId), [], "an expired proposal still writes nothing");

  // History/status per design §2 #8: expiry is a read-time filter, so the record
  // stays pending on disk - never auto-rejected, never silently deleted.
  const after = JSON.parse(fs.readFileSync(proposalsPath, "utf8"));
  assert.equal(after.proposals.length, 1, "the expired record is kept, not pruned");
  assert.equal(after.proposals[0].status, "pending", "expiry does not mutate status");
  assert.equal(after.proposals[0].expiresAt, expiredAt, "the expiry stamp is untouched");
});

section("unreadable proposal file");

check("an unreadable proposal file degrades reads, refuses writes, and is not overwritten", () => {
  freshProfile();
  const boxId = makeBox();
  const p = propose({ boxId, content: "Original text" });
  assert.equal(p.success, true);

  const garbage = '{"schemaVersion":1,'; // truncated JSON: readable file, unparsable content
  fs.writeFileSync(proposalsPath, garbage);

  // Reads degrade to "nothing to show" instead of throwing, and say why.
  assert.deepEqual(listProposals(), []);
  assert.deepEqual(listPendingProposals(), []);
  assert.ok(proposalsError(), "the unreadable state is reported");

  const again = propose({ boxId, content: "New text" });
  assert.equal(again.success, false);
  if (again.success) return;
  assert.match(again.error, /could not be read/i);

  const decision = decideProposal("prop-anything", "reject");
  assert.equal(decision.success, false);
  if (decision.success) return;
  assert.match(decision.error, /could not be read/i);

  // Nothing lost: the damaged file is left exactly as found, not replaced.
  assert.equal(fs.readFileSync(proposalsPath, "utf8"), garbage);
  assert.deepEqual(entriesOf(boxId), []);
});

// ---------------------------------------------------------------- summary

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log("\nfailures:");
  for (const line of failures) console.log(`  - ${line}`);
  process.exitCode = 1;
}
