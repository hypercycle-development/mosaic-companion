/**
 * What `tools:execute` believes about who is calling it. Run with:
 *
 *   npx esbuild tests/grants/tool-turn-context.test.ts --bundle --platform=node \
 *     --alias:electron=./tests/stubs/electron.ts \
 *     --outfile=dist/tool-turn-context.test.cjs && node dist/tool-turn-context.test.cjs
 *
 * Three things have to hold or the field is decoration. A `resolvedAgentId`
 * arriving from the renderer must never survive, because the whole point of
 * the field is that a grant decision can read it instead of `agentId`. A
 * handle that does not resolve must refuse the call rather than fall through
 * to the unattributed path, or presenting a dead handle would be a way to buy
 * anonymity. And a call with no handle at all must still work exactly as it
 * did, because every existing caller is one.
 *
 * The cases run through the registered handler, not just the helper, so the
 * sender binding is exercised the way the real path exercises it.
 */

import assert from "assert";
import { invokeIpc, resetIpcMain } from "../stubs/electron";
import { ToolRegistry, resolveExecutionContext } from "../../electron/integrations/tools/registry";
import { openTurn, resetTurnsForTest } from "../../electron/turns";
import type { ExecutionContext, ToolModule, ToolResult } from "../../electron/integrations/tools/types";

const RENDERER = 11;
const OTHER_RENDERER = 12;

/** Last context the echo tool was handed, so a case can assert on it. */
let seen: ExecutionContext | undefined;

function echoModule(): ToolModule {
  return {
    name: "probe",
    displayName: "Probe",
    tools: [
      {
        name: "echo",
        description: "Records the execution context it was called with",
        handler: async (_args, context): Promise<ToolResult> => {
          seen = context;
          return { success: true, data: "ok" };
        },
      },
    ],
    getSystemPrompt: () => "",
    actionPatterns: [],
  };
}

interface ExecuteResult {
  success: boolean;
  data?: unknown;
  error?: string;
}

/** Fresh registry with its handlers captured by the ipcMain stub. */
async function freshRegistry(): Promise<void> {
  resetIpcMain();
  resetTurnsForTest();
  seen = undefined;
  const registry = new ToolRegistry();
  registry.register(echoModule());
  await registry.initializeAll();
}

function execute(
  senderId: number,
  context?: ExecutionContext,
): Promise<ExecuteResult> {
  return invokeIpc("tools:execute", senderId, "probe:echo", {}, context) as Promise<ExecuteResult>;
}

let passed = 0;
const pending: Array<() => Promise<void>> = [];

function check(name: string, fn: () => Promise<void>): void {
  pending.push(async () => {
    try {
      await freshRegistry();
      await fn();
      passed += 1;
      console.log(`  ok  ${name}`);
    } catch (error) {
      console.error(`  FAIL ${name}`);
      console.error(`       ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  });
}

check("a resolved handle names the agent, and agentId is left alone", async () => {
  const handle = openTurn("agent-real", RENDERER);
  const result = await execute(RENDERER, { agentId: "agent-claimed", turnHandle: handle });
  assert.strictEqual(result.success, true);
  assert.strictEqual(seen?.resolvedAgentId, "agent-real");
  assert.strictEqual(seen?.agentId, "agent-claimed", "the claim is preserved, just not trusted");
  assert.ok(seen?.turnId, "a resolved turn carries a label");
});

check("no live handle reaches the tool handler", async () => {
  const handle = openTurn("agent-real", RENDERER);
  await execute(RENDERER, { turnHandle: handle });
  assert.notStrictEqual(seen?.turnId, handle, "the label must not be the handle");
  assert.strictEqual(seen?.turnHandle, undefined, "nor is the handle passed alongside it");
});

check("a renderer-supplied resolvedAgentId does not survive, with no handle", async () => {
  const result = await execute(RENDERER, {
    agentId: "agent-a",
    resolvedAgentId: "agent-forged",
    turnId: "forged-turn",
  });
  assert.strictEqual(result.success, true, "no handle is not an error");
  assert.strictEqual(seen?.resolvedAgentId, undefined);
  assert.strictEqual(seen?.turnId, undefined);
  assert.strictEqual(seen?.agentId, "agent-a");
});

check("a renderer-supplied resolvedAgentId is overwritten by the turn's own", async () => {
  const handle = openTurn("agent-real", RENDERER);
  await execute(RENDERER, { turnHandle: handle, resolvedAgentId: "agent-forged" });
  assert.strictEqual(seen?.resolvedAgentId, "agent-real");
});

check("an unknown handle refuses the call instead of running it unattributed", async () => {
  const result = await execute(RENDERER, { agentId: "agent-a", turnHandle: "t_nope" });
  assert.strictEqual(result.success, false);
  assert.strictEqual(seen, undefined, "the tool never ran");
});

check("another renderer's handle refuses the call", async () => {
  const handle = openTurn("agent-real", OTHER_RENDERER);
  const result = await execute(RENDERER, { turnHandle: handle });
  assert.strictEqual(result.success, false);
  assert.strictEqual(seen, undefined);
});

check("a refusal does not read as a missing module", async () => {
  const result = await execute(RENDERER, { turnHandle: "t_nope" });
  assert.ok(
    !result.error?.includes("not found"),
    "ActionParser retries 'not found' errors against MCP — a refusal must not trigger that",
  );
});

check("no context at all still executes", async () => {
  const result = await execute(RENDERER);
  assert.strictEqual(result.success, true);
  assert.strictEqual(seen, undefined, "undefined context is passed through as undefined");
});

check("an absent-but-present handle counts as absent", async () => {
  // A renderer that spreads an optional variable sends the key with no value.
  for (const turnHandle of [undefined, null]) {
    const result = await execute(RENDERER, { agentId: "agent-a", turnHandle } as ExecutionContext);
    assert.strictEqual(result.success, true, `turnHandle: ${String(turnHandle)}`);
    assert.strictEqual(seen?.resolvedAgentId, undefined);
  }
});

check("a non-string handle is refused, not coerced", async () => {
  for (const turnHandle of [42, {}, []] as unknown[]) {
    const result = await execute(RENDERER, { turnHandle } as ExecutionContext);
    assert.strictEqual(result.success, false, `turnHandle: ${JSON.stringify(turnHandle)}`);
  }
});

check("the helper refuses without needing the handler", async () => {
  resetTurnsForTest();
  const handle = openTurn("agent-real", RENDERER);
  const refused = resolveExecutionContext({ turnHandle: handle }, OTHER_RENDERER);
  assert.strictEqual(refused.ok, false);
  const allowed = resolveExecutionContext({ turnHandle: handle }, RENDERER);
  assert.strictEqual(allowed.ok, true);
});

async function main(): Promise<void> {
  console.log("\ntool-call turn context");
  for (const run of pending) await run();
  console.log(`\n${passed} checks passed`);
}

main();
