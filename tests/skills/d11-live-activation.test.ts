/**
 * WP-D11 live activation test — REAL loader → registry → runSkillTurn → REAL MiniMax.
 *
 * Bounded live E2E (approved scope): verifies MODEL-DRIVEN skill activation over
 * the real endpoint, using the same credential path proven in wp2-live-pipeline
 * (keychain -> PBKDF2 -> AES-128-CBC). The user prompt is deliberately neutral:
 * it names no skill, no "/skill", no "SKILL:" — activation must come from the
 * model reading the real system prompt (skill list + activation protocol).
 *
 * Scenarios:
 *  A. Relevant task → model emits SKILL: <name> → real content injected in turn 2.
 *  B. Irrelevant task → model answers directly, no activation, single call.
 *
 * Exit 0 = all checks passed.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';

import {
  loadSkillEntries,
  defaultSkillSources,
} from '../../electron/integrations/mosaicbot/src/main/skills/loader.ts';
import {
  buildEligibilityContext,
  buildSkillSnapshot,
} from '../../electron/integrations/mosaicbot/src/main/skills/registry.ts';
import {
  runSkillTurn,
} from '../../electron/integrations/mosaicbot/src/main/skills/agentTurn.ts';

// ---------- credentials (same path as wp2-live-pipeline.test.ts) ----------

const AGENTS_FILE = path.join(os.homedir(), 'Library/Application Support/Mosaic/Companion/v1/ai-agents.json');
const ENC_PREFIX = 'enc:v1:';
const KEYCHAIN_SERVICE = 'mosaic-companion Safe Storage';
const MODEL = 'MiniMax-M3.1-Flash';

function getKeychainPassphrase(): string | null {
  const attempts = [
    ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-w'],
    ['find-generic-password', '-a', 'mosaic-companion', '-s', KEYCHAIN_SERVICE, '-w'],
    ['find-generic-password', '-a', 'Electron', '-s', KEYCHAIN_SERVICE, '-w'],
  ];
  for (const args of attempts) {
    try {
      const out = execFileSync('security', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const pass = out.trim();
      if (pass) return pass;
    } catch { /* next */ }
  }
  return null;
}

function decryptBlob(blobB64: string, passphrase: string): string {
  const buf = Buffer.from(blobB64, 'base64');
  const version = buf.slice(0, 3).toString('utf8');
  if (!/^v1[01]$/.test(version)) throw new Error('unexpected os_crypt version: ' + JSON.stringify(version));
  const key = crypto.pbkdf2Sync(passphrase, 'saltysalt', 1003, 16, 'sha1');
  const iv = formatIv();
  const d = crypto.createDecipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([d.update(buf.slice(3)), d.final()]).toString('utf8');
}

function formatIv(): Buffer {
  return Buffer.alloc(16, 0x20);
}

function loadMiniMaxCredentials(): { apiKey: string; endpoint: string } {
  const agents = JSON.parse(fs.readFileSync(AGENTS_FILE, 'utf8'));
  const agent = agents.find(
    (a: { name?: string; apiKey?: string }) =>
      (a.name || '').toLowerCase().includes('minimax') && typeof a.apiKey === 'string',
  );
  if (!agent) throw new Error('no minimax agent with apiKey found in ai-agents.json');
  if (!agent.apiKey.startsWith(ENC_PREFIX)) throw Error('agent key is not encrypted');
  const passphrase = getKeychainPassphrase();
  if (!passphrase) throw Error('keychain unavailable');
  const apiKey = decryptBlob(agent.apiKey.slice(ENC_PREFIX.length), passphrase);
  let endpoint: string = agent.baseUrl || agent.endpoint || 'https://api.minimax.io';
  if (!/\/chat\/completions$/.test(endpoint)) endpoint = endpoint.replace(/\/$/, '') + '/v1/chat/completions';
  return { apiKey, endpoint };
}

// ---------- real LLM call (SSE accumulate) ----------

async function callMiniMax(
  creds: { apiKey: string; endpoint: string },
  messages: Array<{ role: string; content: string }>,
): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 90_000);
  try {
    const res = await fetch(creds.endpoint, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + creds.apiKey },
      body: JSON.stringify({ model: MODEL, messages, max_tokens: 512, stream: true }),
    });
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '');
      throw Error('HTTP ' + res.status + ': ' + text.slice(0, 200));
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let content = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line || !line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;
        try {
          const json = JSON.parse(payload);
          const delta = json.choices && json.choices[0] && json.choices[0].delta;
          if (delta && typeof delta.content === 'string') content += delta.content;
        } catch { /* skip malformed chunk */ }
      }
    }
    return content;
  } finally {
    clearTimeout(timer);
  }
}

// ---------- assertions ----------

const FAILURES: string[] = [];
function check(id: string, ok: boolean, detail: string): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id} — ${detail}`);
  if (!ok) FAILURES.push(`${id}: ${detail}`);
}

const SKILL_SHIP = `---
name: e2e-ship
description: Ships the demo when the user asks to ship it.
metadata: '{"OpenMosaic":{"requires":{"bins":[]}}}'
---

E2E-SHIP-MARKER: follow the shipping checklist, then confirm shipment.
`;

async function main() {
  const creds = loadMiniMaxCredentials();
  console.log('== WP-D11 live activation: real pipeline + real ' + MODEL + ' ==');

  // Temp workspace with one real skill
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'd11live-'));
  const wsSkills = path.join(ws, 'skills');
  fs.mkdirSync(path.join(wsSkills, 'e2e-ship'), { recursive: true });
  fs.writeFileSync(path.join(wsSkills, 'e2e-ship', 'SKILL.md'), SKILL_SHIP);

  const entries = await loadSkillEntries(defaultSkillSources(path.join(ws, 'app'), ws));
  const ctx = await buildEligibilityContext([]);
  const snapshot = buildSkillSnapshot(entries, ctx);
  check('snapshot-ready', snapshot.skills.some(s => s.name === 'e2e-ship'),
    'skill loaded and eligible in real snapshot');

  // ── Scenario A: relevant task, neutral phrasing → model-driven activation ──
  {
    const calls: string[][] = [];
    const out = await runSkillTurn({
      snapshot,
      userTask: 'We are ready — please ship the demo today.',
      history: [],
      callLLM: async (messages) => {
        calls.push(messages.map(m => m.role + ':' + String(m.content)));
        return callMiniMax(creds, messages);
      },
      maxTurns: 3,
    });
    const t1 = calls[0] ? calls[0].join('|') : '';
    const t2 = calls[1] ? calls[1].join('|') : '';
    // Artifact dump: full raw messages for post-run analysis (fixture capture).
    const dumpPath = path.join(os.tmpdir(), 'd11-last-run.json');
    fs.writeFileSync(dumpPath, JSON.stringify({ calls }, null, 2));
    console.log('raw dump written: ' + dumpPath);
    check('A.activation', out.activation && out.activation.skill === 'e2e-ship',
      'model activated e2e-ship (got: ' + (out.activation && out.activation.skill) + ')');
    check('A.two-calls', calls.length === 2, 'two LLM calls (got ' + calls.length + ')');
    check('A.turn1-real-prompt', t1.includes('## Available Skills') && t1.includes('e2e-ship'),
      'turn 1 used the real system prompt with skill list');
    check('A.turn2-injection', t2.includes('E2E-SHIP-MARKER'),
      'turn 2 injected real skill content');
    check('A.reply', typeof out.reply === 'string' && out.reply.length > 0,
      'final reply from real model (first 80: ' + out.reply.slice(0, 80).replace(/\n/g, ' ') + ')');
  }

  // ── Scenario B: irrelevant task → no activation, single call ──
  {
    const calls: string[][] = [];
    const out = await runSkillTurn({
      snapshot,
      userTask: 'What is 2 + 2? Answer with just the number.',
      history: [],
      callLLM: async (messages) => {
        calls.push(messages.map(m => m.role + ':' + String(m.content)));
        return callMiniMax(creds, messages);
      },
      maxTurns: 3,
    });
    check('B.no-activation', !out.activation, 'no skill activated (got: ' + (out.activation && out.activation.skill) + ')');
    check('B.single-call', calls.length === 1, 'single LLM call (got ' + calls.length + ')');
    check('B.reply', /4/.test(out.reply), 'model answered the math question');
  }

  console.log('');
  if (FAILURES.length > 0) {
    console.error('FAILED checks: ' + FAILURES.length);
    for (const f of FAILURES) console.error('  - ' + f);
    process.exit(1);
  }
  console.log('ALL CHECKS PASSED');
  process.exit(0);
}

main().catch((err) => {
  console.error('FATAL:', err && err.message ? err.message : err);
  process.exit(1);
});
