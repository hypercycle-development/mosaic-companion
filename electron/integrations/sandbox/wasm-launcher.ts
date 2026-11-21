/**
 * WASM Launcher — ToolLauncher Implementation
 *
 * Implements the ToolLauncher interface using Extism (WebAssembly plugin framework).
 * This is the ONLY file that knows about Extism/WASM specifics.
 *
 * Security: WASM modules have ZERO access to network, filesystem, or OS
 * by default. All capabilities are provided through host functions,
 * which are gated by the GatekeeperPolicy.
 */

import createPlugin, { type Plugin, type CallContext } from "@extism/extism";
import { readFileSync } from "fs";
import type {
  ToolLauncher,
  ToolManifest,
  RunningTool,
  ToolCallResult,
} from "./types";
import {
  gatekeeperPolicy,
  createHostFunctions,
  type WriteInputCallback,
} from "./gatekeeper";

// =============================================================================
// Constants
// =============================================================================

/** Default memory limit if not specified in manifest (64MB) */
const DEFAULT_MEMORY_MB = 64;

/** Default timeout if not specified in manifest (30 seconds) */
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Sentinel returned by callWithDeadline() when the host-side deadline fires.
 * A distinct symbol — not null — because a plugin call can legitimately
 * complete with no output.
 */
const TIMED_OUT = Symbol("mosaic:call-timeout");

/**
 * No-op host functions used during manifest extraction.
 * The WASM module declares imports for all host functions at load time —
 * the runtime refuses to instantiate the module if any import is missing,
 * even when we only intend to call mosaic_manifest().
 * These stubs satisfy the import requirements without doing anything.
 */
const STUB_HOST_FUNCTIONS = {
  "extism:host/user": {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    mosaic_log(_cp: CallContext, _msgOffs: bigint) {},
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    mosaic_write_output(_cp: CallContext, _dataOffs: bigint) {},
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    mosaic_read_input(_cp: CallContext, _keyOffs: bigint): bigint { return 0n; },
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    mosaic_write_input(_cp: CallContext, _keyOffs: bigint, _valOffs: bigint) {},
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    async mosaic_http_request(
      _cp: CallContext,
      _urlOffs: bigint,
      _methodOffs: bigint,
      _headersOffs: bigint,
      _bodyOffs: bigint,
    ): Promise<bigint> { return 0n; },
  },
} as const;

// =============================================================================
// Internal state for a loaded WASM tool
// =============================================================================

interface LoadedWasmTool {
  plugin: Plugin;
  runningTool: RunningTool;
  timeoutMs: number;
}

// =============================================================================
// WASM Launcher
// =============================================================================

export class WasmLauncher implements ToolLauncher {
  private loaded: Map<string, LoadedWasmTool> = new Map();
  private writeInputCallback?: WriteInputCallback;

  /** Set a callback that persists input values to the host's encrypted store. */
  setWriteInputCallback(cb: WriteInputCallback): void {
    this.writeInputCallback = cb;
  }

  // ---------------------------------------------------------------------------
  // ToolLauncher interface
  // ---------------------------------------------------------------------------

  /**
   * Extract the manifest from a WASM binary by calling its mosaic_manifest() export.
   * This is the single source of truth — no external manifest file is trusted.
   */
  async extractManifest(wasmPath: string): Promise<ToolManifest> {
    console.log(`[WasmLauncher] Extracting manifest from: ${wasmPath}`);

    const wasmData = this.resolveWasmSourceFromPath(wasmPath);

    // Load the plugin temporarily with stub host functions — just to read the manifest.
    // Must wrap in Extism manifest format; passing raw Uint8Array causes
    // "Expected 'wasm' key in manifest" if Extism attempts JSON parsing.
    // Stubs are required because the WASM module declares imports for all host
    // functions (mosaic_log etc.) and the runtime refuses to load if any import
    // is unresolved, even when we only intend to call mosaic_manifest().
    const plugin = await createPlugin(
      { wasm: [{ data: wasmData }] },
      {
        useWasi: true,
        runInWorker: true,
        functions: STUB_HOST_FUNCTIONS,
        // Hard cap: manifest extraction should take < 1s.
        timeoutMs: 5_000,
      },
    );
    try {
      const result = await plugin.call("mosaic_manifest");
      if (!result) {
        throw new Error(
          "WASM module does not export mosaic_manifest() or it returned no data",
        );
      }

      const manifestJson = result.text();
      let manifest: ToolManifest;

      try {
        manifest = JSON.parse(manifestJson) as ToolManifest;
      } catch {
        throw new Error("mosaic_manifest() returned invalid JSON");
      }

      this.validateManifest(manifest);

      // Override runtime.entry with the actual file path we loaded from
      manifest.runtime.entry = wasmPath;

      console.log(
        `[WasmLauncher] Extracted manifest for "${manifest.id}" v${manifest.version}`,
      );
      return manifest;
    } finally {
      await plugin.close();
    }
  }

  async launch(manifest: ToolManifest, inputData?: Map<string, string>): Promise<RunningTool> {
    console.log(`[WasmLauncher] Loading tool: ${manifest.id}`);

    if (this.loaded.has(manifest.id)) {
      throw new Error(`Tool "${manifest.id}" is already loaded`);
    }

    // Register manifest with gatekeeper for policy enforcement
    gatekeeperPolicy.registerTool(manifest);

    // Pre-materialized data injected by Core (e.g. API keys, Vault entries)
    const resolvedInputData = inputData ?? new Map<string, string>();

    // Create host functions gated by the gatekeeper
    const hostFns = createHostFunctions(manifest, gatekeeperPolicy, resolvedInputData, this.writeInputCallback);

    // Load the WASM module
    const wasmData = this.resolveWasmSource(manifest);
    const timeoutMs = this.parseTimeout(manifest.resources.timeout);

    // Build Extism host functions in the format Extism expects
    const extismFunctions = this.buildExtismFunctions(manifest.id, hostFns);

    // Enable Extism's built-in HTTP for domains the manifest allows.
    // Guest code uses the PDK's Http.request() which goes through
    // the SDK's internal http_request host function — reliable in worker mode.
    const allowedHosts = manifest.permissions.internet
      ? manifest.permissions.allowed_domains
      : [];

    // Pass input data as Extism Config so guest can read via Config.get().
    // This is reliable in worker mode (unlike cp.store() return values).
    const config: Record<string, string> = {};
    for (const [k, v] of resolvedInputData.entries()) {
      config[k] = v;
    }

    const plugin = await createPlugin(
      { wasm: [{ data: wasmData }] },
      {
        useWasi: true,
        runInWorker: true,
        functions: extismFunctions,
        allowedHosts,
        config,
        // NOTE: We deliberately do NOT pass timeoutMs here. Extism rc13's
        // #handleTimeout can leave the BackgroundPlugin's #request slot
        // permanently locked, making the plugin unusable after a timeout.
        // Instead, Mosaic enforces the manifest timeout host-side:
        // callFunction() races the call against loaded.timeoutMs and
        // quarantines the plugin on deadline (never reused).
        memory: { maxPages: this.parseMemoryPages(manifest.resources.memory) },
      },
    );

    const runningTool: RunningTool = {
      toolId: manifest.id,
      status: "running",
      startedAt: new Date(),
      manifest,
    };

    this.loaded.set(manifest.id, {
      plugin,
      runningTool,
      timeoutMs,
    });

    console.log(`[WasmLauncher] Tool "${manifest.id}" loaded and ready`);
    return runningTool;
  }

  async callFunction(
    toolId: string,
    functionName: string,
    args: Record<string, unknown>,
  ): Promise<ToolCallResult> {
    const loaded = this.loaded.get(toolId);
    if (!loaded) {
      return { success: false, error: `Tool "${toolId}" is not loaded` };
    }

    if (loaded.runningTool.status !== "running") {
      return {
        success: false,
        error: `Tool "${toolId}" is not running (status: ${loaded.runningTool.status})`,
      };
    }

    try {
      // Call the WASM function with JSON input, racing against the manifest
      // timeout. Extism rc13's built-in timeout handling can permanently lock
      // the BackgroundPlugin's #request slot (see launch()), so the deadline
      // is enforced host-side here instead.
      const input = JSON.stringify(args);
      const output = await this.callWithDeadline(loaded, functionName, input);

      if (output === TIMED_OUT) {
        // Deadline fired: the guest may still be running inside its worker.
        // Quarantine the plugin so it is never reused; the caller recovers
        // by relaunching the tool.
        await this.quarantine(loaded);
        return {
          success: false,
          error: `Tool function "${functionName}" timed out after ${loaded.timeoutMs}ms — plugin quarantined, relaunch the tool to retry`,
        };
      }

      if (!output) {
        return { success: true, data: null };
      }

      // Parse the output
      const resultText = output.text();
      try {
        const parsed = JSON.parse(resultText);

        // Structured error envelope from the guest (SDK err() helper):
        // propagate as a failed call instead of wrapping it as data.
        if (parsed && typeof parsed === "object" && parsed.success === false) {
          return {
            success: false,
            error:
              typeof parsed.error === "string" && parsed.error.length > 0
                ? parsed.error
                : "Tool reported an error without a message",
            ui: parsed.ui,
            displayHint: parsed.displayHint,
          };
        }

        return {
          success: true,
          data: parsed.data ?? parsed,
          ui: parsed.ui,
          displayHint: parsed.displayHint,
        };
      } catch {
        // If not JSON, return as string
        return { success: true, data: resultText };
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[WasmLauncher] Error calling ${toolId}:${functionName}:`, message);
      return {
        success: false,
        error: `Tool function error: ${message}`,
      };
    }
  }

  async stop(toolId: string): Promise<void> {
    const loaded = this.loaded.get(toolId);
    if (!loaded) {
      console.warn(`[WasmLauncher] Tool "${toolId}" not found`);
      return;
    }

    try {
      loaded.runningTool.status = "stopping";
      await loaded.plugin.close();
      gatekeeperPolicy.unregisterTool(toolId);
      console.log(`[WasmLauncher] Tool "${toolId}" stopped`);
    } catch (err) {
      console.error(`[WasmLauncher] Error stopping ${toolId}:`, err);
    } finally {
      loaded.runningTool.status = "stopped";
      this.loaded.delete(toolId);
    }
  }

  listRunning(): RunningTool[] {
    return Array.from(this.loaded.values()).map((l) => l.runningTool);
  }

  async isAvailable(): Promise<boolean> {
    // WASM is always available — no external dependencies
    return true;
  }

  // ---------------------------------------------------------------------------
  // Cleanup
  // ---------------------------------------------------------------------------

  async stopAll(): Promise<void> {
    const toolIds = Array.from(this.loaded.keys());
    console.log(`[WasmLauncher] Stopping all tools (${toolIds.length})...`);
    await Promise.allSettled(toolIds.map((id) => this.stop(id)));
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  /**
   * Race a plugin call against the tool's manifest timeout.
   *
   * Returns the call result, or the TIMED_OUT sentinel if the deadline fired
   * first. The losing plugin.call() promise cannot be cancelled — the guest
   * keeps running inside its worker — which is exactly why the caller must
   * quarantine the plugin on TIMED_OUT instead of reusing it.
   */
  private async callWithDeadline(
    loaded: LoadedWasmTool,
    functionName: string,
    input: string,
  ) {
    const callPromise = loaded.plugin.call(functionName, input);

    // If the call rejects after the deadline has already fired (guest traps
    // late), swallow it — the plugin is quarantined either way, and an
    // unhandled rejection would take down the main process.
    callPromise.catch(() => {});

    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), loaded.timeoutMs);
    });

    try {
      return await Promise.race([callPromise, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Quarantine a tool after a deadline breach: mark it "error", drop it from
   * the loaded map so it is never reused, then close and unregister it.
   * close() may itself hang if the worker is wedged, so cleanup is
   * best-effort and must not block the caller's recovery path.
   */
  private async quarantine(loaded: LoadedWasmTool): Promise<void> {
    const toolId = loaded.runningTool.toolId;
    loaded.runningTool.status = "error";
    this.loaded.delete(toolId);
    console.warn(
      `[WasmLauncher] Tool "${toolId}" quarantined after deadline breach`,
    );
    try {
      await loaded.plugin.close();
      gatekeeperPolicy.unregisterTool(toolId);
    } catch (err) {
      console.warn(
        `[WasmLauncher] Cleanup of quarantined tool "${toolId}" failed:`,
        err,
      );
    }
  }

  /**
   * Resolve the WASM source from a file path.
   * Returns the Uint8Array of the WASM binary.
   */
  private resolveWasmSourceFromPath(wasmPath: string): Uint8Array {
    try {
      const buffer = readFileSync(wasmPath);
      return new Uint8Array(buffer);
    } catch (err) {
      throw new Error(
        `Failed to load WASM file "${wasmPath}": ${(err as Error).message}`,
      );
    }
  }

  /**
   * Resolve the WASM source from the manifest.
   * Returns the Uint8Array of the WASM binary.
   */
  private resolveWasmSource(manifest: ToolManifest): Uint8Array {
    return this.resolveWasmSourceFromPath(manifest.runtime.entry);
  }

  /**
   * Build Extism-compatible host functions from our WasmHostFunctions.
   *
   * Extism expects functions in the format:
   * { "namespace": { functionName(cp: CurrentPlugin, ...offsets) } }
   */
  private buildExtismFunctions(
    toolId: string,
    hostFns: ReturnType<typeof createHostFunctions>,
  ) {
    const ctx = { toolId };

    return {
      "extism:host/user": {
        // HTTP request: tool passes URL, method, headers, body as offsets
        async mosaic_http_request(
          cp: CallContext,
          urlOffs: bigint,
          methodOffs: bigint,
          headersOffs: bigint,
          bodyOffs: bigint,
        ) {
          const url = cp.read(urlOffs)?.text() ?? "";
          const method = cp.read(methodOffs)?.text() ?? "GET";
          const headers = cp.read(headersOffs)?.text() ?? "{}";
          const body = cp.read(bodyOffs)?.text() ?? "";

          const result = await hostFns.http_request(ctx, url, method, headers, body);
          return cp.store(result);
        },

        // Read input data
        mosaic_read_input(cp: CallContext, keyOffs: bigint) {
          const key = cp.read(keyOffs)?.text() ?? "";
          const result = hostFns.read_input(ctx, key);
          return cp.store(result);
        },

        // Write input data (persist to encrypted store); returns the ack
        mosaic_write_input(cp: CallContext, keyOffs: bigint, valOffs: bigint): bigint {
          const key = cp.read(keyOffs)?.text() ?? "";
          const value = cp.read(valOffs)?.text() ?? "";
          return cp.store(hostFns.write_input(ctx, key, value));
        },

        // Log message
        mosaic_log(cp: CallContext, msgOffs: bigint) {
          const message = cp.read(msgOffs)?.text() ?? "";
          hostFns.log(ctx, message);
        },

        // Write output
        mosaic_write_output(cp: CallContext, dataOffs: bigint) {
          const data = cp.read(dataOffs)?.text() ?? "";
          hostFns.write_output(ctx, data);
        },
      },
    };
  }

  /**
   * Parse a memory string like "64m" or "512m" into WASM pages (64KB each).
   * Falls back to DEFAULT_MEMORY_MB if absent or malformed.
   */
  private parseMemoryPages(memory: string): number {
    const match = memory?.match(/^(\d+)\s*(m|mb|g|gb)?$/i);
    if (!match) return (DEFAULT_MEMORY_MB * 1024 * 1024) / 65_536;

    const value = parseInt(match[1], 10);
    const unit = (match[2] || "m").toLowerCase();
    const bytes = unit.startsWith("g") ? value * 1024 * 1024 * 1024 : value * 1024 * 1024;
    return Math.ceil(bytes / 65_536);
  }

  /**
   * Parse a timeout string like "30s" or "5m" into milliseconds.
   */
  private parseTimeout(timeout: string): number {
    const match = timeout.match(/^(\d+)\s*(s|m|ms)?$/i);
    if (!match) return DEFAULT_TIMEOUT_MS;

    const value = parseInt(match[1], 10);
    const unit = (match[2] || "s").toLowerCase();

    if (unit === "ms") return value;
    if (unit === "m") return value * 60_000;
    return value * 1000; // seconds
  }

  /**
   * Validate that a manifest extracted from WASM has all required fields.
   * Throws if the manifest is invalid.
   */
  private validateManifest(manifest: ToolManifest): void {
    const required: (keyof ToolManifest)[] = [
      "manifestVersion",
      "id",
      "version",
      "displayName",
      "description",
      "runtime",
      "permissions",
      "resources",
      "tools",
    ];

    for (const field of required) {
      if (manifest[field] === undefined || manifest[field] === null) {
        throw new Error(`Manifest missing required field: "${field}"`);
      }
    }

    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(manifest.id)) {
      throw new Error(
        `Manifest id "${manifest.id}" must be kebab-case (e.g. "my-tool")`,
      );
    }

    if (!manifest.runtime?.type) {
      throw new Error('Manifest missing runtime.type (expected "wasm" or "docker")');
    }

    if (!manifest.tools || Object.keys(manifest.tools).length === 0) {
      throw new Error("Manifest must declare at least one tool function");
    }
  }
}
