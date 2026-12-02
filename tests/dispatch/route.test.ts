/**
 * Tool dispatch routing — which dispatcher a call addressed to a server goes
 * to, and the cases where it must go to neither. Run with:
 *
 *   npx esbuild tests/dispatch/route.test.ts --bundle --platform=node \
 *     --outfile=dist/route.test.cjs && node dist/route.test.cjs
 *
 * The case that matters is a built-in module refusing a call for its own
 * reasons: before this, the renderer read any error containing "not found" as
 * "wrong dispatcher" and re-ran the same call — arguments and all — against an
 * MCP server of the same name. So the test to keep is that a refusal is never
 * a routing answer.
 */

import assert from "assert";
import { routeToolCall } from "../../src/services/ActionParser";

let passed = 0;
function check(name: string, fn: () => void): void {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`  FAIL ${name}`);
    console.error(`       ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

const BUILTINS = ["gmail", "web3", "vault", "folders"];
const SERVERS = ["weather", "notion"];

console.log("\ntool dispatch routing");

check("a built-in module name routes to the registry and may not fall back", () => {
  const route = routeToolCall("web3", { builtinModules: BUILTINS, mcpServers: SERVERS });
  assert.strictEqual(route.to, "builtin");
  assert.strictEqual((route as { fallBackToMcp: boolean }).fallBackToMcp, false);
});

check("a connected server name routes to MCP", () => {
  const route = routeToolCall("notion", { builtinModules: BUILTINS, mcpServers: SERVERS });
  assert.strictEqual(route.to, "mcp");
});

check("a name nobody owns is refused, and the refusal enumerates nothing", () => {
  const route = routeToolCall("ghost", { builtinModules: BUILTINS, mcpServers: SERVERS });
  assert.strictEqual(route.to, "none");
  const error = (route as { error: string }).error;
  assert.ok(error.includes("ghost"), "says which name failed");
  // listModules() includes modules the prompt leaves out when they are not
  // available, so naming what is here would tell the model they exist.
  for (const name of [...BUILTINS, ...SERVERS]) {
    assert.ok(!error.includes(name), `the refusal must not name ${name}`);
  }
});

check("a collision routes to the built-in, which is the precedence that held", () => {
  const route = routeToolCall("web3", { builtinModules: BUILTINS, mcpServers: ["web3"] });
  assert.strictEqual(route.to, "builtin");
  assert.strictEqual((route as { fallBackToMcp: boolean }).fallBackToMcp, false);
});

check("an unknown built-in list does not let absence prove anything", () => {
  const route = routeToolCall("web3", { builtinModules: null, mcpServers: SERVERS });
  assert.strictEqual(route.to, "builtin", "the side that could not be asked is the one to try");
  assert.strictEqual((route as { fallBackToMcp: boolean }).fallBackToMcp, true);
});

check("a server named like a built-in is not reached while the registry is unasked", () => {
  // The startup case: mcp:list-servers is registered at module load and
  // tools:list-modules only after every module has initialised. Routing
  // straight to MCP here would redeliver a call the registry was never asked
  // about — the exact thing this change closes.
  const route = routeToolCall("web3", { builtinModules: null, mcpServers: ["web3", "notion"] });
  assert.strictEqual(route.to, "builtin");
  assert.strictEqual(
    (route as { fallBackToMcp: boolean }).fallBackToMcp,
    true,
    "and only the registry's own `reason` may move it on",
  );
});

check("an unknown server list sends an unrecognised name to MCP", () => {
  const route = routeToolCall("weather", { builtinModules: BUILTINS, mcpServers: null });
  assert.strictEqual(route.to, "mcp");
});

check("with neither list readable, the old order runs but may only move on `reason`", () => {
  const route = routeToolCall("web3", { builtinModules: null, mcpServers: null });
  assert.strictEqual(route.to, "builtin");
  assert.strictEqual((route as { fallBackToMcp: boolean }).fallBackToMcp, true);
});

check("an empty list is an answer, not an unknown", () => {
  const route = routeToolCall("weather", { builtinModules: [], mcpServers: SERVERS });
  assert.strictEqual(route.to, "mcp", "empty built-ins must not read as unknown built-ins");
});

console.log(`\n${passed} passed\n`);
