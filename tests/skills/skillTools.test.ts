// Contract tests for the skills ToolModule (RED-first).
// Run: npm run test:skill-tools

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createSkillToolsModule } from "../../electron/integrations/tools/modules/skill-tools";
import type { SkillSource } from "../../electron/integrations/mosaicbot/src/main/skills/loader";

const SKILL_MD = ['---','name: "hello-world"','description: "Says hello"','---','','# Hello World','','Use this skill to greet the user.'].join('\n');

async function makeSource(source, skills) {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-tools-'));
  for (const [skillName, content] of Object.entries(skills)) {
    const skillDir = path.join(dir, skillName);
    await mkdir(skillDir, { recursive: true });
    await writeFile(path.join(skillDir, 'SKILL.md'), content, 'utf-8');
  }
  return { id: source, dir };
}

async function cleanup(...dirs) {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
}

function toolOf(mod, name) {
  const t = mod.tools.find((x) => x.name === name);
  if (!t) throw new Error('missing tool: ' + name);
  return t;
}

test('module exposes the ToolModule contract', () => {
  const mod = createSkillToolsModule({ sources: [] });
  assert.equal(mod.name, 'skills');
  assert.equal(typeof mod.displayName, 'string');
  assert.ok(mod.getSystemPrompt().length > 0);
  assert.ok(Array.isArray(mod.actionPatterns));
  const names = mod.tools.map((t) => t.name).sort();
  assert.deepEqual(names, ['list_skills', 'read_skill']);
});

test('list_skills returns skills from the configured sources', async () => {
  const src = await makeSource('managed', { 'hello-world': SKILL_MD });
  const mod = createSkillToolsModule({ sources: [src] });
  const res = await toolOf(mod, 'list_skills').handler({}, { agentId: 'agent-1' });
  assert.equal(res.success, true);
  const skills = res.data;
  assert.equal(skills.length, 1);
  assert.equal(skills[0].name, 'hello-world');
  assert.equal(skills[0].source, 'managed');
  await cleanup(src.dir);
});
test('list_skills skips directories without SKILL.md', async () => {
  const src = await makeSource('managed', {});
  await mkdir(path.join(src.dir, 'empty-skill'), { recursive: true });
  const mod = createSkillToolsModule({ sources: [src] });
  const res = await toolOf(mod, 'list_skills').handler({}, { agentId: 'agent-1' });
  assert.equal(res.success, true);
  assert.equal(res.data.length, 0);
  await cleanup(src.dir);
});

test('workspace skills override managed skills with the same name', async () => {
  const managed = await makeSource('managed', { 'hello-world': SKILL_MD });
  const workspace = await makeSource('workspace', { 'hello-world': SKILL_MD });
  const mod = createSkillToolsModule({ sources: [managed, workspace] });
  const res = await toolOf(mod, 'list_skills').handler({}, { agentId: 'agent-1' });
  const skills = res.data;
  assert.equal(skills.length, 1);
  assert.equal(skills[0].source, 'workspace');
  await cleanup(managed.dir, workspace.dir);
});

test('read_skill returns the full skill content', async () => {
  const src = await makeSource('managed', { 'hello-world': SKILL_MD });
  const mod = createSkillToolsModule({ sources: [src] });
  const res = await toolOf(mod, 'read_skill').handler({ name: 'hello-world' }, { agentId: 'agent-1' });
  assert.equal(res.success, true);
  assert.equal(res.data.name, 'hello-world');
  assert.ok(res.data.content.includes('# Hello World'));
  await cleanup(src.dir);
});

test('read_skill rejects unknown and missing names', async () => {
  const src = await makeSource('managed', { 'hello-world': SKILL_MD });
  const mod = createSkillToolsModule({ sources: [src] });
  const missing = await toolOf(mod, 'read_skill').handler({}, { agentId: 'agent-1' });
  assert.equal(missing.success, false);
  const unknown = await toolOf(mod, 'read_skill').handler({ name: 'nope' }, { agentId: 'agent-1' });
  assert.equal(unknown.success, false);
  await cleanup(src.dir);
});

test('read_skill on unknown name returns guidance with available skills and no paths', async () => {
  const managed = await makeSource('managed', { 'hello-world': SKILL_MD });
  const workspace = await makeSource('workspace', { tasks: SKILL_MD });
  const mod = createSkillToolsModule({ sources: [managed, workspace] });
  const res = await toolOf(mod, 'read_skill').handler({ name: 'hello-wrold' }, { agentId: 'agent-1' });
  assert.equal(res.success, false);
  assert.equal(res.code, 'TOOL_NOT_FOUND');
  assert.ok(res.error.includes('hello-wrold'), 'error must echo the requested name');
  assert.ok(res.error.includes('hello-world'), 'error must list available skills (managed)');
  assert.ok(res.error.includes('tasks'), 'error must list available skills (workspace)');
  assert.ok(/list_skills|try again|retry/i.test(res.error), 'error must guide the model to retry');
  assert.ok(!res.error.includes(managed.dir), 'error must not leak internal source paths');
  assert.ok(!res.error.includes(workspace.dir), 'error must not leak internal source paths');
  await cleanup(managed.dir, workspace.dir);
});

test('skills are app-wide: tools work without an agent context', async () => {
  const src = await makeSource('managed', { 'hello-world': SKILL_MD });
  const mod = createSkillToolsModule({ sources: [src] });
  const res = await toolOf(mod, 'list_skills').handler({}, undefined);
  assert.equal(res.success, true);
  await cleanup(src.dir);
});
