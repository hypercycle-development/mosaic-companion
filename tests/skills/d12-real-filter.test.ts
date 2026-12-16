/**
 * WP-D12: Verify the REAL Chatview MiniMax filter keeps skills_list_skills.
 * Extracts the filter block from Chatview.tsx source and evals it against fixtures.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const chatviewPath = path.join(__dirname, '../../src/components/Chatview.tsx');
const src = fs.readFileSync(chatviewPath, 'utf8');

// Extract the MiniMax filter predicate body from the real source
const getFilterBody = (): string => {
  const m = src.match(
    /nativeTools = nativeTools\.filter\(\(tool\) => \{([\s\S]*?)\}\);/,
  );
  assert.ok(m, 'MiniMax filter block must exist in Chatview.tsx');
  return m[1];
};

const buildPredicate = (body: string) => new Function('tool', body);

test('REAL Chatview MiniMax filter keeps skills_list_skills', () => {
  const predicate = buildPredicate(getFilterBody());
  const keep = {
    function: {
      name: 'skills_list_skills',
      parameters: { type: 'object', properties: {} },
    },
  };
  const result = predicate(keep);
  assert.equal(result, true, 'skills_list_skills must survive the REAL filter');
});

test('REAL filter still strips other empty-props tools', () => {
  const predicate = buildPredicate(getFilterBody());
  const strip = {
    function: {
      name: 'vault_list_boxes',
      parameters: { type: 'object', properties: {} },
    },
  };
  const result = predicate(strip);
  assert.equal(result, false, 'other empty-props tools must still be stripped');
});

test('REAL filter passes tools with properties through', () => {
  const predicate = buildPredicate(getFilterBody());
  const keep = {
    function: {
      name: 'skills_read_skill',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
      },
    },
  };
  const result = predicate(keep);
  assert.equal(result, true);
});

test('getSystemPrompt is called outside !supportsNativeTools block', () => {
  const nativeBlock = src.match(/if \(!supportsNativeTools\) \{[\s\S]*?\n          \}/);
  if (nativeBlock) {
    assert.ok(
      !nativeBlock[0].includes('getSystemPrompt'),
      'skills/tools system prompt must not be inside !supportsNativeTools block',
    );
  } else {
    // Block may have been restructured entirely — then getSystemPrompt must
    // still be called somewhere in the prompt-building section.
    assert.ok(src.includes('getSystemPrompt'), 'getSystemPrompt must still be called');
  }
});
