import { app, BrowserWindow, clipboard, ipcMain, IpcMainInvokeEvent, IpcMainEvent, powerMonitor, protocol, net } from "electron";
import path from "path";
import fs from "fs";
import {
  checkForUpdates,
  manualCheckForUpdates,
  initUpdater,
  applyAutoDownload,
  getLogFilePath,
  readLogFile,
} from "./updater";
import {
  getUpdateSettings,
  setUpdateSettings,
  getNodes,
  addNode,
  updateNode,
  deleteNode,
  getTitleBarStyle,
  getGmailAutoMarkRead,
  setGmailAutoMarkRead,
  getAutoDisplayMedia,
  setAutoDisplayMedia,
  getTabVisibility,
  setTabVisibility,
  readThemeSettings,
  writeThemeSettings,
} from "./settings";
import {
  getDirectoryStatus,
  readAgentHistories,
  readAgentHistory,
  writeAgentHistory,
  deleteAgentHistory,
  deleteAllAgentHistories,
  getErrorMessage,
} from "./utils/index";
import { mcpClient, setMainWindow as mcpSetMainWindow, setAuthorizationPolicy as mcpSetAuthorizationPolicy, initPlugins } from "./integrations/mcp/index";
import { initializeTools, cleanupTools, registry } from "./integrations/tools";
import {
  initMosaicBot,
  setHeartbeatCuratorCaller,
  makeRegistryCuratorCaller,
  setHeartbeatKnowledgeRetriever,
  makeRegistryKnowledgeRetriever,
  setMosaicBotAuthorization,
} from "./integrations/mosaicbot/src/main/index";
import { initChat, setMainWindow as setChatMainWindow, stopChat } from "./integrations/chat/index";
import { initIDE, cleanupIDE } from "./integrations/ide/index";
import { setTerminalAuthorization } from "./integrations/ide/terminal";
// Plugin IPC handler registrations
// HyperInsight is no longer a static core plugin — it's
// carried entirely by its own addon (mosaic-open-platform/addons/hyperinsight),
// including registration and score polling. See ./addons/hyperinsight-migration
// for the one-time auto-install that gives upgrading profiles continuity.
import { registerAimNodesIpc } from "../plugins/aim-nodes/main/index.js";
import { registerPaymentsJitIpc } from "../plugins/payments-jit/main/index.ts";
// Addon system
import {
  initAddons,
  deactivateAll,
  activateAddon,
  deactivateAddon,
  installDevAddon,
  listAddons,
  listAddonTabs,
  setAddonEnabled,
  setLinkVisibilityToActivation,
  setUpdateCheckMode,
} from "./addons/loader";
import {
  listBucketProposals,
  listDeclinedBucketConnections,
  emitBucketChanged,
  setBucketEventSink,
} from "./addons/buckets";
import { grantBucket, declineBucket, revokeBucket, findBucketGrant } from "./addons/state";
import { installWebviewAttachGuards, ADDON_PRELOAD_PATH, broadcastAddonEvent } from "./addons/webviews";
import { ADDON_SCHEME_PRIVILEGE, registerAddonProtocolHandler } from "./addons/protocol";
import { registerAddonApi } from "./addons/api/index";
import { broadcastThemeToAddons } from "./addons/theme";
import {
  fetchCatalogue,
  beginInstall,
  confirmInstall,
  uninstallAddon,
  getDataSize,
  upgradeAddon,
  getAvailableUpdateVersion,
  runAutomaticUpdateCheckPass,
  runCatalogueSyncPass,
  catalogueStaleness,
} from "./addons/installer";
import { runHyperInsightAutoInstallMigration, wasHyperInsightJustAutoInstalled } from "./addons/hyperinsight-migration";

/** How often to re-fetch the catalogue for withdrawal notices. Six hours is a
 * compromise: frequent enough that a security withdrawal reaches a
 * long-running session the same day, rare enough not to be a poll. Latency for
 * a machine that is off is bounded by the next launch instead. */
const CATALOGUE_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;
import { createRequire } from 'module';
import { authenticate, isAuthenticated, signOut } from "./integrations/gmail";
import { getUserProfile, getRecentEmails, getEmailDetails, searchEmails, markAsRead, markAsUnread } from "./integrations/gmail/gmailClient";
import {
  loadConfig,
  saveConfig,
  setActiveNetwork,
  updateSafetySettings,
  type Web3Config,
  type NetworkId,
  type NetworkConfig,
  clearTodaTwinInfoAddress,
} from "./integrations/web3/config";
import { saveWalletKey, getWalletAddress } from "./integrations/web3/index";
import { signHypercycleNonceWithWallet } from "./integrations/web3/hypercycleSign";
import {
  saveTodaApiKey,
  deleteTodaApiKey,
  hasTodaConfig,
  syncTodaTwinInfoAddressFromTwin,
} from "./integrations/web3/toda";
import {
  getBoxes,
  getBox,
  addBox,
  updateBox,
  deleteBox,
  getAgentBoxes,
  getBoxContent,
  addEntry,
  updateEntry,
  deleteEntry,
  vaultConfigError,
} from "./integrations/vault";
import type { VaultBox } from "./integrations/vault/types";
import { listImportableBuckets, importBucketToVault } from "./integrations/vault/bucket-bridge";
import { listProposals, decideProposal } from "./integrations/vault/proposals";
import {
  type AIAgent,
  agentsHistoryPath,
  readAgents,
  readAgentsStored,
  writeAgents,
  validateActiveHypercycleAgent,
  validateAgentsListForActivation,
} from "./agents";

// =============================================================================
// ESM Path Setup
// =============================================================================

// In packaged app: __dirname = /path/to/resources/app.asar/dist/main
// In development:  __dirname = /path/to/project/dist/main
// PROJECT_ROOT should be two levels up (the app.asar root or project root)
const PROJECT_ROOT = path.join(__dirname, "..", "..");

// Helper to check if we're running in development
const isDev = !app.isPackaged;

// =============================================================================
// Type Definitions
// =============================================================================
interface Node {
  id: string;
  name: string;
  apiHost: string;
  apiPort: string;
  hasAdminPanel: boolean;
  adminHost: string;
  adminPort: string;
  isActive: boolean;
  // Need licenseKey to connect to node manifests in aim-nodes-data.json
  licenseKey?: string;
}

interface ChatSession {
  id: string;
  agentId: string;
  [key: string]: unknown;
}

// =============================================================================
// Linux Sandbox State Detection
// =============================================================================
const sandboxState = {
  isFallback: process.env.MOSAIC_SANDBOX_FALLBACK === '1',
  isLinux: process.platform === 'linux',
  isAppImage: !!process.env.APPIMAGE,
  noSandboxFlag: process.argv.includes('--no-sandbox'),
};

if (sandboxState.isLinux && sandboxState.isAppImage) {
  console.log('🐧 Linux AppImage detected');
  console.log(`   Sandbox fallback: ${sandboxState.isFallback}`);
  console.log(`   No-sandbox flag: ${sandboxState.noSandboxFlag}`);
}

// =============================================================================
// Windows Squirrel Startup Handler (MUST be first!)
// =============================================================================
const require = createRequire(__filename);
if (process.platform === 'win32') {
  try {
    if (require('electron-squirrel-startup')) {
      process.exit(0);
    }
  } catch (e) {
    // electron-squirrel-startup not available (dev mode or non-Windows)
  }
}

// =============================================================================
// Single Instance Lock
// =============================================================================
// E2E tests set MOSAIC_ALLOW_MULTI_INSTANCE=1 to run against an isolated
// profile without fighting the installed app for the lock.
const gotTheLock =
  process.env.MOSAIC_ALLOW_MULTI_INSTANCE === "1" || app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
}

// E2E tests can redirect the whole profile (agents, history, MCP plugins)
// to a scratch directory so tests never touch the user's real data.
// The directory must exist before anything writes into it (e.g. the
// input_history.csv bootstrap further down would otherwise throw ENOENT
// during module load and silently skip every IPC handler registered after it).
if (process.env.MOSAIC_USER_DATA_DIR) {
  fs.mkdirSync(process.env.MOSAIC_USER_DATA_DIR, { recursive: true });
  app.setPath("userData", process.env.MOSAIC_USER_DATA_DIR);
}

// =============================================================================
// Window Management
// =============================================================================
let mainWindow: BrowserWindow | null = null;
let secureImportWindow: BrowserWindow | null = null;

// Keep one resume listener for the current main window.
powerMonitor.on("resume", () => {
  const win = mainWindow;
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.reload();
  }
});

function isTrustedMainRenderer(event: IpcMainInvokeEvent | IpcMainEvent): boolean {
  const win = mainWindow;
  return !!win &&
    !win.isDestroyed() &&
    !win.webContents.isDestroyed() &&
    event.sender.id === win.webContents.id &&
    !!event.senderFrame &&
    event.senderFrame === win.webContents.mainFrame;
}

/**
 * §9 IPC trust boundary enforcement for Vault channels.
 *
 * Throws unless the call originates from the main window's main frame, so
 * addons, webviews and sub-frames cannot read or mutate Vault state. Kept as a
 * single helper (rather than inlining `isTrustedMainRenderer`) so the invariant
 * is identical in every Vault handler and can be asserted statically — see
 * tests/vault/ipc-guard.test.ts, which fails if any registered `vault:` channel
 * is added without this guard.
 */
function requireTrustedMain(event: IpcMainInvokeEvent | IpcMainEvent): void {
  if (!isTrustedMainRenderer(event)) throw new Error("FORBIDDEN");
}

function isTrustedSecureImportRenderer(event: IpcMainInvokeEvent | IpcMainEvent): boolean {
  const win = secureImportWindow;
  return !!win &&
    !win.isDestroyed() &&
    !win.webContents.isDestroyed() &&
    event.sender.id === win.webContents.id &&
    !!event.senderFrame &&
    event.senderFrame === win.webContents.mainFrame;
}
let mosaicBotStop: (() => Promise<void>) | null = null;

function getIconPath(): string {
  // In packaged app, assets are at PROJECT_ROOT/assets
  // In dev, they're also at PROJECT_ROOT/assets (since PROJECT_ROOT = project root)
  const iconPath = path.join(PROJECT_ROOT, "assets", "icon.png");
  
  if (fs.existsSync(iconPath)) {
    return iconPath;
  }
  
  // Fallback for different platforms
  if (process.platform === 'win32') {
    const icoPath = path.join(PROJECT_ROOT, "assets", "icon.ico");
    if (fs.existsSync(icoPath)) return icoPath;
  }
  
  console.warn('Icon not found at:', iconPath);
  return iconPath; // Return anyway, Electron will handle missing icon gracefully
}

function createWindow(urlToLoad: string | null = null): BrowserWindow {
  const titleBarStyle = getTitleBarStyle();
  const useFrame = titleBarStyle === "default";
  const electronTitleBarStyle = titleBarStyle === "default" ? "default" : "hidden";

  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    icon: getIconPath(),
    frame: useFrame,
    titleBarStyle: electronTitleBarStyle,
    trafficLightPosition: { x: 10, y: 10 },
    backgroundColor: "#111827",
    webPreferences: {
      // preload.js is in the same directory as main.js (dist/main)
      preload: path.join(__dirname, "preload.js"),
      nodeIntegration: false,
      contextIsolation: true,
      webviewTag: true,
      backgroundThrottling: false,
    },
  });

  // Load the app
  if (urlToLoad) {
    win.loadURL(urlToLoad);
  } else if (isDev && process.env.VITE_DEV_SERVER_URL) {
    // Development: load from Vite dev server
    console.log('Loading from Vite dev server:', process.env.VITE_DEV_SERVER_URL);
    win.loadURL(process.env.VITE_DEV_SERVER_URL);
    win.webContents.openDevTools();
  } else {
    // Production: load from built files
    // Renderer build is at PROJECT_ROOT/dist/renderer
    const indexPath = path.join(PROJECT_ROOT, "dist", "renderer", "index.html");
    console.log("Loading index from:", indexPath);
    console.log("File exists:", fs.existsSync(indexPath));
    win.loadFile(indexPath);
  }

  // Debug: Log load failures
  win.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL) => {
    console.error(`Failed to load ${validatedURL}: ${errorCode} (${errorDescription})`);
  });

  // Addon webview attach guards — main-process enforcement of
  // contextIsolation/sandbox/nodeIntegration/preload for every
  // mosaic-addon:// webview, and preload-stripping for every other one.
  installWebviewAttachGuards(win);

  // Pushed to addon webviews subscribed to "window:focus-changed".
  win.on('focus', () => broadcastAddonEvent('window:focus-changed', { focused: true }));
  win.on('blur', () => broadcastAddonEvent('window:focus-changed', { focused: false }));

  mainWindow = win;
  win.on("closed", () => {
    if (mainWindow === win) mainWindow = null;
  });

  const isAgentAllowedForServer = (agentId: string, serverName: string): boolean => {
    try {
      const agent = readAgentsStored().find((entry) => String(entry.id) === agentId);
      if (!agent) return false;

      // Terminal requires explicit per-agent opt-in; legacy allowlists never grant it.
      if (serverName === "MosaicTerminal") return agent.terminalAccess === true;

      const allowedServers = agent.allowedServers;
      // Preserve legacy behavior: missing or empty allowlists mean unrestricted.
      if (allowedServers === undefined || allowedServers === null) return true;
      if (!Array.isArray(allowedServers)) return false;
      if (!allowedServers.every((server: unknown) => typeof server === "string")) return false;
      return allowedServers.length === 0 || allowedServers.includes(serverName);
    } catch (error) {
      console.error("[Tool Authorization] Agent authorization lookup failed:", error);
      return false;
    }
  };

  registry.setAuthorizationPolicy(win.webContents.id, isAgentAllowedForServer);
  mcpSetAuthorizationPolicy(win.webContents.id, isAgentAllowedForServer);
  setTerminalAuthorization(win.webContents.id);
  setMosaicBotAuthorization(win.webContents.id);
  mcpSetMainWindow(win);

  return win;
}

// Handle second instance (focus existing window)
app.on('second-instance', (_event, _commandLine, _workingDirectory) => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

function recreateWindow(): void {
  if (!mainWindow) return;

  const bounds = mainWindow.getBounds();

  mainWindow.close();

  // Always return to the app's local renderer entry point.
  const newWin = createWindow();
  newWin.setBounds(bounds);

  console.log("Window recreated with new titleBarStyle");
}

// =============================================================================
// App Lifecycle
// =============================================================================
let isShuttingDown = false;

app.on("before-quit", (event) => {
  if (isShuttingDown) return;

  event.preventDefault();
  isShuttingDown = true;

  stopChat();
  cleanupIDE();

  void Promise.allSettled([
    Promise.resolve().then(() => mcpClient.disconnectAll()),
    Promise.resolve().then(() => cleanupTools()),
    Promise.resolve().then(() => mosaicBotStop?.()),
    Promise.resolve().then(() => deactivateAll()),
  ]).then((results) => {
    results.forEach((result, index) => {
      if (result.status === "rejected") {
        console.error(`[Shutdown] Cleanup task ${index + 1} failed:`, result.reason);
      }
    });
    app.quit();
  });
});

// Suppress ERR_ABORTED errors from webviews
app.on("web-contents-created", (_event, contents) => {
  contents.on("did-fail-load", (event, errorCode) => {
    if (errorCode === -3) {
      event.preventDefault();
    }
  });
});

// Must be called before app is ready
protocol.registerSchemesAsPrivileged([
  { scheme: 'mosaic-media', privileges: { bypassCSP: true, supportFetchAPI: true, corsEnabled: true } },
  ADDON_SCHEME_PRIVILEGE,
]);

app.whenReady().then(() => {
  console.log("App is packaged:", app.isPackaged);
  console.log("User data path:", app.getPath("userData"));
  console.log("__dirname:", __dirname);
  console.log("PROJECT_ROOT:", PROJECT_ROOT);

  // Register custom protocol for safely serving local media files
  protocol.handle('mosaic-media', (request) => {
    // URL looks like: mosaic-media://generated_image_123.png
    const urlStr = request.url.replace(/^mosaic-media:\/\//, '');
    const mediaDir = path.join(app.getPath('userData'), 'mosaic-media');
    // Ensure the requested file is safely resolved inside the media directory to prevent directory traversal attacks
    const filePath = path.join(mediaDir, path.normalize(urlStr));
    
    // Only serve files that actually live inside the media directory
    if (!filePath.startsWith(mediaDir)) {
       return new Response('Access Denied', { status: 403 });
    }
    
    return net.fetch(`file://${filePath}`);
  });

  // Register mosaic-addon:// — serves each addon's renderer/ dir,
  // 403 unless the addon is currently activated.
  registerAddonProtocolHandler();

  // Ensure agents history directory exists
  const agentsHistoryPathExist = getDirectoryStatus(agentsHistoryPath);
  if (!agentsHistoryPathExist.exists) {
    try {
      fs.mkdirSync(agentsHistoryPath, { recursive: true });
    } catch (e) {
      console.log(`Error when creating agents path: ${e}`);
    }
  }

  const win = createWindow();
  setChatMainWindow(win);

  // ==========================================================================
  // IMPORTANT: Register plugin IPC handlers BEFORE initPlugins().
  // registerAimNodesIpc() reads the wallet key via getWalletKey() and writes
  // it into the plugin's env config. initPlugins() then spawns the MCP child
  // process using that env, so the key is available from process start.
  // Reversing this order causes the MCP server to launch without WALLET_PRIVATE_KEY.
  // ==========================================================================
  registerAimNodesIpc(ipcMain);
  registerPaymentsJitIpc(ipcMain);

  // Addon system — registered after the static core plugins above so
  // reserved-namespace collision checks see reality, and before the
  // renderer subsystems below.
  ipcMain.handle("addons:list", async () =>
    listAddons().map((summary) => ({
      ...summary,
      updateAvailable: getAvailableUpdateVersion(summary.id),
    })),
  );
  ipcMain.handle("addons:list-tabs", async () => listAddonTabs());
  ipcMain.handle("addons:activate", async (_event: IpcMainInvokeEvent, id: string) => {
    const result = await activateAddon(id);
    broadcastAddonsChanged();
    return result;
  });
  ipcMain.handle("addons:deactivate", async (_event: IpcMainInvokeEvent, id: string) => {
    const result = await deactivateAddon(id);
    broadcastAddonsChanged();
    return result;
  });
  ipcMain.handle("addons:set-enabled", async (_event: IpcMainInvokeEvent, id: string, enabled: boolean) => {
    const result = await setAddonEnabled(id, enabled);
    broadcastAddonsChanged();
    broadcastTabPrefsChanged(getTabVisibility());
    return result;
  });
  ipcMain.handle("addons:install-dev", async (_event: IpcMainInvokeEvent, devPath: string) => installDevAddon(devPath));
  ipcMain.handle("addons:get-preload-path", async () => ADDON_PRELOAD_PATH);

  // Registry/installer surface
  // No renderer-supplied registry URL: the catalogue location is a build
  // constant. A renderer-chosen URL would let anything running in the
  // renderer point the installer at a registry of its choosing, and an
  // accepted registry ends in `confirmInstall` running an addon's
  // `main/index.js` in the main process.
  ipcMain.handle("addons:fetch-catalogue", async () => fetchCatalogue());
  ipcMain.handle("addons:catalogue-staleness", async () => catalogueStaleness());
  ipcMain.handle("addons:install", async (_event: IpcMainInvokeEvent, id: string) => beginInstall(id));
  ipcMain.handle(
    "addons:install-confirm",
    async (_event: IpcMainInvokeEvent, id: string, acceptedPermissions: string[]) => {
      const result = await confirmInstall(id, acceptedPermissions);
      broadcastAddonsChanged();
      return result;
    },
  );
  ipcMain.handle(
    "addons:uninstall",
    async (_event: IpcMainInvokeEvent, id: string, opts: { keepSettings: boolean; keepData: boolean }) => {
      const result = await uninstallAddon(id, opts);
      broadcastAddonsChanged();
      broadcastTabPrefsChanged(getTabVisibility());
      return result;
    },
  );
  ipcMain.handle("addons:get-data-size", async (_event: IpcMainInvokeEvent, id: string) => getDataSize(id));
  ipcMain.handle(
    "addons:upgrade",
    async (_event: IpcMainInvokeEvent, id: string, acceptedPermissions?: string[]) => {
      const result = await upgradeAddon(id, acceptedPermissions);
      broadcastAddonsChanged();
      return result;
    },
  );
  ipcMain.handle(
    "addons:set-visibility-link",
    async (_event: IpcMainInvokeEvent, id: string, linked: boolean) => {
      setLinkVisibilityToActivation(id, linked);
      broadcastAddonsChanged();
      return { success: true };
    },
  );
  ipcMain.handle(
    "addons:set-update-check-mode",
    async (_event: IpcMainInvokeEvent, id: string, mode: "manual" | "automatic") => {
      setUpdateCheckMode(id, mode);
      broadcastAddonsChanged();
      return { success: true };
    },
  );
  // Queried once by the renderer on startup to show the
  // one-time "HyperInsight is now an addon" non-blocking notice. True only
  // for the launch that actually performed the auto-install (see
  // ./addons/hyperinsight-migration); false on every later launch.
  ipcMain.handle("addons:was-hyperinsight-just-migrated", async () => wasHyperInsightJustAutoInstalled());

  // ── Bucket connections ──────────────────────────────────────────────────
  // Recomputed rather than remembered: a proposal is a fact about current
  // declarations, so anything that changes them invalidates the old list.
  // The renderer sends a selector, never a grant. Main re-derives the
  // (owner, bucket, kind) from state and refuses anything that is not
  // currently a real proposal — so a compromised renderer cannot mint access
  // to a bucket the owner does not declare.
  ipcMain.handle("addons:bucket-proposals", async () => listBucketProposals());

  // Declined connections are listed separately so Settings can offer them
  // again. They are deliberately NOT re-proposed: once told no, the host
  // stops asking.
  ipcMain.handle("addons:bucket-declined", async () => listDeclinedBucketConnections());

  ipcMain.handle(
    "addons:bucket-grant-decide",
    async (_event: IpcMainInvokeEvent, readerId: string, owner: string, bucket: string, decision: "connect" | "decline") => {
      // `connect` also accepts a previously declined pair — that is what lets
      // the user undo a "Not now" from Settings. The property described above
      // is unchanged: a declined pair still passed every test in
      // connectableBucketPairs() — both sides activated, the owner actually
      // declaring that bucket, kinds matching, no grant already — so a
      // compromised renderer still cannot mint access to a bucket nobody
      // publishes. `decline` stays proposals-only; re-declining means nothing.
      const candidates =
        decision === "connect"
          ? [...listBucketProposals(), ...listDeclinedBucketConnections()]
          : listBucketProposals();
      const proposal = candidates.find(
        (p) => p.readerId === readerId && p.owner === owner && p.bucket === bucket,
      );
      if (!proposal) return { success: false, error: "No such pending connection" };
      if (decision === "connect") {
        grantBucket(readerId, { owner, bucket, kind: proposal.kind });
        emitBucketChanged({ owner, bucket, kind: proposal.kind, change: "granted", itemCount: 0 }, [readerId]);
      } else {
        declineBucket(readerId, owner, bucket, proposal.kind);
      }
      broadcastBucketProposals();
      return { success: true };
    },
  );

  ipcMain.handle(
    "addons:bucket-grant-revoke",
    async (_event: IpcMainInvokeEvent, readerId: string, owner: string, bucket: string) => {
      const grant = findBucketGrant(readerId, owner, bucket);
      if (!grant) return { success: false, error: "No such connection" };
      revokeBucket(readerId, owner, bucket);
      // The reader is told explicitly: canRead would now (correctly) refuse
      // the very addon that needs to hear about it.
      emitBucketChanged({ owner, bucket, kind: grant.kind, change: "revoked", itemCount: 0 }, [readerId]);
      broadcastBucketProposals();
      return { success: true };
    },
  );

  // The addonAPI dispatcher — one invoke channel + one event channel
  // for every addon webview.
  registerAddonApi();

  // Buckets deliberately know nothing about webviews (see buckets.ts); this
  // is where the two are joined.
  setBucketEventSink((payload, addonIds) => {
    broadcastAddonEvent("bucket:changed", payload, { onlyAddonIds: addonIds });
  });

  // The one-time HyperInsight auto-install migration runs before
  // initAddons()'s regular activation convergence, so — for an upgrading
  // profile — the newly-installed addon activates in the very same pass as
  // every other already-installed addon, not a separate later step.
  runHyperInsightAutoInstallMigration()
    .catch((e) => console.error("[Addons] HyperInsight auto-install migration failed:", e))
    .then(() => initAddons())
    .then(() => {
      // Once-per-launch automatic-update-check pass — not
      // a recurring poll. Only addons opted into "Automatic" are checked,
      // and only via a single registry fetch. Best-effort: failures (e.g.
      // no network) just mean no "Update available" badge this session.
      runAutomaticUpdateCheckPass()
        .then(() => broadcastAddonsChanged())
        .catch((e) => console.error("[Addons] Automatic update check failed:", e));

      // Catalogue sync — withdrawals. Separate from the update-check pass
      // above because that one returns early unless an addon is opted into
      // automatic update checks, and receiving a security withdrawal must not
      // depend on an update preference.
      //
      // Note this only carries *new* withdrawal news. Anything already
      // persisted was enforced by initAddons() a moment ago, before any code
      // was imported, which is the check that actually holds the line.
      const runSync = () =>
        runCatalogueSyncPass()
          .then(({ deactivated, advisories }) => {
            if (deactivated.length > 0 || advisories.length > 0) broadcastAddonsChanged();
          })
          .catch((e) => console.error("[Addons] Catalogue sync failed:", e));
      runSync();
      const syncTimer = setInterval(runSync, CATALOGUE_SYNC_INTERVAL_MS);
      app.on("before-quit", () => clearInterval(syncTimer));
    })
    .catch((e) => console.error("[Addons] Init failed:", e));

  // Now auto-connect MCP plugins (with correct env already set)
  initPlugins().catch((e) => console.error("[MCP] Plugin init failed:", e));
  initChat();
  initIDE();

  // Initialize tool registry, then wire the Memory Curator transport for the
  // heartbeat (ext:memory-curator:inject routed through the ToolRegistry).
  // Fail-soft by construction: if the tool is not launched (or not installed),
  // executeTool returns { success: false }, the caller throws, and inject.ts
  // falls back to the naive "## Recalled Memory" block — same behaviour as an
  // unwired curator. The first heartbeat tick is minutes away, so the
  // async gap between initializeTools() and this .then() is harmless.
  initializeTools()
    .then(() => {
      const registryExec = (
        fullName: string,
        args: Record<string, unknown>,
        context?: { agentId?: string },
      ) => registry.executeTool(fullName, args, context);

      setHeartbeatCuratorCaller(
        makeRegistryCuratorCaller(registryExec),
      );
      setHeartbeatKnowledgeRetriever(
        makeRegistryKnowledgeRetriever(registryExec),
      );
    })
    .catch((e) => console.error("[Tools] Init failed:", e));

  // Initialize MosaicBot agent subsystem
  initMosaicBot().then((bot) => {
    mosaicBotStop = bot.stop.bind(bot);
  }).catch((e) => {
    console.error("[MosaicBot] Init failed:", e);
  });

  // Initialize updater (production only)
  if (app.isPackaged) {
    initUpdater();
    setTimeout(() => {
      console.log("Starting update check...");
      checkForUpdates();
    }, 2000);
  }

  // Pre-initialize Gmail OAuth
  try {
    if (isAuthenticated()) {
      console.log("Gmail: Already authenticated, tokens loaded");
    }
  } catch (e) {
    // Ignore
  }

});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

// =============================================================================
// IPC Handlers
// =============================================================================

// Window Controls
ipcMain.handle("restart-window", async () => {
  recreateWindow();
  return { success: true };
});

ipcMain.handle("show-title-bar-confirm", async () => {
  const { dialog } = await import("electron");
  const result = await dialog.showMessageBox(mainWindow!, {
    type: "question",
    title: "Apply Title Bar Style",
    message: "This will refresh the window to apply the new title bar style.",
    detail: "Any unsaved work could be lost.",
    buttons: ["Apply Now", "Apply Later", "Cancel"],
    defaultId: 0,
    cancelId: 2,
  });
  return { buttonIndex: result.response };
});

ipcMain.handle("window:minimize", () => {
  if (mainWindow) mainWindow.minimize();
});

ipcMain.handle("window:maximize", () => {
  if (mainWindow) {
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow.maximize();
    }
  }
});

ipcMain.handle("window:close", () => {
  if (mainWindow) mainWindow.close();
});

ipcMain.handle("window:is-maximized", () => {
  return mainWindow ? mainWindow.isMaximized() : false;
});

// File dialog for sandbox tool installation
ipcMain.handle("dialog:open-file", async (_event, options?: { filters?: Array<{ name: string; extensions: string[] }> }) => {
  const { dialog } = await import("electron");
  const result = await dialog.showOpenDialog(mainWindow!, {
    properties: ["openFile"],
    filters: options?.filters ?? [{ name: "WebAssembly", extensions: ["wasm"] }],
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

// Directory picker — used by Settings → Addons → Dev corner's "Load unpacked
// addon…".
ipcMain.handle("dialog:open-directory", async () => {
  const { dialog } = await import("electron");
  const result = await dialog.showOpenDialog(mainWindow!, { properties: ["openDirectory"] });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

// CSV Logging
const csvPath = path.join(app.getPath("userData"), "input_history.csv");

if (!fs.existsSync(csvPath)) {
  fs.writeFileSync(csvPath, "timestamp,text\n", "utf8");
}

ipcMain.handle("log-input", async (_event: IpcMainInvokeEvent, text: string) => {
  try {
    const timestamp = new Date().toISOString();
    const escapedText = `"${text.replace(/"/g, '""').replace(/\n/g, "\\n")}"`;
    const line = `${timestamp},${escapedText}\n`;
    fs.appendFileSync(csvPath, line, "utf8");
    return { success: true, path: csvPath };
  } catch (error) {
    console.log(error);
    return { success: false, path: csvPath };
  }
});

ipcMain.handle("get-csv-path", () => csvPath);

// Update Handlers
ipcMain.handle("check-for-updates", async () => {
  if (app.isPackaged) {
    manualCheckForUpdates();
    return { triggered: true };
  }
  const { dialog } = await import("electron");
  dialog.showMessageBox({
    type: "info",
    title: "Development Mode",
    message: "Updates are disabled in development mode.",
    detail: "Build and run the packaged app to test updates.",
  });
  return { triggered: false, reason: "Updates disabled in development mode" };
});

ipcMain.handle("get-update-settings", async () => {
  return getUpdateSettings();
});

ipcMain.handle(
  "set-update-settings",
  async (_event: IpcMainInvokeEvent, newSettings: { autoDownload?: boolean; titleBarStyle?: string }) => {
    const result = setUpdateSettings(newSettings);
    if (result.success && result.settings) {
      applyAutoDownload(result.settings.autoDownload);
    }
    return result;
  }
);

ipcMain.handle("get-update-log-path", async () => {
  return getLogFilePath();
});

ipcMain.handle("get-update-logs", async () => {
  return readLogFile();
});

// Node Handlers
function broadcastNodesChanged(nodes: Node[]): void {
  BrowserWindow.getAllWindows().forEach((win) => {
    win.webContents.send("nodes-changed", nodes);
  });
}

ipcMain.handle("nodes:get", async () => {
  return getNodes();
});

ipcMain.handle("nodes:add", async (_event: IpcMainInvokeEvent, node: Partial<Omit<Node, "id">>) => {
  const result = addNode(node);
  if (result.success && result.nodes) {
    broadcastNodesChanged(result.nodes);
  }
  return result;
});

ipcMain.handle("nodes:update", async (_event: IpcMainInvokeEvent, id: string, updates: Partial<Omit<Node, "id">>) => {
  const result = updateNode(id, updates);
  if (result.success && result.nodes) {
    broadcastNodesChanged(result.nodes);
  }
  return result;
});

ipcMain.handle("nodes:delete", async (_event: IpcMainInvokeEvent, id: string) => {
  const result = deleteNode(id);
  if (result.success && result.nodes) {
    broadcastNodesChanged(result.nodes);
  }
  return result;
});

// Sandbox State
ipcMain.handle("sandbox:get-state", async () => sandboxState);

// AI Agents Storage (persistence + key encryption live in ./agents;
// theme settings moved to ./settings)
ipcMain.handle("ai-agents:get", async () => {
  return readAgents();
});

// Note: writeAgents encrypts keys. A renderer-supplied full list would persist
// "" for keys it couldn't decrypt (apiKeyUnavailable) — acceptable since no
// renderer calls ai-agents:set today.
ipcMain.handle("ai-agents:set", async (_event: IpcMainInvokeEvent, agents: AIAgent[]) => {
  try {
    const err = validateAgentsListForActivation(agents);
    if (err) return { success: false, error: err };
    writeAgents(agents);
    return { success: true };
  } catch (error) {
    return { success: false, error: getErrorMessage(error) };
  }
});

ipcMain.handle("ai-agents:add", async (_event: IpcMainInvokeEvent, agent: AIAgent) => {
  try {
    // Stored (encrypted) form: keeps existing key blobs verbatim on rewrite.
    const agents = readAgentsStored();
    agents.push(agent);
    writeAgents(agents);
    const agentPath = path.join(agentsHistoryPath, agent.id.toString());
    fs.mkdirSync(agentPath, { recursive: true });
    return { success: true };
  } catch (error) {
    return { success: false, error: getErrorMessage(error) };
  }
});

ipcMain.handle("ai-agents:update", async (_event: IpcMainInvokeEvent, id: string, updates: Partial<Omit<AIAgent, "id">>) => {
  try {
    // Merge partial updates into the stored (encrypted) agents so blobs that
    // can't be decrypted here survive; a new plaintext updates.apiKey gets
    // encrypted by writeAgents.
    const agents = readAgentsStored();
    const index = agents.findIndex((a) => a.id === id);
    if (index === -1) {
      return { success: false, error: "Agent not found" };
    }
    const merged = { ...agents[index], ...updates };
    const err = validateActiveHypercycleAgent(merged);
    if (err) return { success: false, error: err };
    agents[index] = merged;
    writeAgents(agents);
    return { success: true };
  } catch (error) {
    return { success: false, error: getErrorMessage(error) };
  }
});

ipcMain.handle("ai-agents:delete", async (_event: IpcMainInvokeEvent, id: string) => {
  try {
    const agents = readAgentsStored();
    const filtered = agents.filter((a) => a.id !== id);
    writeAgents(filtered);
    return { success: true };
  } catch (error) {
    return { success: false, error: getErrorMessage(error) };
  }
});

ipcMain.handle("ai-agents:clear", async () => {
  try {
    writeAgents([]);
    return { success: true };
  } catch (error) {
    return { success: false, error: getErrorMessage(error) };
  }
});

// Gmail Integration
ipcMain.handle("gmail:sign-in", async () => {
  try {
    await authenticate();
    const profile = await getUserProfile();
    return { success: true, email: profile.emailAddress };
  } catch (error: any) {
    console.error("Gmail sign-in error:", error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle("gmail:sign-out", async () => {
  try {
    signOut();
    return { success: true };
  } catch (error: any) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("gmail:get-status", async () => {
  try {
    const authenticated = isAuthenticated();
    if (authenticated) {
      const profile = await getUserProfile();
      return { authenticated: true, email: profile.emailAddress };
    }
    return { authenticated: false };
  } catch (error: any) {
    return { authenticated: false, error: error.message };
  }
});

ipcMain.handle("gmail:get-emails", async (_event, count = 10) => {
  try {
    const emails = await getRecentEmails(count);
    return { success: true, emails };
  } catch (error: any) {
    console.error("Gmail fetch error:", error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle("gmail:get-email-details", async (_event, messageId) => {
  try {
    const email = await getEmailDetails(messageId);
    return { success: true, email };
  } catch (error: any) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("gmail:search-emails", async (_event, query, count = 10) => {
  try {
    const emails = await searchEmails(query, count);
    return { success: true, emails };
  } catch (error: any) {
    console.error("Gmail search error:", error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle("gmail:mark-read", async (_event, messageId) => {
  try {
    await markAsRead(messageId);
    return { success: true };
  } catch (error: any) {
    console.error("Gmail mark read error:", error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle("gmail:mark-unread", async (_event, messageId) => {
  try {
    await markAsUnread(messageId);
    return { success: true };
  } catch (error: any) {
    console.error("Gmail mark unread error:", error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle("gmail:get-auto-mark-read", () => {
  return { enabled: getGmailAutoMarkRead() };
});

ipcMain.handle("gmail:set-auto-mark-read", (_event, enabled) => {
  const result = setGmailAutoMarkRead(enabled);
  return { ...result, enabled: getGmailAutoMarkRead() };
});

// Web3 Config Handlers (direct access for UI)
ipcMain.handle("web3:get-config", async (event: IpcMainInvokeEvent) => {
  if (!isTrustedMainRenderer(event)) return null;
  return loadConfig();
});

ipcMain.handle("web3:update-config", async (event: IpcMainInvokeEvent, updates: Partial<Web3Config>) => {
  if (!isTrustedMainRenderer(event)) return { success: false, error: "FORBIDDEN" };
  try {
    const config = loadConfig();
    const prevTodaHost = config.networks.toda?.twinHostname?.trim() ?? "";
    if (updates.activeNetwork) setActiveNetwork(updates.activeNetwork);
    if (updates.safety) updateSafetySettings(updates.safety);

    const baseNetworks = config.networks;
    const networks: Record<string, NetworkConfig> = updates.networks
      ? Object.fromEntries(
          Object.entries({ ...baseNetworks, ...updates.networks }).map(([k, v]) => [
            k,
            { ...baseNetworks[k as NetworkId], ...v } as NetworkConfig,
          ]),
        ) as Record<NetworkId, NetworkConfig>
      : baseNetworks;

    const merged: Web3Config = {
      ...config,
      ...updates,
      networks,
      safety: { ...config.safety, ...(updates.safety || {}) },
    };
    saveConfig(merged);

    const todaNet = merged.networks.toda;
    const nextTodaHost = todaNet?.twinHostname?.trim() ?? "";
    if (todaNet && !nextTodaHost) {
      if (todaNet.twinInfoAddress) {
        todaNet.twinInfoAddress = "";
        saveConfig(merged);
      }
    } else if (hasTodaConfig() && prevTodaHost !== nextTodaHost) {
      const sr = await syncTodaTwinInfoAddressFromTwin();
      if (!sr.ok) {
        console.warn("[Web3] TODA Twin /info sync after hostname change:", sr.error);
      }
    }

    return { success: true };
  } catch (error: any) {
    return { success: false, error: error.message };
  }
});

// TODA Twin config (API key stored separately, encrypted)
ipcMain.handle("web3:save-toda-api-key", async (event: IpcMainInvokeEvent, apiKey: string) => {
  if (!isTrustedMainRenderer(event)) return { success: false, error: "FORBIDDEN" };
  try {
    if (!apiKey?.trim()) return { success: false, error: "API key is required." };
    const saved = saveTodaApiKey(apiKey.trim());
    if (saved && hasTodaConfig()) {
      const sr = await syncTodaTwinInfoAddressFromTwin();
      if (!sr.ok) {
        console.warn("[Web3] TODA Twin /info sync after API key save:", sr.error);
      }
    }
    return { success: saved };
  } catch {
    return { success: false, error: "Failed to save TODA API key." };
  }
});

ipcMain.handle("web3:delete-toda-api-key", async (event: IpcMainInvokeEvent) => {
  if (!isTrustedMainRenderer(event)) return { success: false, error: "FORBIDDEN" };
  const ok = deleteTodaApiKey();
  if (ok) clearTodaTwinInfoAddress();
  return { success: ok };
});

ipcMain.handle("web3:toda-has-config", async (event: IpcMainInvokeEvent) => {
  if (!isTrustedMainRenderer(event)) return { configured: false };
  return { configured: hasTodaConfig() };
});

ipcMain.handle("web3:sign-hypercycle-nonce", async (event: IpcMainInvokeEvent, nonce: string) => {
  if (!isTrustedMainRenderer(event)) return null;
  return signHypercycleNonceWithWallet(typeof nonce === "string" ? nonce : "");
});

// Web3 wallet import (secure paths — key never passes through renderer IPC)
function isValidPrivateKey(key: string): boolean {
  const trimmed = key.trim();
  if (!trimmed) return false;
  const hex = trimmed.startsWith("0x") ? trimmed.slice(2) : trimmed;
  return /^[a-fA-F0-9]{64}$/.test(hex);
}

ipcMain.handle("web3:import-from-clipboard", async (event: IpcMainInvokeEvent) => {
  if (!isTrustedMainRenderer(event)) return { success: false, error: "FORBIDDEN" };
  try {
    const text = clipboard.readText();
    if (!isValidPrivateKey(text)) {
      return { success: false, error: "Clipboard does not contain a valid Ethereum private key (64 hex chars, optional 0x prefix)." };
    }
    const ok = saveWalletKey(text.trim());
    if (ok) clipboard.clear();
    return { success: ok };
  } catch {
    return { success: false, error: "Failed to import from clipboard." };
  }
});

ipcMain.handle("web3:import-wallet-secure", async (event: IpcMainInvokeEvent, privateKey: string) => {
  if (!isTrustedSecureImportRenderer(event)) return { success: false, error: "FORBIDDEN" };
  try {
    if (!isValidPrivateKey(privateKey)) {
      return { success: false, error: "Invalid private key format." };
    }
    return { success: saveWalletKey(privateKey.trim()) };
  } catch {
    return { success: false, error: "Failed to save wallet." };
  }
});

const SECURE_IMPORT_HTML = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>Import Wallet</title><style>*{box-sizing:border-box}body{font-family:system-ui,sans-serif;background:#0f0f0f;color:#e5e5e5;padding:24px;margin:0;min-width:360px}h2{font-size:1rem;margin:0 0 16px;color:#a3a3a3}input{width:100%;padding:12px;background:#171717;border:1px solid #404040;border-radius:8px;color:#e5e5e5;font-family:monospace;font-size:13px;margin-bottom:12px}input:focus{outline:none;border-color:#6366f1}button{width:100%;padding:12px;background:#6366f1;border:none;border-radius:8px;color:#fff;font-weight:600;cursor:pointer}button:hover{background:#4f46e5}.hint{font-size:11px;color:#737373;margin-top:8px}</style></head><body><h2>Import private key</h2><p class="hint">Paste your key here. It is sent directly to the main process.</p><input type="password" id="key" placeholder="0x..." autocomplete="off"/><button id="submit">Import</button><script>document.getElementById("submit").onclick=async()=>{const k=document.getElementById("key").value.trim();if(!k)return;const b=document.getElementById("submit");b.disabled=true;try{const r=await window.secureWalletImport.submit(k);r.success?window.close():alert(r.error||"Import failed")}catch{alert("Import failed")}b.disabled=false}<\/script></body></html>`;

ipcMain.on("web3:wallet-imported", (event: IpcMainEvent) => {
  if (!isTrustedSecureImportRenderer(event)) {
    console.warn("[Web3 Security] Rejected wallet-imported event from untrusted renderer.");
    return;
  }
  mainWindow?.webContents.send("wallet:imported");
  // addonAPI.wallet:changed (wallet:read) — same trigger point as
  // the core-renderer "wallet:imported" notice above.
  broadcastAddonEvent("wallet:changed", { address: getWalletAddress() });
});

ipcMain.handle("web3:open-secure-import-window", async (event: IpcMainInvokeEvent) => {
  if (!isTrustedMainRenderer(event)) return { success: false, error: "FORBIDDEN" };

  if (secureImportWindow && !secureImportWindow.isDestroyed()) {
    secureImportWindow.focus();
    return { success: true };
  }

  const preloadPath = path.join(__dirname, "secure-wallet-import-preload.js");
  const win = new BrowserWindow({
    width: 420,
    height: 280,
    title: "Import Wallet",
    parent: mainWindow ?? undefined,
    modal: !!mainWindow,
    webPreferences: {
      preload: preloadPath,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  secureImportWindow = win;
  win.on("closed", () => {
    if (secureImportWindow === win) secureImportWindow = null;
  });
  win.setMenuBarVisibility(false);
  win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(SECURE_IMPORT_HTML));
  return { success: true };
});

// Theme Handlers
ipcMain.handle("themes:get", async () => {
  return readThemeSettings();
});

ipcMain.handle("themes:set", async (_event: IpcMainInvokeEvent, activeTheme: string) => {
  const success = writeThemeSettings({ activeTheme });
  if (success) {
    broadcastThemeToAddons(activeTheme);
  }
  return { success };
});

// Agent History Handlers
ipcMain.handle("ai-agents-history:get-all", async (_event: IpcMainInvokeEvent, agentId: string) => {
  return readAgentHistories(agentId);
});

ipcMain.handle("ai-agents-history:get", async (_event: IpcMainInvokeEvent, agentId: string, sessionId: string) => {
  return readAgentHistory(agentId, sessionId);
});

ipcMain.handle("ai-agents-history:save", async (_event: IpcMainInvokeEvent, chatSession: ChatSession) => {
  try {
    const success = writeAgentHistory(chatSession);
    return { success };
  } catch (error) {
    return { success: false, error: getErrorMessage(error) };
  }
});

ipcMain.handle("ai-agents-history:delete", async (_event: IpcMainInvokeEvent, agentId: string, sessionId: string) => {
  try {
    const success = deleteAgentHistory(agentId, sessionId);
    return { success };
  } catch (error) {
    return { success: false, error: getErrorMessage(error) };
  }
});

ipcMain.handle("ai-agents-history:delete-all", async (_event: IpcMainInvokeEvent, agentId: string) => {
  try {
    const success = deleteAllAgentHistories(agentId);
    return { success };
  } catch (error) {
    return { success: false, error: getErrorMessage(error) };
  }
});

// =============================================================================
// Vault Handlers
// =============================================================================

ipcMain.handle("vault:get-boxes", async (event: IpcMainInvokeEvent) => {
  requireTrustedMain(event);
  return getBoxes();
});

ipcMain.handle("vault:get-box", async (event: IpcMainInvokeEvent, id: string) => {
  requireTrustedMain(event);
  return getBox(id);
});

ipcMain.handle(
  "vault:add-box",
  async (event: IpcMainInvokeEvent, input: Partial<Omit<VaultBox, "id" | "createdAt" | "updatedAt">>) => {
    // §9 IPC trust boundary (write channel): only the main window's main
    // frame may create boxes. Addons have no vault channel by design.
    requireTrustedMain(event);
    return addBox(input);
  },
);

ipcMain.handle(
  "vault:update-box",
  async (event: IpcMainInvokeEvent, id: string, updates: Partial<Omit<VaultBox, "id" | "createdAt">>) => {
    requireTrustedMain(event);
    return updateBox(id, updates);
  },
);

ipcMain.handle("vault:delete-box", async (event: IpcMainInvokeEvent, id: string) => {
  requireTrustedMain(event);
  return deleteBox(id);
});

ipcMain.handle("vault:get-agent-boxes", async (event: IpcMainInvokeEvent, agentId: string) => {
  requireTrustedMain(event);
  return getAgentBoxes(agentId);
});

ipcMain.handle("vault:config-error", async (event: IpcMainInvokeEvent) => {
  requireTrustedMain(event);
  return vaultConfigError();
});

ipcMain.handle("vault:get-box-content", async (event: IpcMainInvokeEvent, boxId: string) => {
  requireTrustedMain(event);
  return getBoxContent(boxId);
});

ipcMain.handle(
  "vault:add-entry",
  async (event: IpcMainInvokeEvent, boxId: string, input: { content: string; label?: string }) => {
    requireTrustedMain(event);
    return addEntry(boxId, input);
  },
);

ipcMain.handle(
  "vault:update-entry",
  async (event: IpcMainInvokeEvent, boxId: string, entryId: string, updates: { content?: string; label?: string }) => {
    requireTrustedMain(event);
    return updateEntry(boxId, entryId, updates);
  },
);

ipcMain.handle(
  "vault:delete-entry",
  async (event: IpcMainInvokeEvent, boxId: string, entryId: string) => {
    requireTrustedMain(event);
    return deleteEntry(boxId, entryId);
  },
);

// Bucket bridge (addon bucket → Vault import). §9 IPC trust boundary: both
// channels are user-only — calls from any sender/frame other than the main
// window's main frame are rejected before any bucket read or vault write.
// The request is still untrusted renderer input; importBucketToVault
// re-validates it before any read/write (§7).
ipcMain.handle("vault:list-importable-buckets", async (event: IpcMainInvokeEvent) => {
  requireTrustedMain(event);
  return listImportableBuckets();
});

ipcMain.handle(
  "vault:import-bucket",
  async (event: IpcMainInvokeEvent, request: unknown) => {
    if (!isTrustedMainRenderer(event)) return { success: false, error: "FORBIDDEN" };
    return importBucketToVault(request);
  },
);

// Vault proposal queue (vault-proposal-workflow-design, WP2). Both channels
// are user-only (design §5): the queue is reviewed and decided by the user in
// the main window's main frame. Agents have no path to these channels — they
// submit through the vault tool module, which calls proposeEntry directly in
// the main process and exposes no listing or decision capability.
ipcMain.handle(
  "vault:list-proposals",
  async (event: IpcMainInvokeEvent, status: unknown) => {
    if (!isTrustedMainRenderer(event)) return [];
    // Optional status filter from the renderer — validated before use.
    if (
      status !== undefined &&
      status !== "pending" &&
      status !== "approved" &&
      status !== "rejected"
    ) {
      return [];
    }
    const proposals = listProposals();
    return status ? proposals.filter((p) => p.status === status) : proposals;
  },
);

ipcMain.handle(
  "vault:decide-proposal",
  async (event: IpcMainInvokeEvent, proposalId: unknown, decision: unknown) => {
    // §5 IPC trust boundary: only the main window's main frame may decide.
    // Incoming data is validated here before the queue is touched;
    // decideProposal re-validates queue state (TTL, current status).
    if (!isTrustedMainRenderer(event)) return { success: false, error: "FORBIDDEN" };
    if (typeof proposalId !== "string" || proposalId.length === 0) {
      return { success: false, error: "Missing proposalId" };
    }
    if (decision !== "approve" && decision !== "reject") {
      return { success: false, error: "Decision must be 'approve' or 'reject'" };
    }
    return decideProposal(proposalId, decision);
  },
);

// =============================================================================
// Media Handlers — safe base64 delivery for tool-generated media
// =============================================================================

/**
 * Read a mosaic-media:// file from disk and return it as a data: URI.
 * The renderer never gets raw filesystem access — only sanitized base64 data.
 */
ipcMain.handle("media:read-as-data-uri", async (_event, mediaUrl: string) => {
  try {
    // Strip protocol prefix  — "mosaic-media://filename.png" → "filename.png"
    const filename = mediaUrl.replace(/^mosaic-media:\/\//, "");
    const mediaDir = path.join(app.getPath("userData"), "mosaic-media");
    const filePath = path.join(mediaDir, path.normalize(filename));

    // Directory traversal guard
    if (!filePath.startsWith(mediaDir + path.sep) && filePath !== mediaDir) {
      console.error("[Media] Directory traversal attempt blocked:", filename);
      return { success: false, error: "Access denied" };
    }

    if (!fs.existsSync(filePath)) {
      return { success: false, error: "File not found" };
    }

    const buffer = fs.readFileSync(filePath);
    const ext = path.extname(filename).toLowerCase().replace(".", "");
    const mimeTypes: Record<string, string> = {
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      gif: "image/gif",
      webp: "image/webp",
      svg: "image/svg+xml",
    };
    const mimeType = mimeTypes[ext] ?? "image/png";
    const dataUri = `data:${mimeType};base64,${buffer.toString("base64")}`;
    return { success: true, dataUri };
  } catch (error: any) {
    console.error("[Media] Failed to read media file:", error.message);
    return { success: false, error: error.message };
  }
});

ipcMain.handle("media:get-auto-display", () => {
  return { enabled: getAutoDisplayMedia() };
});

ipcMain.handle("media:set-auto-display", (_event, enabled: boolean) => {
  const result = setAutoDisplayMedia(enabled);
  return { ...result, enabled: getAutoDisplayMedia() };
});

// =============================================================================
// Sidebar Tab Visibility
// =============================================================================

function broadcastTabPrefsChanged(visibility: Record<string, boolean>): void {
  BrowserWindow.getAllWindows().forEach((win) => {
    win.webContents.send("tab-prefs:changed", visibility);
  });
}

ipcMain.handle("tab-prefs:get", () => {
  return getTabVisibility();
});

ipcMain.handle(
  "tab-prefs:set-visibility",
  (_event: IpcMainInvokeEvent, tabId: string, visible: boolean) => {
    const result = setTabVisibility(tabId, visible);
    if (result.success) {
      broadcastTabPrefsChanged(getTabVisibility());
    }
    return result;
  },
);

// =============================================================================
// Addon lifecycle broadcast — tells the main app renderer (Sidebar,
// AddonHostView), not addon webviews, that installed/activated/tab state may
// have changed. Addon webviews get their own, differently-scoped pushes via
// addon-api:event (webviews.ts's broadcastAddonEvent).
// =============================================================================

function broadcastAddonsChanged(): void {
  BrowserWindow.getAllWindows().forEach((win) => {
    win.webContents.send("addons:changed", listAddonTabs());
  });
  // Every path that changes what an addon declares, or whether it is active,
  // already calls this — so proposals are recomputed here rather than at each
  // of those call sites, where one would eventually be missed.
  broadcastBucketProposals();
}

/**
 * A proposal is a fact about what two addons currently declare, so it is
 * always recomputed and never remembered: anything that changes a manifest, a
 * grant or an activation invalidates the previous list.
 */
function broadcastBucketProposals(): void {
  const proposals = listBucketProposals();
  if (proposals.length === 0) return;
  BrowserWindow.getAllWindows().forEach((win) => {
    win.webContents.send("addons:bucket-proposals", proposals);
  });
}
