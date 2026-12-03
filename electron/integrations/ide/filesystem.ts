import { app, ipcMain, dialog, BrowserWindow, IpcMainInvokeEvent } from "electron";
import fs from "fs";
import path from "path";
import { getIdeAccess, setIdeAccess } from "../../settings";
import { ideRefusal } from "./boundary";

export interface DirEntry {
  name: string;
  type: "file" | "directory" | "symlink";
  size: number;
  modifiedMs: number;
}

const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico", ".webp", ".svg",
  ".mp3", ".mp4", ".wav", ".ogg", ".webm", ".avi",
  ".zip", ".tar", ".gz", ".bz2", ".7z", ".rar",
  ".pdf", ".doc", ".docx", ".xls", ".xlsx",
  ".exe", ".dll", ".so", ".dylib", ".wasm",
  ".ttf", ".otf", ".woff", ".woff2",
  ".sqlite", ".db",
]);

const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5 MB

/**
 * Which arguments of each channel are paths.
 *
 * Declared rather than inferred, because `write-file` takes a path and then a
 * file's contents, and treating every string as a path would resolve a
 * document against the filesystem. Any channel added here without an entry
 * refuses outright — the failure of omission should be a closed door rather
 * than an open one.
 */
const PATH_ARGUMENTS: Record<string, number[]> = {
  "ide:fs:read-dir": [0],
  "ide:fs:read-file": [0],
  "ide:fs:write-file": [0],
  "ide:fs:create-file": [0],
  "ide:fs:create-dir": [0],
  "ide:fs:delete": [0],
  "ide:fs:rename": [0, 1],
  "ide:fs:stat": [0],
  "ide:fs:open-folder": [],
};

/**
 * Register a handler with the boundary in front of it.
 *
 * One place, rather than a check inside each of the nine: a guard that has to
 * be remembered per handler is a guard that is eventually forgotten, and the
 * handler it is forgotten in is indistinguishable from the others until
 * somebody looks.
 */
function guarded(
  channel: string,
  handler: (event: IpcMainInvokeEvent, ...args: never[]) => unknown,
): void {
  ipcMain.handle(channel, async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    const positions = PATH_ARGUMENTS[channel];
    if (!positions) return { success: false, error: "That operation is not available." };

    const level = getIdeAccess();
    for (const position of positions) {
      const requested = args[position];
      if (typeof requested !== "string" || requested.length === 0) {
        return { success: false, error: "A path is required." };
      }
      const refused = ideRefusal(requested, level);
      if (refused) {
        // Said plainly, unlike the mediator's one fixed sentence: this answers
        // the person who typed the path, who knows what is there already and
        // needs to know which rule stopped them and what changes it.
        return {
          success: false,
          error: `The editor cannot open that: ${refused}. Change what the editor may reach in Configuration.`,
        };
      }
    }
    return (handler as (event: IpcMainInvokeEvent, ...rest: unknown[]) => unknown)(event, ...args);
  });
}

export function registerFilesystemHandlers(): void {
  ipcMain.handle("ide:access:get", () => ({
    level: getIdeAccess(),
    // Whether the operating system has assistive technology running. It
    // changes what lowering this costs: a screen reader reads what the editor
    // shows, so opening a credential file sends it somewhere the app has no
    // say over. Reported, never used to refuse — that would be deciding for
    // the user on the basis of how they use their computer.
    assistiveTechnology: app.isAccessibilitySupportEnabled(),
  }));

  ipcMain.handle("ide:access:set", (_e: IpcMainInvokeEvent, level: unknown) => setIdeAccess(level));

  guarded(
    "ide:fs:read-dir",
    async (_e: IpcMainInvokeEvent, dirPath: string): Promise<{ success: boolean; entries?: DirEntry[]; error?: string }> => {
      try {
        const entries = fs.readdirSync(dirPath, { withFileTypes: true });
        const result: DirEntry[] = [];
        for (const entry of entries) {
          if (entry.name.startsWith(".")) continue; // skip hidden by default
          const fullPath = path.join(dirPath, entry.name);
          try {
            const stat = fs.statSync(fullPath);
            result.push({
              name: entry.name,
              type: entry.isDirectory() ? "directory" : entry.isSymbolicLink() ? "symlink" : "file",
              size: stat.size,
              modifiedMs: stat.mtimeMs,
            });
          } catch {
            // skip inaccessible entries
          }
        }
        result.sort((a, b) => {
          if (a.type === "directory" && b.type !== "directory") return -1;
          if (a.type !== "directory" && b.type === "directory") return 1;
          return a.name.localeCompare(b.name);
        });
        return { success: true, entries: result };
      } catch (err: any) {
        return { success: false, error: err?.message ?? "Failed to read directory" };
      }
    },
  );

  guarded(
    "ide:fs:read-file",
    async (_e: IpcMainInvokeEvent, filePath: string): Promise<{ success: boolean; content?: string; isBinary?: boolean; error?: string }> => {
      try {
        const ext = path.extname(filePath).toLowerCase();
        if (BINARY_EXTENSIONS.has(ext)) {
          return { success: true, content: "", isBinary: true };
        }
        const stat = fs.statSync(filePath);
        if (stat.size > MAX_FILE_SIZE) {
          return { success: false, error: `File too large (${(stat.size / 1024 / 1024).toFixed(1)} MB, max ${MAX_FILE_SIZE / 1024 / 1024} MB)` };
        }
        const content = fs.readFileSync(filePath, "utf8");
        return { success: true, content };
      } catch (err: any) {
        return { success: false, error: err?.message ?? "Failed to read file" };
      }
    },
  );

  guarded(
    "ide:fs:write-file",
    async (_e: IpcMainInvokeEvent, filePath: string, content: string): Promise<{ success: boolean; error?: string }> => {
      try {
        fs.writeFileSync(filePath, content, "utf8");
        return { success: true };
      } catch (err: any) {
        return { success: false, error: err?.message ?? "Failed to write file" };
      }
    },
  );

  guarded(
    "ide:fs:create-file",
    async (_e: IpcMainInvokeEvent, filePath: string, content?: string): Promise<{ success: boolean; error?: string }> => {
      try {
        if (fs.existsSync(filePath)) {
          return { success: false, error: "File already exists" };
        }
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, content ?? "", "utf8");
        return { success: true };
      } catch (err: any) {
        return { success: false, error: err?.message ?? "Failed to create file" };
      }
    },
  );

  guarded(
    "ide:fs:create-dir",
    async (_e: IpcMainInvokeEvent, dirPath: string): Promise<{ success: boolean; error?: string }> => {
      try {
        fs.mkdirSync(dirPath, { recursive: true });
        return { success: true };
      } catch (err: any) {
        return { success: false, error: err?.message ?? "Failed to create directory" };
      }
    },
  );

  guarded(
    "ide:fs:delete",
    async (_e: IpcMainInvokeEvent, targetPath: string): Promise<{ success: boolean; error?: string }> => {
      try {
        const stat = fs.statSync(targetPath);
        if (stat.isDirectory()) {
          fs.rmSync(targetPath, { recursive: true });
        } else {
          fs.unlinkSync(targetPath);
        }
        return { success: true };
      } catch (err: any) {
        return { success: false, error: err?.message ?? "Failed to delete" };
      }
    },
  );

  guarded(
    "ide:fs:rename",
    async (_e: IpcMainInvokeEvent, oldPath: string, newPath: string): Promise<{ success: boolean; error?: string }> => {
      try {
        fs.renameSync(oldPath, newPath);
        return { success: true };
      } catch (err: any) {
        return { success: false, error: err?.message ?? "Failed to rename" };
      }
    },
  );

  guarded(
    "ide:fs:stat",
    async (_e: IpcMainInvokeEvent, targetPath: string): Promise<{ success: boolean; stat?: { size: number; isDirectory: boolean; isFile: boolean; modifiedMs: number }; error?: string }> => {
      try {
        const stat = fs.statSync(targetPath);
        return {
          success: true,
          stat: {
            size: stat.size,
            isDirectory: stat.isDirectory(),
            isFile: stat.isFile(),
            modifiedMs: stat.mtimeMs,
          },
        };
      } catch (err: any) {
        return { success: false, error: err?.message ?? "Failed to stat" };
      }
    },
  );

  guarded(
    "ide:fs:open-folder",
    async (): Promise<{ success: boolean; path?: string; error?: string }> => {
      const wins = BrowserWindow.getAllWindows();
      const result = await dialog.showOpenDialog(wins[0] ?? ({} as any), {
        properties: ["openDirectory"],
        title: "Open Folder",
      });
      if (result.canceled || result.filePaths.length === 0) {
        return { success: false, error: "Cancelled" };
      }
      // Refused here rather than one call later. Every read would be refused
      // anyway, but a folder that opens into an empty tree with no reason
      // given reads as a broken editor; the picker is where the rule can be
      // named. Same shape as the grants picker.
      const chosen = result.filePaths[0];
      const refused = ideRefusal(chosen, getIdeAccess());
      if (refused) {
        return {
          success: false,
          error: `The editor cannot open that folder: ${refused}. Change what the editor may reach in Configuration.`,
        };
      }
      return { success: true, path: chosen };
    },
  );
}
