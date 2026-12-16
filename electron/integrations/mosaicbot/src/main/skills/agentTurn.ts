/**
 * Model-driven skill activation (agentTurn).
 * The model sees a skill list in its system prompt and may emit a
 * "SKILL: <name> [args]" line to activate a skill for the next turn.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { SkillEntry, SkillSnapshot } from './types.js';

export type SkillActivation = {
  skill: string;
  args: string;
};

const SKILL_LINE = /^\s*SKILL:\s*(\S+)(?:[ \t]+([^\n]*))?\s*$/;

/** Build the agent system prompt: snapshot + activation protocol (only if eligible skills exist). */
export function buildAgentSystemPrompt(snapshot: SkillSnapshot): string {
  const eligible = snapshot.skills.filter(s => !s.policy.disableModelInvocation);
  let prompt = snapshot.prompt;
  if (eligible.length > 0) {
    prompt += '\n\n## Skill Activation\n\n' +
      'To activate a skill for your next turn, end your reply with a line:\n' +
      'SKILL: <navn> [argumenter]\n' +
      'Only skills listed above can be activated.';
  }
  return prompt;
}

/** Parse the (last) SKILL: line from model output. Returns null when absent or not activatable. */
export function parseSkillActivation(
  text: string,
  skills?: SkillEntry[],
): SkillActivation | null {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = SKILL_LINE.exec(lines[i]);
    if (!m) continue;
    const name = m[1];
    const args = (m[2] ?? '').trim();
    if (skills) {
      const entry = skills.find(s => s.name === name);
      if (!entry || entry.policy.disableModelInvocation) return null;
    }
    return { skill: name, args };
  }
  return null;
}

/** Read a reference file from the skill baseDir. Rejects traversal outside baseDir. */
export async function resolveSkillReference(
  skill: SkillEntry,
  ref: string,
): Promise<string | null> {
  const base = path.resolve(skill.baseDir);
  const target = path.resolve(base, ref);
  if (target !== base && !target.startsWith(base + path.sep)) return null;
  try {
    return await fs.promises.readFile(target, 'utf8');
  } catch {
    return null;
  }
}

export type AgentTurnInput = {
  snapshot: SkillSnapshot;
  reply: string;
};

export type AgentTurnOutput = {
  reply: string;
  activation: SkillActivation | null;
};

/** Run one agent turn: return the reply plus any skill activation it contains. */
export async function runAgentTurn(input: AgentTurnInput): Promise<AgentTurnOutput> {
  const activation = parseSkillActivation(input.reply, input.snapshot.skills);
  return { reply: input.reply, activation };
}


// ── Turn loop (WP-C4): both activation paths, one mechanism ──

export type ChatMessage = { role: string; content: string };

export type SkillTurnInput = {
  snapshot: SkillSnapshot;
  userTask: string;
  history?: ChatMessage[];
  callLLM: (messages: ChatMessage[]) => Promise<string>;
  maxTurns?: number;
  explicitInvocation?: SkillActivation | null;
};

export type SkillTurnOutput = {
  reply: string;
  activation: SkillActivation | null;
};

function skillInjectionMessage(entry: SkillEntry, activation: SkillActivation, userTask: string): string {
  return (
    entry.content +
    '\n\n---\nSkill: ' + entry.name +
    (activation.args ? '\nArguments: ' + activation.args : '') +
    '\nOriginal task: ' + userTask +
    '\n\nFollow the skill instructions above to complete the original task.'
  );
}

async function listReferenceFiles(entry: SkillEntry): Promise<string[]> {
  try {
    const dirents = await fs.promises.readdir(entry.baseDir, { withFileTypes: true });
    return dirents.filter(d => d.isFile()).map(d => d.name).sort();
  } catch {
    return [];
  }
}

async function buildTurnSystemPrompt(snapshot: SkillSnapshot): Promise<string> {
  let prompt = buildAgentSystemPrompt(snapshot);
  const eligible = snapshot.skills.filter(s => !s.policy.disableModelInvocation);
  const sections: string[] = [];
  for (const s of eligible) {
    const refs = await listReferenceFiles(s);
    if (refs.length > 0) {
      sections.push(
        'Reference files for ' + s.name + ' (read via controlled access inside the skill directory):\n' +
        refs.map(r => '- ' + r).join('\n')
      );
    }
  }
  if (sections.length > 0) {
    prompt += '\n\n## Skill Reference Files\n\n' + sections.join('\n\n');
  }
  return prompt;
}

/**
 * Build the system prompt for heartbeat turns: the same skill snapshot as
 * interactive turns, wrapped in a proactive-assistant role so the model knows
 * it is answering an autonomous heartbeat tick, not a user chat message.
 */
export async function buildHeartbeatSystemPrompt(snapshot: SkillSnapshot): Promise<string> {
  const base = await buildTurnSystemPrompt(snapshot);
  return (
    'You are a proactive assistant running an autonomous heartbeat tick. ' +
    'If nothing requires urgent attention, reply with exactly: HEARTBEAT_OK\n\n' +
    base
  );
}


/**
 * Run a full skill turn. Two activation paths, one mechanism:
 * - model-driven: the model emits "SKILL: <name> [args]"; content is injected and the turn continues
 * - explicit: user /skill invocation injects content before the first LLM call
 * The loop stops when a reply has no activation, or after maxTurns LLM calls.
 */
export async function runSkillTurn(input: SkillTurnInput): Promise<SkillTurnOutput> {
  const maxTurns = Math.max(1, input.maxTurns ?? 3);
  const history = input.history ?? [];
  const system = await buildTurnSystemPrompt(input.snapshot);
  const messages: ChatMessage[] = [
    { role: 'system', content: system },
    ...history,
    { role: 'user', content: input.userTask },
  ];

  let lastActivation: SkillActivation | null = null;

  // Path 2: explicit user invocation — inject before the first LLM call.
  const inv = input.explicitInvocation;
  if (inv) {
    const entry = input.snapshot.skills.find(s => s.name === inv.skill);
    if (entry) {
      lastActivation = inv;
      messages.push({ role: 'user', content: skillInjectionMessage(entry, inv, input.userTask) });
    }
  }

  let reply = '';
  let turns = 0;
  for (;;) {
    reply = await input.callLLM(messages);
    turns++;
    const activation = parseSkillActivation(reply, input.snapshot.skills);
    if (!activation) break;
    lastActivation = activation;
    if (turns >= maxTurns) break; // loop limit: return last reply as-is
    const entry = input.snapshot.skills.find(s => s.name === activation.skill);
    if (!entry) break; // unknown skill: ignore, reply stands
    // Path 1: model-driven — inject skill content and continue the turn.
    messages.push({ role: 'assistant', content: reply });
    messages.push({ role: 'user', content: skillInjectionMessage(entry, activation, input.userTask) });
  }

  return { reply, activation: lastActivation };
}
