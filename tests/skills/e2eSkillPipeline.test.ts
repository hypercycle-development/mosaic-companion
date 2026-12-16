/**
 * E2E test (WP-D11): REAL loader → registry → turn loop → command resolution,
 * end to end over a temp skills directory. No mocks of the pipeline itself
 * (only callLLM is faked). Extends snapshotPipeline.test.ts by starting at
 * loadSkillEntries (real SKILL.md parsing, frontmatter, precedence) instead of
 * hand-built SkillEntry objects.
 * Run with:
 *   npx esbuild tests/skills/e2eSkillPipeline.test.ts --bundle --platform=node \
 *     --outfile=dist/e2eSkillPipeline.test.cjs --log-level=error && node dist/e2eSkillPipeline.test.cjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  loadSkillEntries,
  defaultSkillSources,
  resolveBundledSkillsDir,
} from '../../electron/integrations/mosaicbot/src/main/skills/loader.js';
import {
  buildEligibilityContext,
  buildSkillSnapshot,
  resolveSkillCommand,
} from '../../electron/integrations/mosaicbot/src/main/skills/registry.js';
import {
  runSkillTurn,
  buildHeartbeatSystemPrompt,
  resolveSkillReference,
} from '../../electron/integrations/mosaicbot/src/main/skills/agentTurn.js';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log('ok - ' + name); }
  catch (err) { console.error('FAIL - ' + name); throw err; }
}

const SKILL_A = `---
name: e2e-greet
description: Greets the user politely.
user-invocable: "true"
---

E2E-GREET-MARKER: say hello warmly.
`;

const SKILL_B = `---
name: e2e-ship
description: Ships the demo.
metadata: '{"OpenMosaic":{"requires":{"bins":[]}}}'
---

E2E-SHIP-MARKER: follow the shipping checklist.
`;

const SKILL_GATED = `---
name: e2e-gated
description: Requires a bin that does not exist.
metadata: '{"OpenMosaic":{"requires":{"bins":["definitely-missing-bin-xyz"]}}}'
---

E2E-GATED-MARKER: never eligible.
`;

async function main() {
  // ── Temp workspace skills dir with three real SKILL.md files ──
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'e2ews-'));
  const wsSkills = path.join(ws, 'skills');
  fs.mkdirSync(path.join(wsSkills, 'e2e-greet'), { recursive: true });
  fs.mkdirSync(path.join(wsSkills, 'e2e-ship'), { recursive: true });
  fs.mkdirSync(path.join(wsSkills, 'e2e-gated'), { recursive: true });
  fs.writeFileSync(path.join(wsSkills, 'e2e-greet', 'SKILL.md'), SKILL_A);
  fs.writeFileSync(path.join(wsSkills, 'e2e-ship', 'SKILL.md'), SKILL_B);
  fs.writeFileSync(path.join(wsSkills, 'e2e-gated', 'SKILL.md'), SKILL_GATED);
  // Reference file for controlled-access assertions
  fs.writeFileSync(path.join(wsSkills, 'e2e-ship', 'checklist.md'), 'E2E-CHECKLIST-MARKER-42');
  // A file OUTSIDE every baseDir that traversal must not reach
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'e2eout-'));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP-SECRET');

  // ── 1. REAL loader (bundled + managed + workspace sources, like index.ts) ──
  const appDir = path.join(ws, 'app');
  const sources = defaultSkillSources(appDir, ws);
  await test('defaultSkillSources uses bundled/managed/workspace precedence', () => {
    assert.equal(sources.length, 3);
    assert.deepEqual(sources.map(s => s.source), ['bundled', 'managed', 'workspace']);
    assert.ok(resolveBundledSkillsDir().length > 0);
  });

  const entries = await loadSkillEntries(sources);
  await test('loader parses real SKILL.md files from the workspace dir', () => {
    const names = entries.map(e => e.name);
    assert.ok(names.includes('e2e-greet'), 'greet loaded, got: ' + names.join(','));
    assert.ok(names.includes('e2e-ship'), 'ship loaded');
    assert.ok(names.includes('e2e-gated'), 'gated loaded');
    const ship = entries.find(e => e.name === 'e2e-ship')!;
    assert.equal(ship.source, 'workspace');
    assert.ok(ship.content.includes('E2E-SHIP-MARKER'));
    assert.equal(ship.policy.userInvocable, true);
    assert.equal(ship.policy.disableModelInvocation, false);
  });

  // Workspace precedence: a name collision must be won by the workspace copy
  const managedDir = path.join(appDir, 'skills', 'e2e-greet');
  fs.mkdirSync(managedDir, { recursive: true });
  fs.writeFileSync(path.join(managedDir, 'SKILL.md'), SKILL_A.replace('say hello warmly.', 'MANAGED-OVERRIDE-MARKER'));
  const entriesWithOverride = await loadSkillEntries(sources);
  await test('later sources overwrite earlier ones by skill name', () => {
    const greet = entriesWithOverride.find(e => e.name === 'e2e-greet')!;
    assert.equal(greet.source, 'workspace'); // ws loaded after managed → wins
    assert.ok(greet.content.includes('E2E-GREET-MARKER'));
  });

  // ── 2. REAL registry: eligibility + snapshot ──
  const ctx = await buildEligibilityContext([]);
  const snapshot = buildSkillSnapshot(entriesWithOverride, ctx);
  await test('snapshot includes eligible skills and excludes gated ones', () => {
    const names = snapshot.skills.map(s => s.name);
    assert.ok(names.includes('e2e-greet'));
    assert.ok(names.includes('e2e-ship'));
    assert.ok(!names.includes('e2e-gated'));
    assert.ok(snapshot.prompt.includes('e2e-greet'));
    assert.ok(!snapshot.prompt.includes('e2e-gated'));
  });
  await test('snapshot generates /command specs from real frontmatter', () => {
    const spec = snapshot.commandSpecs.find(s => s.skillName === 'e2e-greet');
    assert.ok(spec, 'command spec for e2e-greet exists');
    assert.equal(spec!.name, 'e2e_greet');
  });

  // ── 3. REAL turn loop over the real snapshot (model-driven activation) ──
  await test('e2e: model-driven activation → injection → completion', async () => {
    const calls: string[] = [];
    const out = await runSkillTurn({
      snapshot,
      userTask: 'ship the demo now',
      history: [],
      callLLM: async (messages) => {
        calls.push(messages.map(m => m.role + ':' + String(m.content)).join('|'));
        if (calls.length === 1) return 'On it.\nSKILL: e2e-ship fast';
        return 'Shipped.';
      },
      maxTurns: 3,
    });
    assert.equal(out.reply, 'Shipped.');
    assert.equal(out.activation && out.activation.skill, 'e2e-ship');
    assert.equal(calls.length, 2);
    // Turn 1: real system prompt (skill list + activation protocol + refs)
    assert.ok(calls[0].includes('## Available Skills'));
    assert.ok(calls[0].includes('SKILL:'));
    assert.ok(calls[0].includes('checklist.md'));
    assert.ok(calls[0].includes('user:ship the demo now'));
    // Turn 2: real skill content injected with args + original task
    assert.ok(calls[1].includes('E2E-SHIP-MARKER'));
    assert.ok(calls[1].includes('Arguments: fast'));
    assert.ok(calls[1].includes('Original task: ship the demo now'));
  });

  // ── 4. Explicit /command invocation end to end (loader → specs → inject) ──
  await test('e2e: explicit /command invocation injects before first LLM call', async () => {
    const match = resolveSkillCommand('/e2e_greet with joy', snapshot.commandSpecs);
    assert.ok(match && match.spec.skillName === 'e2e-greet');
    const calls: string[] = [];
    const out = await runSkillTurn({
      snapshot,
      userTask: '/e2e_greet with joy',
      history: [],
      callLLM: async (messages) => {
        calls.push(messages.map(m => m.role + ':' + String(m.content)).join('|'));
        return 'Hello!';
      },
      maxTurns: 3,
      explicitInvocation: { skill: match!.spec.skillName, args: match!.args ?? '' },
    });
    assert.equal(out.reply, 'Hello!');
    assert.equal(out.activation && out.activation.skill, 'e2e-greet');
    assert.equal(calls.length, 1); // single LLM call: injection happens pre-call
    assert.ok(calls[0].includes('E2E-GREET-MARKER'));
    assert.ok(calls[0].includes('Arguments: with joy'));
  });

  // ── 5. Heartbeat system prompt wraps the real snapshot ──
  await test('e2e: heartbeat prompt wraps snapshot with proactive role', async () => {
    const sys = await buildHeartbeatSystemPrompt(snapshot);
    assert.ok(sys.startsWith('You are a proactive assistant'));
    assert.ok(sys.includes('HEARTBEAT_OK'));
    assert.ok(sys.includes('e2e-greet'));
    assert.ok(sys.includes('## Skill Activation'));
  });

  // ── 6. Controlled reference access against the real loaded entry ──
  await test('e2e: resolveSkillReference reads real file, rejects traversal', async () => {
    const ship = entriesWithOverride.find(e => e.name === 'e2e-ship')!;
    const r = await resolveSkillReference(ship, 'checklist.md');
    assert.ok(r && r.includes('E2E-CHECKLIST-MARKER-42'));
    const rel = path.join(path.relative(ship.baseDir, outside), 'secret.txt');
    assert.equal(await resolveSkillReference(ship, rel), null);
  });

  fs.rmSync(ws, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
  console.log('All ' + passed + ' tests passed');
}
main().catch(e => { console.error(e); process.exit(1); });
