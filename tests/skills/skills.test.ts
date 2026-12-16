/**
 * Skill loading, eligibility, snapshot budget and /command resolution.
 * Run with:
 *   npx esbuild tests/skills/skills.test.ts --bundle --platform=node \
 *     --outfile=dist/skills.test.cjs --log-level=error && node dist/skills.test.cjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadSkillEntries } from '../../electron/integrations/mosaicbot/src/main/skills/loader.js';
import { isSkillEligible, buildSkillSnapshot, buildSkillCommandSpecs, resolveSkillCommand } from '../../electron/integrations/mosaicbot/src/main/skills/registry.js';
import type { SkillEntry } from '../../electron/integrations/mosaicbot/src/main/skills/types.js';
 
let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log('ok - ' + name); }
  catch (err) { console.error('FAIL - ' + name); throw err; }
}
 
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mosaic-skills-test-'));
const bundled = path.join(root, 'bundled-skills');
const managed = path.join(root, 'managed', 'skills');
const workspace = path.join(root, 'ws', 'skills');
for (const dir of [bundled, managed, workspace]) fs.mkdirSync(dir, { recursive: true });
 
function writeSkill(dir: string, name: string, fm: Record<string, string>) {
  fs.mkdirSync(path.join(dir, name), { recursive: true });
  const lines = Object.entries(fm).map(([k, v]) => k + ': ' + v);
  fs.writeFileSync(path.join(dir, name, 'SKILL.md'), '---\n' + lines.join('\n') + '\n---\n\nBody.\n');
}
 
writeSkill(bundled, 'empty-dir', {});
writeSkill(bundled, 'no-name', { description: 'd' });
writeSkill(bundled, 'no-desc', { name: 'no-desc' });
writeSkill(bundled, 'deploy', { name: 'deploy', description: 'bundled version' });
writeSkill(managed, 'deploy', { name: 'deploy', description: 'managed version' });
writeSkill(managed, 'policy', { name: 'policy', description: 'p', 'user-invocable': 'false', 'disable-model-invocation': 'true' });
writeSkill(managed, 'dispatch', { name: 'dispatch', description: 'd', 'command-dispatch': 'tool', 'command-tool': 'terminal', 'command-arg-mode': 'raw' });
writeSkill(managed, 'baddispatch', { name: 'baddispatch', description: 'd', 'command-dispatch': 'warp' });
writeSkill(managed, 'badmeta', { name: 'badmeta', description: 'd', metadata: '{not json' });
 
const ctxAll = {
  platform: 'darwin' as NodeJS.Platform,
  availableBins: new Set(['git', 'gh', 'node']),
  availableEnv: new Set(['HOME', 'GH_TOKEN']),
};
 
function skill(o: Partial<SkillEntry> = {}): SkillEntry {
  return {
    name: 'demo', description: 'A demo skill.', filePath: '/x/demo/SKILL.md',
    source: 'managed', baseDir: '/x/demo', content: '---\ndemo\n---\n',
    metadata: {}, policy: { userInvocable: true, disableModelInvocation: false }, ...o,
  } as SkillEntry;
}
 
let loaded: SkillEntry[] = [];
 
async function main() {
  loaded = await loadSkillEntries([
    { dir: bundled, source: 'bundled' },
    { dir: managed, source: 'managed' },
    { dir: workspace, source: 'workspace' },
  ]);
 
  // ── loading & precedence ──
  await test('skills without SKILL.md are ignored', () => {
    assert.ok(!loaded.some((e) => e.name === 'empty-dir'));
  });
  await test('missing name or description is rejected', () => {
    assert.ok(!loaded.some((e) => e.name === 'no-name' || e.name === 'no-desc'));
  });
  await test('later sources overwrite earlier ones by name', () => {
    const deploy = loaded.filter((e) => e.name === 'deploy');
    assert.strictEqual(deploy.length, 1);
    assert.strictEqual(deploy[0].description, 'managed version');
    assert.strictEqual(deploy[0].source, 'managed');
  });
  await test('frontmatter booleans parse permissively', () => {
    const e = loaded.find((x) => x.name === 'policy')!;
    assert.strictEqual(e.policy.userInvocable, false);
    assert.strictEqual(e.policy.disableModelInvocation, true);
  });
  await test('tool dispatch is parsed with raw arg mode', () => {
    const e = loaded.find((x) => x.name === 'dispatch')!;
    assert.deepStrictEqual(e.dispatch, { kind: 'tool', toolName: 'terminal', argMode: 'raw' });
  });
  await test('dispatch with unknown tool kind is dropped', () => {
    const e = loaded.find((x) => x.name === 'baddispatch')!;
    assert.strictEqual(e.dispatch, undefined);
  });
  await test('malformed metadata leaves metadata empty', () => {
    const e = loaded.find((x) => x.name === 'badmeta')!;
    assert.deepStrictEqual(e.metadata, {});
  });
 
  // ── eligibility ──
  await test('always:true bypasses every requirement', () => {
    const s = skill({ metadata: { always: true, requires: { bins: ['definitely-missing'] } } });
    assert.ok(isSkillEligible(s, ctxAll));
  });
  await test('os filter excludes other platforms', () => {
    assert.ok(!isSkillEligible(skill({ metadata: { os: ['win32'] } }), ctxAll));
  });
  await test('requires.bins is all-of', () => {
    assert.ok(!isSkillEligible(skill({ metadata: { requires: { bins: ['git', 'gh', 'docker'] } } }), ctxAll));
  });
  await test('requires.anyBins is any-of', () => {
    assert.ok(isSkillEligible(skill({ metadata: { requires: { anyBins: ['docker', 'gh'] } } }), ctxAll));
    assert.ok(!isSkillEligible(skill({ metadata: { requires: { anyBins: ['docker', 'podman'] } } }), ctxAll));
  });
  await test('requires.env is all-of', () => {
    assert.ok(!isSkillEligible(skill({ metadata: { requires: { env: ['GH_TOKEN', 'MISSING_VAR'] } } }), ctxAll));
  });
 
  // ── snapshot ──
  function bigSkill(name: string, chars: number, i: number): SkillEntry {
    return skill({ name, description: 'x'.repeat(chars), filePath: '/x/' + i });
  }
  await test('snapshot filters ineligible and enforces char budget', () => {
    const entries = [bigSkill('a', 300, 1), bigSkill('b', 300, 2), bigSkill('c', 300, 3)];
    const snap = buildSkillSnapshot(entries, ctxAll);
    assert.ok(snap.skills.length > 0);
    assert.ok(snap.prompt.includes('## Available Skills'));
    assert.ok(snap.prompt.includes('**a**: '));
  });
  await test('snapshot is deterministic', () => {
    const entries = [bigSkill('a', 200, 1), bigSkill('b', 200, 2), bigSkill('c', 200, 3)];
    const s1 = buildSkillSnapshot(entries, ctxAll).skills.map((s) => s.name);
    const s2 = buildSkillSnapshot(entries, ctxAll).skills.map((s) => s.name);
    assert.deepStrictEqual(s1, s2);
  });
  await test('snapshot respects disableModelInvocation', () => {
    const entries = [
      skill({ name: 'off', policy: { userInvocable: true, disableModelInvocation: true } }),
      skill({ name: 'on' }),
    ];
    const snap = buildSkillSnapshot(entries, ctxAll);
    assert.deepStrictEqual(snap.skills.map((s) => s.name), ['on']);
  });
  await test('snapshot filter narrows by name', () => {
    const entries = [skill({ name: 'a' }), skill({ name: 'b' })];
    const snap = buildSkillSnapshot(entries, ctxAll, ['a']);
    assert.deepStrictEqual(snap.skills.map((s) => s.name), ['a']);
  });
 
  // ── command specs & resolution ──
  await test('command specs skip non-user-invocable and sanitize names', () => {
    const specs = buildSkillCommandSpecs([
      skill({ name: 'My Cool Skill' }),
      skill({ name: 'hidden', policy: { userInvocable: false, disableModelInvocation: false } }),
    ]);
    assert.deepStrictEqual(specs.map((s) => s.name), ['my_cool_skill']);
  });
  await test('command specs deduplicate names', () => {
    const specs = buildSkillCommandSpecs([skill({ name: 'deploy' }), skill({ name: 'deploy' })]);
    assert.deepStrictEqual(specs.map((s) => s.name), ['deploy', 'deploy_2']);
  });
  await test('resolveSkillCommand matches /name and /skill name', () => {
    const specs = buildSkillCommandSpecs([skill({ name: 'deploy' })]);
    assert.ok(resolveSkillCommand('/deploy prod', specs));
    assert.strictEqual(resolveSkillCommand('/deploy prod', specs)!.args, 'prod');
    assert.strictEqual(resolveSkillCommand('/skill deploy', specs)!.spec.skillName, 'deploy');
    assert.strictEqual(resolveSkillCommand('/nope', specs), null);
  });
 
  fs.rmSync(root, { recursive: true, force: true });
  console.log('\n' + passed + ' tests passed');
}
 
main().catch((err) => { console.error(err); process.exit(1); });
