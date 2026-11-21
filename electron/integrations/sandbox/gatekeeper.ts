/**
 * Gatekeeper — Filtering Logic + WASM Host Functions
 *
 * Two things in one file:
 * 1. ManifestGatekeeperPolicy — enforces manifest permissions (domain, file, service)
 * 2. createHostFunctions() — builds the WASM host function set using the policy
 *
 * The GatekeeperPolicy is runtime-agnostic. If Docker support is added/desited,
 * the same policy class can be used by a proxy handler — zero rewrite of rules.
 */

import { resolve, normalize, sep } from "path";
import type {
  GatekeeperPolicy,
  GatekeeperDecision,
  AuditEntry,
  ToolManifest,
} from "./types";
import { getChronicle } from "./chronicle";

// =============================================================================
// Manifest-Based Gatekeeper Policy
// =============================================================================

/**
 * Enforces permissions from a tool's manifest.
 * This class holds the LOGIC — which domains/files/services are allowed.
 * It doesn't know about WASM or Docker. It just makes decisions.
 */
export class ManifestGatekeeperPolicy implements GatekeeperPolicy {
  /** Maps toolId → manifest for permission lookups */
  private manifests: Map<string, ToolManifest> = new Map();

  /** Audit log (in-memory for now, Chronicle integration later) */
  private auditLog: AuditEntry[] = [];

  /** Oldest entries are dropped when the audit log exceeds this bound. */
  private static readonly MAX_AUDIT_LOG = 1000;

  /** Register a tool's manifest for policy enforcement */
  registerTool(manifest: ToolManifest): void {
    this.manifests.set(manifest.id, manifest);
    console.log(
      `[Gatekeeper] Registered policy for: ${manifest.id} ` +
        `(domains: ${manifest.permissions.allowed_domains.join(", ") || "none"})`,
    );
  }

  /** Unregister a tool's manifest */
  unregisterTool(toolId: string): void {
    this.manifests.delete(toolId);
    console.log(`[Gatekeeper] Unregistered policy for: ${toolId}`);
  }

  // ---------------------------------------------------------------------------
  // GatekeeperPolicy interface
  // ---------------------------------------------------------------------------

  checkDomain(toolId: string, domain: string): GatekeeperDecision {
    const manifest = this.manifests.get(toolId);
    if (!manifest) {
      return { allowed: false, reason: `Tool "${toolId}" not registered` };
    }

    if (!manifest.permissions.internet) {
      return { allowed: false, reason: "Tool has no internet permission" };
    }

    // Normalize domain to lowercase
    const normalizedDomain = domain.toLowerCase().trim();

    // Check exact match in allowed_domains
    const isAllowed = manifest.permissions.allowed_domains.some(
      (d) => d.toLowerCase().trim() === normalizedDomain,
    );

    if (!isAllowed) {
      return {
        allowed: false,
        reason: `Domain "${domain}" not in allowlist [${manifest.permissions.allowed_domains.join(", ")}]`,
      };
    }

    return { allowed: true };
  }

  checkFilePath(toolId: string, filePath: string): GatekeeperDecision {
    const manifest = this.manifests.get(toolId);
    if (!manifest) {
      return { allowed: false, reason: `Tool "${toolId}" not registered` };
    }

    const allowedPaths = manifest.permissions.files;
    if (!allowedPaths || allowedPaths.length === 0) {
      return { allowed: false, reason: "Tool has no file permissions" };
    }

    // Resolve and normalize the requested path
    const resolvedPath = normalize(resolve(filePath));

    // Check path traversal — the resolved path must sit under an allowed prefix.
    // The separator guard stops /foo/bar from matching /foo/barbaz/...
    const isAllowed = allowedPaths.some((allowed) => {
      const resolvedAllowed = normalize(resolve(allowed));
      return (
        resolvedPath === resolvedAllowed ||
        resolvedPath.startsWith(resolvedAllowed + sep)
      );
    });

    if (!isAllowed) {
      return {
        allowed: false,
        reason: `Path "${filePath}" not in allowed paths`,
      };
    }

    return { allowed: true };
  }

  checkService(toolId: string, service: string): GatekeeperDecision {
    const manifest = this.manifests.get(toolId);
    if (!manifest) {
      return { allowed: false, reason: `Tool "${toolId}" not registered` };
    }

    const allowedServices = manifest.permissions.services;
    if (!allowedServices || allowedServices.length === 0) {
      return { allowed: false, reason: "Tool has no service permissions" };
    }

    const isAllowed = allowedServices.includes(service.toLowerCase());

    if (!isAllowed) {
      return {
        allowed: false,
        reason: `Service "${service}" not allowed`,
      };
    }

    return { allowed: true };
  }

  logDecision(entry: AuditEntry): void {
    this.auditLog.push(entry);
    if (this.auditLog.length > ManifestGatekeeperPolicy.MAX_AUDIT_LOG) {
      // Drop the oldest entries so the log stays bounded
      this.auditLog.splice(
        0,
        this.auditLog.length - ManifestGatekeeperPolicy.MAX_AUDIT_LOG,
      );
    }
    const icon = entry.action === "ALLOW" ? "✅" : "🚫";
    console.log(
      `[Gatekeeper] ${icon} ${entry.action} ${entry.type}:${entry.resource} for tool "${entry.toolId}"` +
        (entry.reason ? ` — ${entry.reason}` : ""),
    );

    // Persist to Chronicle
    getChronicle().logAudit(
      entry.toolId,
      entry.resource,
      entry.action,
      entry.type,
      entry.reason,
    );
  }

  /** Get audit log entries for a tool (for Chronicle/UI) */
  getAuditLog(toolId?: string): AuditEntry[] {
    if (!toolId) return [...this.auditLog];
    return this.auditLog.filter((e) => e.toolId === toolId);
  }

  /** Clear audit log (for testing) */
  clearAuditLog(): void {
    this.auditLog = [];
  }
}

// =============================================================================
// WASM Host Functions Builder
// =============================================================================

/**
 * Host function context passed to each host function call.
 * Extism provides this — we use it to identify which tool is calling.
 */
export interface HostFunctionContext {
  toolId: string;
}

/**
 * The set of host functions injected into a WASM module.
 * Each function is the tool's ONLY way to do the corresponding action.
 */
export interface WasmHostFunctions {
  /**
   * Make an HTTP request (goes through Gatekeeper).
   * Tool calls this → Gatekeeper check → request is made or denied.
   * Redirects are followed manually and every hop is re-checked against the
   * domain allowlist, so an allowlisted server cannot bounce the request to
   * an unapproved host.
   */
  http_request: (
    ctx: HostFunctionContext,
    url: string,
    method: string,
    headers: string,
    body: string,
  ) => Promise<string>;

  /**
   * Read a pre-approved input data (from /inputs).
   * Tool calls this → data is returned if key exists.
   */
  read_input: (ctx: HostFunctionContext, key: string) => string;

  /**
   * Persist an input value back to the host's encrypted store.
   * Validates the key is declared in the manifest. Updates the
   * in-session Map so subsequent read_input calls see the new value.
   * Returns an ack string ("ok") so the guest can confirm the write
   * landed — host function throws kill the entire WASM call, so a
   * normal return value is the only safe confirmation channel.
   */
  write_input: (ctx: HostFunctionContext, key: string, value: string) => string;

  /**
   * Log a message (append-only, goes to Chronicle).
   */
  log: (ctx: HostFunctionContext, message: string) => void;

  /**
   * Write structured output (goes to Chronicle).
   */
  write_output: (ctx: HostFunctionContext, data: string) => void;
}

/**
 * Callback that persists an input value to the host's encrypted store.
 * Provided by ToolManager so the gatekeeper doesn't need filesystem access.
 */
export type WriteInputCallback = (toolId: string, key: string, value: string) => void;

/**
 * Create the host functions for a WASM tool module.
 *
 * These are the ONLY things a WASM tool can do beyond pure computation.
 * If a function isn't here, the tool physically cannot do it.
 *
 * The functions use the GatekeeperPolicy for all access decisions,
 * so the same rules apply regardless of runtime.
 */
export function createHostFunctions(
  manifest: ToolManifest,
  policy: GatekeeperPolicy,
  inputData: Map<string, string>,
  onWriteInput?: WriteInputCallback,
): WasmHostFunctions {
  const toolId = manifest.id;

  return {
    // ─── NETWORK: the tool's ONLY way to reach the internet ───
    async http_request(
      _ctx: HostFunctionContext,
      url: string,
      method: string,
      headers: string,
      body: string,
    ): Promise<string> {
      // Redirect safety: fetch follows redirects on its own, which would let an
      // allowlisted server bounce the request to a host that is NOT in the
      // allowlist (api.example.com → 302 → evil.example.net) and hand the
      // unapproved host's data straight to the tool. We therefore follow
      // redirects manually and re-run the Gatekeeper check on every hop.
      const MAX_REDIRECTS = 5;
      const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

      /** Audit a DENY decision, then throw — host throws kill the WASM call. */
      const deny = (resource: string, reason: string): never => {
        policy.logDecision({
          timestamp: new Date().toISOString(),
          toolId,
          resource,
          action: "DENY",
          reason,
          type: "domain",
        });
        throw new Error(reason);
      };

      /** Audit + allowlist-check one hop; throws on denied domains. */
      const checkHop = (target: URL): void => {
        const decision = policy.checkDomain(toolId, target.hostname);
        policy.logDecision({
          timestamp: new Date().toISOString(),
          toolId,
          resource: target.hostname,
          action: decision.allowed ? "ALLOW" : "DENY",
          reason: decision.reason,
          type: "domain",
        });
        if (!decision.allowed) {
          throw new Error(`Domain denied: ${decision.reason}`);
        }
      };

      // Parse and validate the initial URL
      let currentUrl: URL;
      try {
        currentUrl = new URL(url);
        if (currentUrl.protocol !== "http:" && currentUrl.protocol !== "https:") {
          deny(url, `Invalid URL scheme: "${currentUrl.protocol}"`);
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("Invalid URL scheme")) throw err;
        deny(url, `Invalid URL: "${url}"`);
      }
      checkHop(currentUrl);

      // Request parameters, rewritten as redirects demand
      let currentMethod = (method || "GET").toUpperCase();
      let currentBody = method !== "GET" && body ? body : undefined;
      let parsedHeaders: Record<string, string>;
      try {
        parsedHeaders = headers ? JSON.parse(headers) : {};
      } catch (err) {
        throw new Error(
          `HTTP request failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      for (let hop = 0; ; hop++) {
        if (hop > MAX_REDIRECTS) {
          throw new Error(`Too many redirects (more than ${MAX_REDIRECTS})`);
        }

        let response: Response;
        try {
          response = await fetch(currentUrl, {
            method: currentMethod,
            headers: {
              "Content-Type": "application/json",
              ...parsedHeaders,
            },
            body: currentMethod !== "GET" ? currentBody : undefined,
            redirect: "manual",
            signal: AbortSignal.timeout(30_000),
          });
        } catch (err) {
          throw new Error(
            `HTTP request failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }

        // Opaque-redirect responses (browser-style fetch) hide the Location
        // header, so a redirect could not be verified — refuse rather than
        // silently return a status-0 response.
        if (response.status === 0 || response.type === "opaqueredirect") {
          throw new Error(
            "HTTP request failed: redirect could not be followed safely (opaque redirect)",
          );
        }

        if (!REDIRECT_STATUSES.has(response.status)) {
          const responseBody = await response.text();
          return JSON.stringify({
            status: response.status,
            headers: Object.fromEntries(response.headers.entries()),
            body: responseBody,
          });
        }

        // 3xx without a Location header — nothing to follow, return as-is
        const location = response.headers.get("location");
        if (!location) {
          const responseBody = await response.text();
          return JSON.stringify({
            status: response.status,
            headers: Object.fromEntries(response.headers.entries()),
            body: responseBody,
          });
        }

        // Resolve relative Location values against the current URL
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          throw new Error(`Invalid redirect location: "${location}"`);
        }
        if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
          throw new Error(`Invalid redirect scheme: "${nextUrl.protocol}"`);
        }
        // The next hop must be allowlisted too — throws (and audits) if not
        checkHop(nextUrl);

        // Browsers strip credential headers when a redirect crosses origins;
        // mirror that so an allowlisted server cannot bounce the tool's
        // Authorization/Cookie to a different (even allowlisted) host.
        if (nextUrl.origin !== currentUrl.origin) {
          for (const key of Object.keys(parsedHeaders)) {
            const lower = key.toLowerCase();
            if (lower === "authorization" || lower === "cookie") {
              delete parsedHeaders[key];
            }
          }
        }

        // 303 always downgrades to GET; 301/302 downgrade non-GET to GET
        // (browser behaviour); 307/308 preserve method and body.
        if (
          response.status === 303 ||
          ((response.status === 301 || response.status === 302) &&
            currentMethod !== "GET" &&
            currentMethod !== "HEAD")
        ) {
          currentMethod = "GET";
          currentBody = undefined;
        }
        currentUrl = nextUrl;
      }
    },

    // ─── DATA: the tool's ONLY way to read approved input ───
    read_input(_ctx: HostFunctionContext, key: string): string {
      const data = inputData.get(key);
      // Return empty string for missing keys instead of throwing.
      // Host function throws kill the entire WASM call — guest-side
      // try/catch can never intercept them in Extism.
      if (data === undefined) {
        return "";
      }
      return data;
    },

    // ─── DATA: persist a value back to the host's encrypted store ───
    write_input(_ctx: HostFunctionContext, key: string, value: string): string {
      // Only allow keys declared in the manifest
      if (!manifest.inputs?.[key]) {
        throw new Error(`Input key "${key}" is not declared in manifest`);
      }
      // Update in-session Map so subsequent reads see it immediately
      inputData.set(key, value);
      // Persist to disk via ToolManager callback
      if (onWriteInput) {
        onWriteInput(toolId, key, value);
      }
      // Ack so the guest can confirm the write landed
      return "ok";
    },

    // ─── LOGGING: append-only output → Chronicle ───
    log(_ctx: HostFunctionContext, message: string): void {
      console.log(`[Tool:${toolId}] ${message}`);
      getChronicle().logTool(toolId, message);
    },

    write_output(_ctx: HostFunctionContext, data: string): void {
      console.log(`[Tool:${toolId}:output] ${data}`);
      try {
        const parsed = JSON.parse(data);
        getChronicle().writeOutput(toolId, parsed);
      } catch {
        getChronicle().writeOutput(toolId, { raw: data });
      }
    },
  };
}

// =============================================================================
// Singleton
// =============================================================================

export const gatekeeperPolicy = new ManifestGatekeeperPolicy();
