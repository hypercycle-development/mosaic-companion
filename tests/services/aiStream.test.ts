/**
 * AIService.handleStream — WP3 contract tests. Run with:
 *
 *   npm run test:aistream
 *
 * handleStream is private, so these tests drive it through the public entry
 * point sendToOpenAI with a stubbed global fetch that returns a real
 * ReadableStream of SSE bytes. What is under test is the streaming contract
 * itself: chunk-boundary splitting, tool-call accumulation, finish_reason
 * propagation, reasoning_content isolation, and the truncation guard.
 */

import assert from "assert";
import { AIService } from "../../src/services/AIService";
import type { ChatMessage } from "../../src/types/ai";

const checks: [string, () => Promise<void> | void][] = [];
function check(name: string, fn: () => Promise<void> | void): void {
  checks.push([name, fn]);
}

const encoder = new TextEncoder();

/** Build a ReadableStream<Uint8Array> that emits the given string chunks. */
function sseBody(chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

interface Recorded {
  tokens: string[];
  toolCalls: { id: string; name: string; arguments: string }[] | null;
  finishReason: string | undefined;
  completeText: string | undefined;
  errors: Error[];
}

function record(): Recorded {
  return { tokens: [], toolCalls: null, finishReason: undefined, completeText: undefined, errors: [] };
}

/** Stub global fetch to answer with the given SSE chunks. Returns restore fn. */
function stubFetch(chunks: string[]): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    ({
      ok: true,
      body: sseBody(chunks),
      headers: { get: () => "text/event-stream" },
    }) as unknown as Response) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

const config = {
  provider: "openai" as const,
  baseUrl: "https://mock.local",
  apiKey: "test-key",
  model: "test-model",
  maxTokens: 100,
  temperature: 0.2,
};

const messages: ChatMessage[] = [{ role: "user", content: "hi" }];

function dataLine(json: unknown): string {
  return `data: ${JSON.stringify(json)}\n\n`;
}

function textChunk(text: string, finish: string | null = null): string {
  return dataLine({ choices: [{ delta: { content: text }, finish_reason: finish }] });
}

async function run(chunks: string[], rec: Recorded): Promise<string> {
  const restore = stubFetch(chunks);
  try {
    return await AIService.sendToOpenAI(config, messages, {
      onToken: (t) => rec.tokens.push(t),
      onComplete: (full, finishReason) => {
        rec.completeText = full;
        rec.finishReason = finishReason;
      },
      onError: (e) => rec.errors.push(e),
      onToolCalls: (tcs) => {
        rec.toolCalls = tcs;
      },
    });
  } finally {
    restore();
  }
}

check("plain text across chunk boundaries (split mid-JSON, mid-line)", async () => {
  const rec = record();
  // One SSE event deliberately split across three network chunks.
  const full = "data: " + JSON.stringify({ choices: [{ delta: { content: "Hello world" } }] }) + "\n\n";
  const cut1 = full.slice(0, 12);
  const cut2 = full.slice(12, 40);
  const rest = full.slice(40);
  const out = await run([cut1, cut2, rest, textChunk("!", "stop"), "data: [DONE]\n\n"], rec);
  assert.equal(out, "Hello world!");
  assert.equal(rec.completeText, "Hello world!");
  assert.equal(rec.finishReason, "stop");
  assert.equal(rec.tokens.join(""), "Hello world!");
  assert.equal(rec.toolCalls, null);
});

check("tool-call deltas accumulate across chunks (id, split name, split args)", async () => {
  const rec = record();
  const out = await run(
    [
      dataLine({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "va", arguments: "" } }] } }] }),
      dataLine({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "ult", arguments: "{\"a\":" } }] } }] }),
      dataLine({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "1}" } }] } }] }),
      dataLine({ choices: [{ delta: { content: "" }, finish_reason: "tool_calls" }] }),
      "data: [DONE]\n\n",
    ],
    rec,
  );
  assert.equal(out, "");
  assert.deepEqual(rec.toolCalls, [{ id: "call_1", name: "vault", arguments: '{"a":1}' }]);
  assert.equal(rec.finishReason, "tool_calls");
});

check("finish_reason=length suppresses tool execution but completes the stream", async () => {
  const rec = record();
  await run(
    [
      dataLine({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_x", function: { name: "t", arguments: "{\"partial" } }] } }] }),
      dataLine({ choices: [{ delta: {}, finish_reason: "length" }] }),
      "data: [DONE]\n\n",
    ],
    rec,
  );
  assert.equal(rec.toolCalls, null, "onToolCalls must not fire on truncated stream");
  assert.equal(rec.finishReason, "length");
});

check("reasoning_content never becomes user-visible text", async () => {
  const rec = record();
  const out = await run(
    [
      dataLine({ choices: [{ delta: { reasoning_content: "secret chain of thought" } }] }),
      dataLine({ choices: [{ delta: { content: "visible" } }] }),
      dataLine({ choices: [{ delta: {}, finish_reason: "stop" }] }),
      "data: [DONE]\n\n",
    ],
    rec,
  );
  assert.equal(out, "visible");
  assert.deepEqual(rec.tokens, ["visible"]);
});

check("incomplete tool call (missing id) throws and calls onError", async () => {
  const rec = record();
  let threw = false;
  try {
    await run(
      [
        dataLine({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "t", arguments: "{}" } }] } }] }),
        "data: [DONE]\n\n",
      ],
      rec,
    );
  } catch {
    threw = true;
  }
  assert.equal(threw, true, "handleStream must reject on incomplete tool call");
  assert.equal(rec.errors.length, 1);
});

check("CRLF line endings are handled", async () => {
  const rec = record();
  const out = await run(
    ["data: " + JSON.stringify({ choices: [{ delta: { content: "win" } }] }) + "\r\n\r\n",
     "data: " + JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] }) + "\r\n\r\n"],
    rec,
  );
  assert.equal(out, "win");
  assert.equal(rec.finishReason, "stop");
});

check("non-JSON data lines are ignored without failing the stream", async () => {
  const rec = record();
  const out = await run(
    ["data: not-json\n\n", textChunk("ok", "stop"), "data: [DONE]\n\n"],
    rec,
  );
  assert.equal(out, "ok");
  assert.equal(rec.errors.length, 0);
});

async function main(): Promise<void> {
  let passed = 0;
  for (const [name, fn] of checks) {
    try {
      await fn();
      passed += 1;
      console.log(`  ok  ${name}`);
    } catch (error) {
      console.error(`  FAIL ${name}`);
      console.error(`       ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  }
  console.log(`\naiStream: ${passed}/${checks.length} passed${process.exitCode ? ", with failures" : ""}`);
}

void main();
