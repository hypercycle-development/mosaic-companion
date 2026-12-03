/**
 * MCP Plugin Manager
 *
 * Persists named server configurations (plugins) to disk so users
 * can define MCP servers once and connect/disconnect them at will.
 *
 * A plugin's two secret fields — `apiKey` and the whole `env` map — may each
 * hold a `sec:v1:` reference instead of a value once migration has moved them
 * into the key store. `list()` and `get()` return what is on disk, references
 * and all; `pluginSecrets()` is the only reader that resolves one. Keep that
 * split: a resolving `list()` would hand the renderer a plaintext key that it
 * would send back on the next edit, and the reference would be gone.
 */

import { app } from "electron";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { isStoreReference, resolveReference } from "../../keystore/reference";
import { writeFileAtomic } from "../../utils/atomicWrite";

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
  /**
   * Every variable the server is given, or a `sec:v1:` reference naming the
   * whole map in the key store. The map moves as one entry, so a string here is
   * a name for all of it rather than for one variable.
   */
  env?: Record<string, string> | string;
  url?: string;
  /** The key, or a `sec:v1:` reference naming it. */
  apiKey?: string;
  autoConnect?: boolean;
  /** Optional role that grants this plugin elevated routing priority */
  role?: MCPPluginRole;
}

/** Why a field that holds a reference could not be read right now. */
export interface UnreadableSecret {
  field: "apiKey" | "env";
  reason: "locked" | "absent" | "corrupt";
}

/**
 * A plugin's secrets as a connect call needs them. A field that is not in the
 * store is passed through from the old field.
 */
export interface PluginSecrets {
  apiKey?: string;
  env?: Record<string, string>;
  /** Empty unless a reference could not be resolved. */
  unreadable: UnreadableSecret[];
}

// =============================================================================
// Reading the secrets
// =============================================================================

/**
 * Resolve whatever the two secret fields hold. A plain value is returned as it
 * stands, so a profile that is half migrated connects exactly as it did.
 *
 * A field whose reference will not resolve is left out of the result and named
 * in `unreadable` — an empty string in its place would send a server an empty
 * bearer token and read as a server-side refusal.
 */
export function pluginSecrets(plugin: MCPPlugin): PluginSecrets {
  const unreadable: UnreadableSecret[] = [];
  const secrets: PluginSecrets = { unreadable };

  if (typeof plugin.apiKey === "string" && plugin.apiKey !== "") {
    if (isStoreReference(plugin.apiKey)) {
      const resolved = resolveReference(plugin.apiKey);
      // `=== true`: this project typechecks without strictNullChecks, so a
      // truthy test does not narrow the union.
      if (resolved.ok === true) secrets.apiKey = resolved.value;
      else unreadable.push({ field: "apiKey", reason: resolved.reason });
    } else {
      secrets.apiKey = plugin.apiKey;
    }
  }

  if (typeof plugin.env === "string") {
    const resolved = isStoreReference(plugin.env)
      ? resolveReference(plugin.env)
      : ({ ok: false, reason: "corrupt" } as const);
    if (resolved.ok === true) {
      const map = parseEnvEntry(resolved.value);
      if (map) secrets.env = map;
      else unreadable.push({ field: "env", reason: "corrupt" });
    } else {
      unreadable.push({ field: "env", reason: resolved.reason });
    }
  } else if (plugin.env) {
    secrets.env = plugin.env;
  }

  return secrets;
}

/** The stored form of an env map: one JSON object of strings. Null if it is not. */
function parseEnvEntry(value: string): Record<string, string> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const map: Record<string, string> = {};
  for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof entry !== "string") return null;
    map[key] = entry;
  }
  return map;
}

/** The stored form migration writes. Here so the reader and the writer agree. */
export function encodeEnvEntry(map: Record<string, string>): string {
  return JSON.stringify(map);
}

// =============================================================================
// Plugin Manager
// =============================================================================

export class MCPPluginManager {
  private filePath: string;
  private plugins: MCPPlugin[] = [];

  constructor() {
    this.filePath = path.join(app.getPath("userData"), "mcp-plugins.json");
    this._load();
  }

  private _load(): void {
    try {
      if (fs.existsSync(this.filePath)) {
        const data = fs.readFileSync(this.filePath, "utf8");
        const parsed = JSON.parse(data);
        // Validate array format (handles corrupted files from previous bugs)
        this.plugins = Array.isArray(parsed) ? parsed : [];
      }
    } catch (e) {
      console.error("[MCPPlugins] Failed to load:", e);
      this.plugins = [];
    }
  }

  /** False when the file could not be written; the caller decides what that means. */
  private _save(): boolean {
    try {
      // Always ensure we write an array
      const data = Array.isArray(this.plugins) ? this.plugins : [];
      // Owner-only, like the agents file beside it — this holds the same class
      // of thing: a server's API key, and for a profile with a wallet the key
      // the node-tools adapter hands its child process. Measured 2026-12-03:
      // this file was world-readable while `ai-agents.json` was not. Atomic,
      // so a file already created 0644 is tightened on the next write instead
      // of keeping the mode it was born with.
      writeFileAtomic(this.filePath, JSON.stringify(data, null, 2));
      return true;
    } catch (e) {
      console.error("[MCPPlugins] Failed to save:", e);
      return false;
    }
  }

  reload(): void {
    this._load();
  }

  list(): MCPPlugin[] {
    return [...this.plugins];
  }

  get(id: string): MCPPlugin | undefined {
    return this.plugins.find((p) => p.id === id);
  }

  add(plugin: Omit<MCPPlugin, "id">): MCPPlugin {
    const newPlugin: MCPPlugin = { ...plugin, id: crypto.randomUUID() };
    this.plugins.push(newPlugin);
    this._save();
    return { ...newPlugin };
  }

  update(id: string, updates: Partial<Omit<MCPPlugin, "id">>): MCPPlugin | null {
    const plugin = this.plugins.find((p) => p.id === id);
    if (!plugin) return null;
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

  /**
   * Point a plugin's secret fields at the key store. Only for migration, which
   * has already written the secret and read it back.
   *
   * A field not named here is left exactly as it is, so one secret moving does
   * not disturb the other. False means the file was not written: the old values
   * are still on disk and still served.
   */
  replaceSecretsWithReferences(
    id: string,
    references: { apiKey?: string; env?: string },
  ): boolean {
    const plugin = this.plugins.find((p) => p.id === id);
    if (!plugin) return false;
    if (references.apiKey !== undefined) plugin.apiKey = references.apiKey;
    if (references.env !== undefined) plugin.env = references.env;
    return this._save();
  }
}

/**
 * The one manager the app uses. Lazy because the constructor reads
 * `app.getPath("userData")`, which is only valid once the app is ready.
 *
 * Shared on purpose: a second instance would hold its own copy of the file, and
 * whichever saved last would overwrite the other — which is how a migration
 * that moved a secret gets silently undone.
 */
let sharedManager: MCPPluginManager | null = null;

export function pluginManagerInstance(): MCPPluginManager {
  if (!sharedManager) sharedManager = new MCPPluginManager();
  return sharedManager;
}

/** Test seam. */
export function resetPluginManagerForTest(): void {
  sharedManager = null;
}
