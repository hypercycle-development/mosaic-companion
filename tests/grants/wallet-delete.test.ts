/**
 * Who may delete the wallet. Run with:
 *
 *   npx esbuild tests/grants/wallet-delete.test.ts --bundle --platform=node \
 *     --alias:electron=./tests/stubs/electron.ts \
 *     --outfile=dist/wallet-delete.test.cjs && node dist/wallet-delete.test.cjs
 *
 * One branch, and it is worth a test because it is the kind of guard that gets
 * removed by someone tidying up: deleting a wallet is irreversible and may be
 * the loss of real funds, so it is refused to an agent and left to the user.
 */

import assert from "assert";
import { Web3Module } from "../../electron/integrations/tools/modules/web3";
import type { ExecutionContext } from "../../electron/integrations/tools/types";

let passed = 0;
function check(name: string, fn: () => Promise<void>): Promise<void> {
  return fn().then(
    () => {
      passed += 1;
      console.log(`  ok  ${name}`);
    },
    (error: unknown) => {
      console.error(`  FAIL ${name}`);
      console.error(`       ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    },
  );
}

const module_ = new Web3Module();
const deleteWallet = module_.tools.find((t) => t.name === "delete-wallet")!;

console.log("\nwallet deletion");

(async () => {
  await check("an agent is refused", async () => {
    const context: ExecutionContext = { resolvedAgentId: "agent-1", turnId: "abc" };
    const result = await deleteWallet.handler({}, context);
    assert.strictEqual(result.success, false);
    assert.ok(result.error!.includes("not something an agent may do"));
    assert.ok(!result.error!.toLowerCase().includes("not found"), "that wording is retried against MCP");
  });

  await check("a caller's own claim of being an agent is not what decides it", async () => {
    // `agentId` is caller-supplied, so it must neither grant nor refuse. Only
    // the id the main process resolved from a turn does.
    const result = await deleteWallet.handler({}, { agentId: "agent-1" } as ExecutionContext);
    assert.notStrictEqual(
      result.error,
      "Deleting the wallet is not something an agent may do. The user can do it in Web3 settings.",
    );
  });

  await check("the tool says plainly that an agent will be refused", async () => {
    assert.ok(deleteWallet.description.includes("refused"));
    assert.ok(deleteWallet.description.includes("user"));
  });

  console.log(`\n${passed} checks passed`);
})();
