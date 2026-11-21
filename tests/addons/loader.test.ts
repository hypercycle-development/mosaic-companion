/**
 * loader.ts — activate/deactivate lifecycle tests.
 * Run with:
 *
 *   npx esbuild tests/addons/loader.test.ts --bundle --platform=node \
 *     --alias:electron=./tests/stubs/electron.ts \
 *     --outfile=dist/loader.test.cjs && node dist/loader.test.cjs
 *
 * Plain assertions, no test framework — same shape as webviews.test.ts.
 *
 * What this verifies, against the real fixtures in tests/addons/:
 *  1. Happy path: dev-install + activate of ping-addon — ctx wiring end to
 *     end (ipc channel registration, settings round-trip, data dir).
 *  2. Crash path: crash-addon's activate() throws — activateAddon returns
 *     { success:false } without throwing, lastError is recorded, the app
 *     stays healthy (a later addon still activates), no half-registered
 *     channels remain.
 *  3. Deactivate: channels torn down, live registry emptied, activated
 *     persisted as false.
 *  4. persist:false teardown does NOT flip the desired state (the quit bug).
 *  5. Guards: unknown id, idempotent double-activation, ipcNamespace
 *     collision, manifest-id mismatch.
 */

import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { app, ipcMain, resetIpcMain, resetUserData, resetSafeStorage } from "../stubs/electron";

// Bundled for real: loader.ts and its whole import graph run against the
// electron stub above — no mocks of the module under test.
const loader = require("../../electron/addons/loader");
const state = require("../../electron/addons/state");

function fixturePath(id: string): string {
  return path.join(__dirname, id);
}

function addonChannel(id: string, method: string): string {
  return `addon:${id}:${method}`;
}

/** Fresh state between tests: empty userData, empty ipcMain, default app. */
function resetAll(): void {
  resetUserData();
  resetSafeStorage();
  resetIpcMain();
}

// ── Test runner ─────────────────────────────────────────────────────────────

let passed = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`  FAIL ${name}\n       ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
