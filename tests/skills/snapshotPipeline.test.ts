/**
 * Integration test: REAL snapshot pipeline over a temp skill directory.
 * Exercises buildEligibilityContext → buildSkillSnapshot → runSkillTurn →
 * resolveSkillReference → resolveSkillCommand with no mocks of the pipeline itself
 * (only callLLM is faked).
 * Run with:
 *   npx esbuild tests/skills/snapshotPipeline.test.ts --bundle --platform=node \
 *     --outfile=dist/snapshotPipeline.test.cjs --log-level=error && node dist/snapshotPipeline.test.cjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  runSkillTurn,
  resolveSkillReference,
} from '../../electron/integrations/mosaicbot/src/main/skills/agentTurn.js';
import {
  buildEligibilityContext,
  buildSkillSnapshot,
  isSkillEligible,
  resolveSkillCommand,
} from '../../electron/integrations/mosaicbot/src/main/skills/registry.js';
import type { SkillEntry } from '../../electron/integrations/mosaicbot/src/main/skills/types.js';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log('ok - ' + name); }
  catch (err) { console.error('FAIL - ' + name); throw err; }
}

function entry(baseDir: string, o: Partial<SkillEntry> = {}): SkillEntry {
  return {
    name: 'pipeline-demo',
    description: 'Demo skill for the snapshot pipeline test.',
    filePath: path.join(baseDir, 'SKILL.md'),
    source: 'bundled',
    baseDir,
    content: 'PIPELINE-SKILL-MARKER: follow the steps.',
    metadata: {},
    policy: { userInvocable: true, disableModelInvocation: false },
    ...o,
  } as SkillEntry;
}

async function main() {
  // ── Temp skill directory: SKILL.md + reference file directly in baseDir ──
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skpipe-'));
  fs.writeFileSync(path.join(dir, 'SKILL.md'), 'PIPELINE-SKILL-MARKER: follow the steps.');
  fs.writeFileSync(path.join(dir, 'checklist.md'), 'CHECKLIST-MARKER-123');
  // A file OUTSIDE baseDir that traversal must not reach:
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'skout-'));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP-SECRET');

  const skill = entry(dir);
  const ctx = await buildEligibilityContext([]); // real probe, deterministic (no bins)

  // ── Eligibility ──
  await test('eligibility context probes platform with empty bin set', () => {
    assert.equal(typeof ctx.platform, 'string');
    assert.equal(ctx.availableBins.size, 0);
  });
  await test('skill requiring a missing bin is ineligible', () => {
    const gated = entry(dir, { name: 'gated', metadata: { requires: { bins: ['definitely-missing-bin-xyz'] } } });
    assert.equal(isSkillEligible(gated, ctx), false);
    assert.equal(isSkillEligible(skill, ctx), true);
  });

  // ── Snapshot (real builder) ──
  const snapshot = buildSkillSnapshot([skill], ctx);
  await test('snapshot includes eligible skill in prompt and skills array', () => {
    assert.ok(snapshot.prompt.includes('pipeline-demo'));
    assert.ok(snapshot.skills.some(s => s.name === 'pipeline-demo'));
  });
  await test('snapshot generates sanitized /command spec for userInvocable skill', () => {
    assert.equal(snapshot.commandSpecs.length, 1);
    assert.equal(snapshot.commandSpecs[0].name, 'pipeline_demo');
    assert.equal(snapshot.commandSpecs[0].skillName, 'pipeline-demo');
  });
  await test('snapshot excludes ineligible skills entirely', () => {
    const gated = entry(dir, { name: 'gated', metadata: { requires: { bins: ['definitely-missing-bin-xyz'] } } });
    const s2 = buildSkillSnapshot([skill, gated], ctx);
    assert.equal(s2.skills.length, 1);
    assert.ok(!s2.prompt.includes('gated'));
  });

  // ── Turn loop over the REAL snapshot (model-driven activation) ──
  await test('runSkillTurn: activation → injection → completion with real snapshot', async () => {
    const calls: string[] = [];
    const out = await runSkillTurn({
      snapshot,
      userTask: 'ship the demo',
      history: [],
      callLLM: async (messages) => {
        calls.push(messages.map(m => m.role + ':' + String(m.content)).join('|'));
        if (calls.length === 1) return 'Using the skill.\nSKILL: pipeline-demo with care';
        return 'Shipped.';
      },
      maxTurns: 3,
    });
    assert.equal(out.reply, 'Shipped.');
    assert.equal(out.activation && out.activation.skill, 'pipeline-demo');
    assert.equal(calls.length, 2);
    // First call: real system prompt with skill list + activation protocol
    assert.ok(calls[0].includes('## Available Skills'));
    assert.ok(calls[0].includes('SKILL:'));
    assert.ok(calls[0].includes('user:ship the demo'));
    // Second call: skill content + args + original task injected
    assert.ok(calls[1].includes('PIPELINE-SKILL-MARKER'));
    assert.ok(calls[1].includes('Arguments: with care'));
    assert.ok(calls[1].includes('Original task: ship the demo'));
  });

  await test('turn system prompt lists reference files from real baseDir', async () => {
    await runSkillTurn({
      snapshot,
      userTask: 'task',
      history: [],
      callLLM: async (messages) => {
        const sys = messages.find(m => m.role === 'system');
        assert.ok(sys && String(sys.content).includes('checklist.md'));
        return 'ok';
      },
      maxTurns: 1,
    });
  });

  // ── Controlled reference access against the real directory ──
  await test('resolveSkillReference reads real file inside baseDir', async () => {
    const r = await resolveSkillReference(skill, 'checklist.md');
    assert.ok(r && r.includes('CHECKLIST-MARKER-123'));
  });
  await test('resolveSkillReference rejects traversal to existing outside file', async () => {
    const r = await resolveSkillReference(skill, path.join(path.relative(dir, outside), 'secret.txt'));
    assert.equal(r, null);
  });

  // ── Command matching over real specs ──
  await test('resolveSkillCommand matches /pipeline_demo and /skill forms', () => {
    const specs = snapshot.commandSpecs;
    const m1 = resolveSkillCommand('/pipeline_demo do it', specs);
    assert.ok(m1 && m1.spec.skillName === 'pipeline-demo' && m1.args === 'do it');
    const m2 = resolveSkillCommand('/skill pipeline-demo', specs);
    assert.ok(m2 && m2.spec.skillName === 'pipeline-demo');
    assert.equal(resolveSkillCommand('/nope', specs), null);
  });

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
  console.log('All ' + passed + ' tests passed');
}
main().catch(e => { console.error(e); process.exit(1); });
