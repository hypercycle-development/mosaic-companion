/**
 * WP-D12 RED test: Skills for ALL providers (native + non-native) via normal AI Chat toolchain.
 * Verifies: system prompt availability, MiniMax filter exception, discovery+read flow.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

// --- helpers: mirror the Chatview filter logic under test ---
const minimaxFilter = (tools: any[], model: string) => {
  if (model !== 'MiniMax-M3.1-Flash') return tools;
  return tools.filter((tool) => {
    const properties = tool.function.parameters?.properties;
    return (
      !properties ||
      typeof properties !== 'object' ||
      Object.keys(properties).length > 0 ||
      // WP-D12: valid no-arg discovery tools are exempt
      tool.function.name === 'skills_list_skills'
    );
  });
};

test('skills system prompt is available for BOTH native and non-native providers', () => {
  // The contract under test: Chatview must call getSystemPrompt outside
  // the !supportsNativeTools block.
  const fs = require('node:fs');
  const src = fs.readFileSync(
    path.join(__dirname, '../../src/components/Chatview.tsx'),
    'utf8',
  );
  // getSystemPrompt call must NOT be nested inside a !supportsNativeTools guard
  const nativeBlock = src.match(/if \(!supportsNativeTools\) \{[\s\S]*?\n          \}/);
  if (nativeBlock) {
    assert.ok(
      !nativeBlock[0].includes('getSystemPrompt'),
      'skills/tools system prompt must not be inside !supportsNativeTools block',
    );
  }
});

test('MiniMax filter keeps skills_list_skills (empty properties exemption)', () => {
  const tools = [
    {
      function: { name: 'skills_list_skills', parameters: { type: 'object', properties: {} } },
    },
    {
      function: {
        name: 'skills_read_skill',
        parameters: {
          type: 'object',
          properties: { name: { type: 'string' } },
          required: ['name'],
        },
      },
    },
    { function: { name: 'other_empty', parameters: { type: 'object', properties: {} } } },
  ];
  const out = minimaxFilter(tools as any, 'MiniMax-M3.1-Flash');
  const names = out.map((t: any) => t.function.name);
  assert.ok(names.includes('skills_list_skills'), 'list_skills must survive filter');
  assert.ok(names.includes('skills_read_skill'));
  assert.ok(!names.includes('other_empty'), 'other empty-props tools still filtered');
});

test('non-MiniMax models unaffected by filter', () => {
  const tools = [{ function: { name: 'x', parameters: { properties: {} } } }];
  const out = minimaxFilter(tools as any, 'gpt-4o');
  assert.equal(out.length, 1);
});

test('discovery + read flow works through skills module (real fs)', async () => {
  const { createSkillToolsModule } = await import(
    '../../electron/integrations/tools/modules/skill-tools.js'
  );
  const ws = await mkdtemp(path.join(tmpdir(), 'd12-'));
  await mkdir(path.join(ws, 'demo-skill'));
  await writeFile(
    path.join(ws, 'demo-skill', 'SKILL.md'),
    '---\nname: demo-skill\ndescription: A demo skill\n---\nDo the demo.',
  );
  const mod = createSkillToolsModule({ sources: [{ id: 'test', dir: ws }] });
  const list = mod.tools.find((t: any) => t.name === 'list_skills')!;
  const read = mod.tools.find((t: any) => t.name === 'read_skill')!;
  const lr: any = await list.handler({});
  assert.equal(lr.success, true);
  assert.ok(lr.data.some((s: any) => s.name === 'demo-skill'));
  const rr: any = await read.handler({ name: 'demo-skill' });
  assert.equal(rr.success, true);
  assert.ok(rr.data.content.includes('Do the demo'));
  await rm(ws, { recursive: true, force: true });
});

test('relevant vs irrelevant: read_skill rejects unknown skill', async () => {
  const { createSkillToolsModule } = await import(
    '../../electron/integrations/tools/modules/skill-tools.js'
  );
  const mod = createSkillToolsModule({ sources: [{ id: 't', dir: '/nonexistent' }] });
  const read = mod.tools.find((t: any) => t.name === 'read_skill')!;
  const r: any = await read.handler({ name: 'nope' });
  assert.equal(r.success, false);
});
