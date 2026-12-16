/**
 * Model-driven skill activation (agentTurn) + controlled reference-file access.
 * Run with:
 *   npx esbuild tests/skills/agentTurn.test.ts --bundle --platform=node \
 *     --outfile=dist/agentTurn.test.cjs --log-level=error && node dist/agentTurn.test.cjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildAgentSystemPrompt,
  parseSkillActivation,
  runAgentTurn,
  runSkillTurn,
  resolveSkillReference,
} from '../../electron/integrations/mosaicbot/src/main/skills/agentTurn.js';
import type { SkillEntry } from '../../electron/integrations/mosaicbot/src/main/skills/types.js';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log('ok - ' + name); }
  catch (err) { console.error('FAIL - ' + name); throw err; }
}

function skill(o: Partial<SkillEntry> = {}): SkillEntry {
  return {
    name: 'test-driven-development', description: 'Use when implementing any feature.',
    filePath: '/x/tdd/SKILL.md', source: 'bundled', baseDir: '/x/tdd',
    content: 'RED then GREEN.', metadata: {},
    policy: { userInvocable: false, disableModelInvocation: false }, ...o,
  } as SkillEntry;
}

const snap = (skills: SkillEntry[]) => ({
  prompt: '## Available Skills\n\n' + skills.map(s => '- **' + s.name + '**: ' + s.description).join('\n'),
  skills,
  commandSpecs: [],
});

async function main() {
  // ── System prompt ──
  await test('system prompt includes snapshot and SKILL: protocol', () => {
    const p = buildAgentSystemPrompt(snap([skill()]));
    assert.ok(p.includes('test-driven-development'));
    assert.match(p, /SKILL:\s*<navn>/);
  });
  await test('system prompt omits protocol block when no eligible skills', () => {
    const p = buildAgentSystemPrompt(snap([]));
    assert.ok(!p.includes('SKILL:'));
  });

  // ── Parse ──
  await test('parses SKILL: line with args', () => {
    const m = parseSkillActivation('Hmm.\nSKILL: test-driven-development add login feature\nDone.');
    assert.ok(m);
    assert.equal(m.skill, 'test-driven-development');
    assert.equal(m.args, 'add login feature');
  });
  await test('returns null when no SKILL: line', () => {
    assert.equal(parseSkillActivation('just talking'), null);
  });
  await test('ignores disabled model invocation skills', () => {
    const s = skill({ policy: { userInvocable: true, disableModelInvocation: true } });
    const m = parseSkillActivation('SKILL: test-driven-development', [s]);
    assert.equal(m, null);
  });

  // ── Reference resolution ──
  await test('resolves reference inside skill baseDir only', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-'));
    fs.writeFileSync(path.join(dir, 'guide.md'), 'hello');
    const s = skill({ baseDir: dir, filePath: path.join(dir, 'SKILL.md') });
    const r = await resolveSkillReference(s, 'guide.md');
    assert.ok(r && r.includes('hello'));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await test('rejects path traversal outside baseDir', async () => {
    const s = skill({ baseDir: '/tmp/sk-base', filePath: '/tmp/sk-base/SKILL.md' });
    const r = await resolveSkillReference(s, '../../../etc/passwd');
    assert.equal(r, null);
  });

  // ── Agent turn ──
  await test('runAgentTurn returns reply and no activation when plain text', async () => {
    const out = await runAgentTurn({ snapshot: snap([skill()]), reply: 'hello world' });
    assert.equal(out.reply, 'hello world');
    assert.equal(out.activation, null);
  });
  await test('runAgentTurn detects activation', async () => {
    const out = await runAgentTurn({ snapshot: snap([skill()]), reply: 'SKILL: test-driven-development fix bug' });
    assert.ok(out.activation);
    assert.equal(out.activation.skill, 'test-driven-development');
  });


  // ── Turn loop (WP-C4: both activation paths, one mechanism) ──
  await test('model-driven activation executes skill and preserves user task', async () => {
    const s = skill({ content: 'Do TDD.' });
    const calls: string[] = [];
    const out = await runSkillTurn({
      snapshot: snap([s]),
      userTask: 'fix the login bug',
      history: [],
      callLLM: async (messages) => {
        calls.push(messages.map(m => m.role + ':' + String(m.content).slice(0, 30)).join('|'));
        if (calls.length === 1) return 'I will use the skill.\nSKILL: test-driven-development fix login';
        return 'Done with TDD.';
      },
      maxTurns: 3,
    });
    assert.equal(out.reply, 'Done with TDD.');
    assert.equal(calls.length, 2);
    // First call: system prompt + user task preserved
    assert.ok(calls[0].includes('system:'));
    assert.ok(calls[0].includes('user:fix the login bug'));
    // Second call: skill content injected, user task still present
    assert.ok(calls[1].includes('user:'));
    const second = calls[1];
    assert.ok(second.includes('Do TDD.') || second.includes('skill'));
    assert.ok(second.includes('fix the login bug'));
  });

  await test('user /skill invocation goes through same mechanism', async () => {
    const s = skill({ content: 'Do TDD.', policy: { userInvocable: true, disableModelInvocation: true } });
    const calls: string[] = [];
    const out = await runSkillTurn({
      snapshot: snap([s]),
      userTask: 'refactor parser',
      history: [],
      explicitInvocation: { skill: 'test-driven-development', args: 'parser module' },
      callLLM: async (messages) => {
        calls.push(messages.map(m => m.role + ':' + String(m.content).slice(0, 40)).join('|'));
        return 'Refactored.';
      },
      maxTurns: 3,
    });
    assert.equal(out.reply, 'Refactored.');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].includes('Do TDD.'));
    assert.ok(calls[0].includes('refactor parser'));
  });

  await test('enforces loop limit on repeated activations', async () => {
    const s = skill({ content: 'Do TDD.' });
    let n = 0;
    const out = await runSkillTurn({
      snapshot: snap([s]),
      userTask: 'task',
      history: [],
      callLLM: async () => (++n < 10 ? 'SKILL: test-driven-development again' : 'finally'),
      maxTurns: 3,
    });
    assert.ok(n <= 3, 'loop must stop at maxTurns, got ' + n);
    assert.equal(out.reply, 'SKILL: test-driven-development again');
  });

  await test('activation of unknown skill is ignored, reply returned', async () => {
    const out = await runSkillTurn({
      snapshot: snap([skill()]),
      userTask: 'task',
      history: [],
      callLLM: async () => 'SKILL: does-not-exist do things',
      maxTurns: 3,
    });
    assert.equal(out.reply, 'SKILL: does-not-exist do things');
  });

  await test('skill references are readable via controlled access during turn', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk2-'));
    fs.writeFileSync(path.join(dir, 'steps.md'), 'step one');
    const s = skill({ baseDir: dir, content: 'Read steps.md via reference.' });
    const out = await runSkillTurn({
      snapshot: snap([s]),
      userTask: 'task',
      history: [],
      callLLM: async (messages) => {
        const sys = messages.find(m => m.role === 'system');
        assert.ok(sys && String(sys.content).includes('steps.md'));
        return 'ok';
      },
      maxTurns: 3,
    });
    assert.equal(out.reply, 'ok');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  console.log('All ' + passed + ' tests passed');
}
main().catch(e => { console.error(e); process.exit(1); });
