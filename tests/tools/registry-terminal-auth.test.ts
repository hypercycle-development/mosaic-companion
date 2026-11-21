import assert from "node:assert/strict";
import { ToolRegistry } from "../../electron/integrations/tools/registry";
import type { ToolModule } from "../../electron/integrations/tools/types";

async function main(): Promise<void> {
  const registry = new ToolRegistry();
  let terminalCalls = 0;
  let ordinaryCalls = 0;

  const terminal: ToolModule = {
    name: "MosaicTerminal",
    displayName: "Mosaic Terminal",
    tools: [{
      name: "start",
      description: "Test terminal start",
      handler: async () => {
        terminalCalls++;
        return { success: true };
      },
    }],
    getSystemPrompt: () => "",
    actionPatterns: [],
  };

  const ordinary: ToolModule = {
    name: "TestModule",
    displayName: "Test Module",
    tools: [{
      name: "run",
      description: "Test ordinary tool",
      handler: async () => {
        ordinaryCalls++;
        return { success: true };
      },
    }],
    getSystemPrompt: () => "",
    actionPatterns: [],
  };

  registry.register(terminal);
  registry.register(ordinary);

  registry.setAuthorizationPolicy(1, (agentId, moduleName) =>
    agentId === "allowed-agent" && moduleName === "MosaicTerminal"
  );

  const noAgent = await registry.executeTool("MosaicTerminal:start", {});
  assert.equal(noAgent.success, false);
  assert.equal(noAgent.code, "FORBIDDEN");
  assert.equal(terminalCalls, 0);

  const deniedAgent = await registry.executeTool(
    "MosaicTerminal:start",
    {},
    { agentId: "denied-agent" },
  );
  assert.equal(deniedAgent.success, false);
  assert.equal(deniedAgent.code, "FORBIDDEN");
  assert.equal(terminalCalls, 0);

  const allowedAgent = await registry.executeTool(
    "MosaicTerminal:start",
    {},
    { agentId: "allowed-agent" },
  );
  assert.equal(allowedAgent.success, true);
  assert.equal(terminalCalls, 1);

  const ordinaryUser = await registry.executeTool("TestModule:run", {});
  assert.equal(ordinaryUser.success, true);
  assert.equal(ordinaryCalls, 1);

  console.log("PASS: MosaicTerminal authorization and ordinary module compatibility");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
