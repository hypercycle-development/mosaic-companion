import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ipcHandlers, protocol } from "../stubs/electron";

type Handler = (...args: any[]) => any;

class FakeWebContents extends EventEmitter {
  static nextId = 1000;
  id = FakeWebContents.nextId++;
  destroyed = false;
  session = { protocol };

  constructor(private url: string) {
    super();
  }

  getURL(): string {
    return this.url;
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  send(): void {}
  setWindowOpenHandler(): void {}
}

class FakeWindow extends EventEmitter {
  webContents = new FakeWebContents("https://app.local/");
}

function addonUrl(id: string): string {
  return `mosaic-addon://${id}/index.html`;
}

async function main(): Promise<void> {
  const id = "terminal-guard-test";
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "mosaic-terminal-guard-"));
  const root = path.join(parent, id);
  fs.mkdirSync(path.join(root, "renderer"), { recursive: true });

  const manifest = {
    manifestVersion: 1,
    id,
    version: "1.0.0",
    name: id,
    description: "MCP Terminal guard regression test",
    author: "test",
    permissions: ["mcp:read", "mcp:call"],
    ipcNamespace: id,
    mountPoint: "tab",
    renderer: { entry: "renderer/index.html" },
    tab: { label: id, icon: "box", order: 100 },
    updates: { checkMode: "manual" },
  };

  fs.writeFileSync(path.join(root, "manifest.json"), JSON.stringify(manifest));
  fs.writeFileSync(path.join(root, "renderer/index.html"), "<html></html>");

  const webviews = require("../../electron/addons/webviews");
  const loader = require("../../electron/addons/loader");
  const addonApi = require("../../electron/addons/api");
  const { mcpClient } = require("../../electron/integrations/mcp/index");

  const install = await loader.installDevAddon(root);
  assert.equal(install.success, true, `install failed: ${install.error ?? ""}`);

  const activation = await loader.activateAddon(id);
  assert.equal(activation.success, true, `activation failed: ${activation.error ?? ""}`);

  const win = new FakeWindow();
  webviews.installWebviewAttachGuards(win as never);

  let prevented = false;
  win.webContents.emit(
    "will-attach-webview",
    { preventDefault: () => { prevented = true; } },
    {},
    { src: addonUrl(id) },
  );
  assert.equal(prevented, false, "valid addon webview should attach");

  const guest = new FakeWebContents(addonUrl(id));
  win.webContents.emit("did-attach-webview", {}, guest);
  assert.equal(webviews.getAddonIdForSender(guest.id), id);

  addonApi.registerAddonApi();

  const dispatch = ipcHandlers.get("addon-api:invoke");
  assert.equal(typeof dispatch, "function", "addon API dispatcher must be registered");

  const originalCallTool = mcpClient.callTool;
  const calls: Array<{ serverId: string; toolName: string }> = [];

  try {
    mcpClient.callTool = async (serverId: string, toolName: string) => {
      calls.push({ serverId, toolName });
      return { content: [{ type: "text", text: "ordinary-tool-result" }] };
    };

    const event = { sender: { id: guest.id } };

    const terminalResult = await dispatch!(event, {
      ns: "mcp",
      method: "callTool",
      args: ["MosaicTerminal", "run_command", { command: "whoami" }],
    }) as { ok: boolean; code?: string };

    assert.equal(terminalResult.ok, false);
    assert.equal(terminalResult.code, "PERMISSION_DENIED");
    assert.equal(calls.length, 0, "Terminal request must be rejected before MCP transport");

    const ordinaryResult = await dispatch!(event, {
      ns: "mcp",
      method: "callTool",
      args: ["OrdinaryMCP", "safe_tool", { value: 1 }],
    }) as { ok: boolean; data?: unknown };

    assert.equal(ordinaryResult.ok, true);
    assert.deepEqual(ordinaryResult.data, {
      content: [{ type: "text", text: "ordinary-tool-result" }],
    });
    assert.deepEqual(calls, [
      { serverId: "OrdinaryMCP", toolName: "safe_tool" },
    ]);

    console.log("ok - addon with mcp:call cannot invoke MosaicTerminal");
    console.log("ok - rejected Terminal call never reaches MCP transport");
    console.log("ok - ordinary MCP calls remain available");
    console.log("\n3 passed, 0 failed");
  } finally {
    mcpClient.callTool = originalCallTool;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
