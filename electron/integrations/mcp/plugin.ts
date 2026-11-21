/**
 * MCP Plugin Manager
 *
 * Persists named server configurations (plugins) to disk so users
 * can define MCP servers once and connect/disconnect them at will.
 */

import { app } from "electron";
import fs from "fs";
import path from "path";
import crypto from "crypto";

// =============================================================================
// Types
// =============================================================================

/**
 * Well-known plugin roles.
 * A role designates a plugin as the canonical provider for a capability.
 * Only one plugin per role is active at a time; the generic IPC handlers
 * (e.g. os:call) route through whichever plugin holds the role.
 */
export type MCPPluginRole = "os" | string;

export interface MCPPlugin {
  id: string;
  name: string;
  description?: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  apiKey?: string;
  autoConnect?: boolean;
  /** Optional role that grants this plugin elevated routing priority */
  role?: MCPPluginRole;
}

/**
 * Validate untrusted MCP plugin configuration before persistence or connection.
 * Returns null when valid, otherwise a user-readable error.
 */
export function validateMCPPlugin(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return "Plugin configuration must be an object";
  }

  const plugin = value as Record<string, unknown>;

  if (
    typeof plugin.name !== "string" ||
    !plugin.name.trim() ||
    plugin.name.length > 128
  ) {
    return "Plugin name must be a non-empty string of at most 128 characters";
  }

  if (plugin.description !== undefined &&
      (typeof plugin.description !== "string" || plugin.description.length > 4096)) {
    return "Plugin description must be a string of at most 4096 characters";
  }

  if (plugin.role !== undefined &&
      (typeof plugin.role !== "string" || plugin.role.length > 128)) {
    return "Plugin role must be a string of at most 128 characters";
  }

  if (plugin.autoConnect !== undefined && typeof plugin.autoConnect !== "boolean") {
    return "Plugin autoConnect must be a boolean";
  }

  if (plugin.id !== undefined &&
      (typeof plugin.id !== "string" || !plugin.id.trim() || plugin.id.length > 128)) {
    return "Plugin ID must be a non-empty string of at most 128 characters";
  }

  if (plugin.transport === "stdio") {
    if (
      typeof plugin.command !== "string" ||
      !plugin.command.trim() ||
      plugin.command.length > 4096
    ) {
      return "STDIO command must be non-empty and at most 4096 characters";
    }

    if (plugin.args !== undefined) {
      if (
        !Array.isArray(plugin.args) ||
        plugin.args.length > 128 ||
        !plugin.args.every(
          (arg) => typeof arg === "string" && arg.length <= 8192,
        )
      ) {
        return "STDIO args must contain at most 128 strings of at most 8192 characters each";
      }
    }

    if (plugin.env !== undefined) {
      if (
        !plugin.env ||
        typeof plugin.env !== "object" ||
        Array.isArray(plugin.env)
      ) {
        return "STDIO env must be an object containing string values";
      }

      const entries = Object.entries(plugin.env);
      if (
        entries.length > 128 ||
        !entries.every(
          ([key, item]) =>
            /^[A-Za-z_][A-Za-z0-9_]{0,255}$/.test(key) &&
            typeof item === "string" &&
            item.length <= 8192,
        )
      ) {
        return "STDIO env must contain at most 128 valid string entries";
      }
    }
  } else if (plugin.transport === "http") {
    if (
      typeof plugin.url !== "string" ||
      !plugin.url.trim() ||
      plugin.url.length > 8192
    ) {
      return "HTTP URL must be non-empty and at most 8192 characters";
    }

    try {
      const url = new URL(plugin.url);
      if (
        (url.protocol !== "http:" && url.protocol !== "https:") ||
        !url.hostname ||
        url.username ||
        url.password
      ) {
        return "HTTP URL must use http or https, include a hostname, and not contain credentials";
      }
    } catch {
      return "HTTP transport requires a valid URL";
    }

    if (
      plugin.apiKey !== undefined &&
      (typeof plugin.apiKey !== "string" || plugin.apiKey.length > 4096)
    ) {
      return "HTTP apiKey must be a string of at most 4096 characters";
    }
  } else {
    return 'Plugin transport must be "stdio" or "http"';
  }

  return null;
}

// =============================================================================
// Plugin Manager
// =============================================================================

/** In-bundle entry points used when a recorded path no longer exists. */
const BUNDLED_ENTRY_FALLBACKS = [
  "app.asar/plugins/aim-nodes/main/mcp-server.js",
  "app.asar/dist/main/mcp-server.js",
  "app.asar.unpacked/plugins/aim-nodes/main/mcp-server.js",
];
/**
 * Resources dir of the app bundle we are running from, or null in dev runs.
 */
function currentAppResourcesDir(): string | null {
  if (!app.isPackaged) return null;
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (!resources || !fs.existsSync(resources)) return null;
  return resources;
}

/**
 * Rewrite an absolute path that points into *another* copy of an app bundle
 * (older build, renamed bundle, second checkout) so it points at this one.
 * Returns the healed path, or null when healing does not apply.
 */
function healAppBundlePath(value: string, resourcesDir: string): string | null {
  if (!path.isAbsolute(value) || fs.existsSync(value)) return null;

  const marker = ".app/Contents/";
  const at = value.indexOf(marker);
  if (at === -1) return null;

  const tail = value.slice(at + marker.length);
  // The executable lives in Contents/MacOS; this process *is* that binary.
  if (tail.startsWith("MacOS/")) return process.execPath;
  if (!tail.startsWith("Resources/")) return null;

  const candidate = path.join(resourcesDir, tail.slice("Resources/".length));
  if (fs.existsSync(candidate)) return candidate;
  // A bundled host may live at a different spot inside app.asar than the path
  // an older build recorded, so fall back to the known entry points.
  for (const fallback of BUNDLED_ENTRY_FALLBACKS) {
    const alt = path.join(resourcesDir, fallback);
    if (fs.existsSync(alt)) return alt;
  }
  return null;
}

export class MCPPluginManager {
  private filePath: string;
  private plugins: MCPPlugin[] = [];

  constructor() {
    this.filePath = path.join(app.getPath("userData"), "mcp-plugins.json");
    this._load();
    this._healStaleAppPaths();
  }

  private _load(): void {
    try {
      if (fs.existsSync(this.filePath)) {
        const data = fs.readFileSync(this.filePath, "utf8");
        const parsed = JSON.parse(data);
        // Keep the on-disk file untouched; only load valid plugin entries.
        if (!Array.isArray(parsed)) {
          this.plugins = [];
          console.warn("[MCPPlugins] Config root is not an array; no plugins loaded.");
          return;
        }

        this.plugins = parsed.filter((item, index): item is MCPPlugin => {
          const validationError = validateMCPPlugin(item);
          const hasValidId =
            !!item &&
            typeof item === "object" &&
            !Array.isArray(item) &&
            typeof (item as Record<string, unknown>).id === "string" &&
            !!((item as Record<string, unknown>).id as string).trim();

          if (validationError || !hasValidId) {
            console.warn(
              `[MCPPlugins] Skipping invalid plugin entry at index ${index}:`,
              validationError || "Missing or invalid plugin ID",
            );
            return false;
          }

          return true;
        });
      }
    } catch (e) {
      console.error("[MCPPlugins] Failed to load:", e);
      this.plugins = [];
    }
  }

  /**
   * Self-heal plugin definitions whose absolute paths point into a different
   * copy of the app bundle than the one we are running from.
   *
   * Registration code bakes in the executable path it saw at registration
   * time, so a profile last touched by an older, renamed or relocated bundle
   * keeps trying to launch a script that no longer exists. That shows up as a
   * permanently dead MCP adapter: ENOENT on every launch, tools silently
   * missing, and no recovery from the UI short of deleting and re-adding the
   * plugin. Rewriting stale paths to this bundle on load keeps such plugins
   * working across app moves, upgrades and renames.
   */
  private _healStaleAppPaths(): void {
    const resourcesDir = currentAppResourcesDir();
    if (!resourcesDir) return;

    const changes: string[] = [];

    for (const plugin of this.plugins) {
      if (plugin.transport !== "stdio") continue;

      if (typeof plugin.command === "string") {
        const healed = healAppBundlePath(plugin.command, resourcesDir);
        if (healed) {
          changes.push(plugin.name + ": command " + plugin.command + " -> " + healed);
          plugin.command = healed;
        }
      }

      if (Array.isArray(plugin.args)) {
        plugin.args = plugin.args.map((arg) => {
          const healed = healAppBundlePath(arg, resourcesDir);
          if (healed) {
            changes.push(plugin.name + ": arg " + arg + " -> " + healed);
            return healed;
          }

          // Last resort for the bundled MCP bridge: the adapter script always
          // ships at dist/main/mcp-server.js inside the current build.
          if (
            path.isAbsolute(arg) &&
            !fs.existsSync(arg) &&
            path.basename(arg) === "mcp-server.js"
          ) {
            const bundled = path.join(resourcesDir, "app.asar", "dist", "main", "mcp-server.js");
            if (fs.existsSync(bundled)) {
              changes.push(plugin.name + ": arg " + arg + " -> " + bundled);
              return bundled;
            }
          }

          return arg;
        });
      }
    }

    if (changes.length === 0) return;

    this._save();
    console.log("[MCPPlugins] Healed stale app paths:\n  " + changes.join("\n  "));
  }

  private _save(): void {
    try {
      // Always ensure we write an array
      const data = Array.isArray(this.plugins) ? this.plugins : [];
      fs.writeFileSync(this.filePath, JSON.stringify(data, null, 2), "utf8");
    } catch (e) {
      console.error("[MCPPlugins] Failed to save:", e);
    }
  }

  reload(): void {
    this._load();
    this._healStaleAppPaths();
  }

  list(): MCPPlugin[] {
    return [...this.plugins];
  }

  get(id: string): MCPPlugin | undefined {
    return this.plugins.find((p) => p.id === id);
  }

  add(plugin: Omit<MCPPlugin, "id">): MCPPlugin {
    const validationError = validateMCPPlugin(plugin);
    if (validationError) throw new Error(validationError);

    const newPlugin: MCPPlugin = { ...plugin, id: crypto.randomUUID() };
    this.plugins.push(newPlugin);
    this._save();
    return { ...newPlugin };
  }

  update(id: string, updates: Partial<Omit<MCPPlugin, "id">>): MCPPlugin | null {
    const plugin = this.plugins.find((p) => p.id === id);
    if (!plugin) return null;

    const candidate = { ...plugin, ...updates };
    const validationError = validateMCPPlugin(candidate);
    if (validationError) throw new Error(validationError);

    Object.assign(plugin, updates);
    this._save();
    return { ...plugin };
  }

  /** Return the first plugin that has the given role, or undefined */
  byRole(role: MCPPluginRole): MCPPlugin | undefined {
    return this.plugins.find((p) => p.role === role);
  }

  remove(id: string): boolean {
    const idx = this.plugins.findIndex((p) => p.id === id);
    if (idx === -1) return false;
    this.plugins.splice(idx, 1);
    this._save();
    return true;
  }
}
