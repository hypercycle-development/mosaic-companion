/**
 * Skill invocation prompt building — /command → LLM prompt.
 * Run with:
 *   npx esbuild tests/skills/invocation.test.ts --bundle --platform=node \
 *     --outfile=dist/invocation.test.cjs --log-level=error && node dist/invocation.test.cjs
 */
import assert from 'node:assert/strict';
import { buildSkillInvocationPrompt } from '../../electron/integrations/mosaicbot/src/main/skills/invocation.js';
import type { SkillEntry } from '../../electron/integrations/mosaicbot/src/main/skills/types.js';

function skill(o: Partial<SkillEntry> = {}): SkillEntry {
  return {
    name: 'deploy', description: 'A demo skill.', filePath: '/x/deploy/SKILL.md',
    source: 'managed', baseDir: '/x/deploy', content: '---\nDeploy the app.\n---\n',
    metadata: {}, policy: { userInvocable: true, disableModelInvocation: false }, ...o,
  } as SkillEntry;
}

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log('ok - ' + name); }
  catch (err) { console.error('FAIL - ' + name); throw err; }
}

async function main() {
  await test('includes skill name, full content and args', () => {
    const p = buildSkillInvocationPrompt(skill(), 'to staging');
    assert.match(p, /deploy/);
    assert.ok(p.includes('Deploy the app.'));
    assert.ok(p.includes('to staging'));
  });

  await test('undefined args uses no-args fallback', () => {
    const p = buildSkillInvocationPrompt(skill());
    assert.match(p, /no arguments/i);
  });

  await test('whitespace-only args uses no-args fallback', () => {
    const p = buildSkillInvocationPrompt(skill(), '   ');
    assert.match(p, /no arguments/i);
  });

  console.log('\n' + passed + ' tests passed');
}

main().catch((e) => { console.error(e); process.exit(1); });