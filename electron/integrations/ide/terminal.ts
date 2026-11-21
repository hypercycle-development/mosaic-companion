import { ipcMain, BrowserWindow, IpcMainInvokeEvent } from "electron";
import os from "os";
import * as ptyModule from "node-pty";

type IPty = ptyModule.IPty;

const terminals = new Map<string, IPty>();
let nextId = 1;
let trustedRendererId: number | null = null;

export function setTerminalAuthorization(rendererId: number): void {
  trustedRendererId = rendererId;
}

function isTrustedRenderer(event: IpcMainInvokeEvent): boolean {
  return (
    trustedRendererId !== null &&
    event.sender.id === trustedRendererId &&
    event.senderFrame !== null &&
    event.senderFrame === event.sender.mainFrame
  );
}
function getMainWindow(): BrowserWindow | null {
  const wins = BrowserWindow.getAllWindows();
  return wins.length > 0 ? wins[0] : null;
}

function getDefaultShell(): string {
  if (process.platform === "win32") {
    return process.env.COMSPEC || "powershell.exe";
  }
  return process.env.SHELL || "/bin/bash";
}

export function registerTerminalHandlers(): void {
  ipcMain.handle(
    "ide:pty:create",
    async (event: IpcMainInvokeEvent, cwd: string): Promise<{ success: boolean; id?: string; error?: string }> => {
      if (!isTrustedRenderer(event)) {
        return { success: false, error: "FORBIDDEN: Untrusted renderer" };
      }
      try {
        const id = `term-${nextId++}`;
        const shell = getDefaultShell();
        const proc = ptyModule.spawn(shell, process.platform === "win32" ? [] : ["-l", "-i"], {
          name: "xterm-256color",
          cols: 80,
          rows: 24,
          cwd,
          env: (() => {
            // npm_config_prefix (set by Homebrew) conflicts with nvm and prevents
            // it from loading, leaving node off PATH. Strip it so the shell profile
            // can set up the environment cleanly.
            const { npm_config_prefix: _, ...cleanEnv } = process.env;
            return { ...cleanEnv, TERM: "xterm-256color" } as Record<string, string>;
          })(),
        });

        terminals.set(id, proc);

        proc.onData((data: string) => {
          const win = getMainWindow();
          if (win && !win.isDestroyed()) {
            win.webContents.send("ide:pty:data", { id, data });
          }
        });

        proc.onExit(({ exitCode }: { exitCode: number }) => {
          terminals.delete(id);
          const win = getMainWindow();
          if (win && !win.isDestroyed()) {
            win.webContents.send("ide:pty:exit", { id, code: exitCode });
          }
        });

        return { success: true, id };
      } catch (err: any) {
        return { success: false, error: err?.message ?? "Failed to create terminal" };
      }
    },
  );

  ipcMain.handle(
    "ide:pty:write",
    async (event: IpcMainInvokeEvent, id: string, data: string): Promise<{ success: boolean; error?: string }> => {
      if (!isTrustedRenderer(event)) {
        return { success: false, error: "FORBIDDEN: Untrusted renderer" };
      }
      const proc = terminals.get(id);
      if (!proc) return { success: false, error: "Terminal not found" };
      proc.write(data);
      return { success: true };
    },
  );

  ipcMain.handle(
    "ide:pty:resize",
    async (event: IpcMainInvokeEvent, id: string, cols: number, rows: number): Promise<{ success: boolean; error?: string }> => {
      if (!isTrustedRenderer(event)) {
        return { success: false, error: "FORBIDDEN: Untrusted renderer" };
      }
      const proc = terminals.get(id);
      if (!proc) return { success: false, error: "Terminal not found" };
      try {
        proc.resize(cols, rows);
        return { success: true };
      } catch (err: any) {
        return { success: false, error: err?.message ?? "Failed to resize" };
      }
    },
  );

  ipcMain.handle(
    "ide:pty:destroy",
    async (event: IpcMainInvokeEvent, id: string): Promise<{ success: boolean }> => {
      if (!isTrustedRenderer(event)) {
        return { success: false };
      }
      const proc = terminals.get(id);
      if (proc) {
        proc.kill();
        terminals.delete(id);
      }
      return { success: true };
    },
  );
}

export function cleanupTerminals(): void {
  for (const [id, proc] of terminals) {
    try {
      proc.kill();
    } catch {}
  }
  terminals.clear();
}
