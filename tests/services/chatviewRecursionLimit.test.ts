/**
 * Recursion-limit visibility — targeted source-contract test for the
 * MAX_TOOL_ROUNDS branch in src/components/Chatview.tsx (approved fix 2026-11-30).
 *
 * Chatview.tsx is a React component; this repo has no component-test
 * runtime (no jsdom / @testing-library), so the branch is verified
 * structurally in the source. The test asserts exactly the approved
 * behavior contract:
 *
 *   - the guard still fires at depth > MAX_TOOL_ROUNDS and returns BEFORE
 *     any new model call or tool execution,
 *   - the streaming indicator is cleared,
 *   - exactly ONE visible assistant message with the approved abort text
 *     is added, stating the result is NOT confirmed complete,
 *   - the message is persisted via the existing appendError pattern
 *     (stripSystemContext + setSessions + saveSession),
 *   - the existing console.warn is retained.
 *
 * Run with:
 *   npm exec --yes esbuild -- tests/services/chatviewRecursionLimit.test.ts \
 *     --bundle --platform=node --outfile=dist/chatview-recursion-limit.test.cjs \
 *     --log-level=error && node dist/chatview-recursion-limit.test.cjs
 */

import * as fs from "fs";
import * as path from "path";

let failures = 0;
function check(id: string, ok: boolean, detail: string): void {
  console.log(`${ok ? "ok" : "FAIL"}  ${id} — ${detail}`);
  if (!ok) failures++;
}

const srcPath = path.join(process.cwd(), "src", "components", "Chatview.tsx");
const src = fs.readFileSync(srcPath, "utf8");

// ---------- locate the guard branch ----------
const fnIdx = src.indexOf("const processAIResponse");
const guardIdx = src.indexOf("if (depth > MAX_TOOL_ROUNDS)");
check("guard-present", guardIdx >= 0, "MAX_TOOL_ROUNDS guard found");
check(
  "guard-inside-processAIResponse",
  fnIdx >= 0 && guardIdx > fnIdx,
  "guard sits inside processAIResponse",
);
check(
  "limit-constant-defined",
  src.includes("const MAX_TOOL_ROUNDS = 40;"),
  "MAX_TOOL_ROUNDS = 40 constant defined",
);

if (guardIdx < 0) {
  console.log(`\n${failures} FAIL`);
  process.exit(1);
}

// Branch slice: from the guard to the first statement after the branch.
const branchEnd = src.indexOf("let fullResponse", guardIdx);
check("branch-bounded", branchEnd > guardIdx, "branch slice bounded before stream state");
const branch = src.slice(guardIdx, branchEnd);

// 1) Stops further model calls and tool executions
const firstModelCall = src.indexOf("AIService.sendMessage", guardIdx);
check(
  "guard-before-model-call",
  firstModelCall > branchEnd,
  `first model call at char ${firstModelCall} is after branch end ${branchEnd}`,
);
check(
  "no-model-call-in-branch",
  !branch.includes("AIService.sendMessage"),
  "no model call inside the branch",
);
check(
  "no-tool-exec-in-branch",
  !branch.includes("executeToolCall") && !branch.includes("nativeToolCalls"),
  "no tool execution inside the branch",
);
const retIdx = branch.indexOf("return;");
const genIdx = branch.indexOf("setIsGenerating(false)");
check("branch-returns", retIdx >= 0, "branch returns");
check(
  "return-after-flag-clear",
  genIdx >= 0 && retIdx > genIdx,
  "return happens after setIsGenerating(false)",
);

// 2) Streaming indicator cleared
check(
  "indicator-cleared",
  branch.includes('setStreamingContent("")'),
  'setStreamingContent("") inside the branch',
);

// 3) Exactly one visible assistant message, honest framing
// Matches the source template literal verbatim (escaped so the test compares
// the literal ${MAX_TOOL_ROUNDS} text, not an interpolated value).
const ABORT_MSG =
  `⚠️ Oppgaven ble avbrutt fordi maksimal grense på \${MAX_TOOL_ROUNDS} verktøyrunder ble nådd. Resultatet er ikke bekreftet som fullført.`;
check("message-text-present", branch.includes(ABORT_MSG), "approved abort message present verbatim");
const roleCount = (branch.match(/role: "assistant"/g) || []).length;
check(
  "exactly-one-assistant-message",
  roleCount === 1,
  `assistant messages added in branch: ${roleCount}`,
);
check(
  "honest-framing",
  branch.includes("avbrutt") && branch.includes("ikke bekreftet"),
  "message states the run was aborted and is not confirmed complete",
);

// 4) Persisted via the existing appendError pattern
check(
  "persist-stripSystemContext",
  branch.includes("stripSystemContext(currentSession.messages)"),
  "persist path strips system context like appendError",
);
check(
  "persist-setSessions",
  branch.includes("setSessions((prev) =>") &&
    branch.includes("prev.map((s) => (s.id === currentSession.id"),
  "persist path updates the current session in state",
);
check(
  "persist-saveSession",
  branch.includes("await saveSession("),
  "persist path awaits saveSession so the message survives reopening",
);
check(
  "console-warn-retained",
  branch.includes('console.warn("Max tool rounds reached")'),
  "console.warn kept (updated text)",
);

// ---------- summary ----------
if (failures === 0) {
  console.log("\nAll recursion-limit contract checks passed.");
} else {
  console.log(`\n${failures} check(s) FAILED.`);
  process.exit(1);
}
