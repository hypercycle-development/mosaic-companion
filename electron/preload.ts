import { gmailAPI } from "./integrations/gmail/gmailAPI";
import { mcpAPI, osAPI } from "./integrations/mcp/MCPAPI";
import { chatAPI } from "./integrations/chat/CHATAPI";
import { contextBridge, ipcRenderer, IpcRendererEvent } from "electron";
import "./integrations/mosaicbot/src/preload";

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

interface AIAgent {
  id: string;
  name: string;
  [key: string]: unknown;
}

interface ChatSession {
  id: string;
  agentId: string;
  [key: string]: unknown;
}

interface UpdateSettings {
  autoDownload?: boolean;
  titleBarStyle?: string;
}

// =============================================================================
// Expose API to Renderer
// =============================================================================

contextBridge.exposeInMainWorld("electronAPI", {
  logInput: (text: string) => ipcRenderer.invoke("log-input", text),
  getCsvPath: () => ipcRenderer.invoke("get-csv-path"),
  checkForUpdates: () => ipcRenderer.invoke("check-for-updates"),
  getUpdateSettings: () => ipcRenderer.invoke("get-update-settings"),
  setUpdateSettings: (settings: UpdateSettings) =>
    ipcRenderer.invoke("set-update-settings", settings),
  getUpdateLogs: () => ipcRenderer.invoke("get-update-logs"),
  getUpdateLogPath: () => ipcRenderer.invoke("get-update-log-path"),
  restartWindow: () => ipcRenderer.invoke("restart-window"),
  showTitleBarConfirm: () => ipcRenderer.invoke("show-title-bar-confirm"),
  nodes: {
    get: () => ipcRenderer.invoke("nodes:get"),
    add: (node: Partial<Omit<Node, "id">>) =>
      ipcRenderer.invoke("nodes:add", node),
    update: (id: string, updates: Partial<Omit<Node, "id">>) =>
      ipcRenderer.invoke("nodes:update", id, updates),
    delete: (id: string) => ipcRenderer.invoke("nodes:delete", id),
    onChanged: (callback: (nodes: Node[]) => void) => {
      ipcRenderer.on(
        "nodes-changed",
        (_event: IpcRendererEvent, nodes: Node[]) => callback(nodes),
      );
      // Return cleanup
      return () => ipcRenderer.removeAllListeners("nodes-changed");
    },
  },
  aiAgents: {
    get: () => ipcRenderer.invoke("ai-agents:get"),
    set: (agents: AIAgent[]) => ipcRenderer.invoke("ai-agents:set", agents),
    add: (agent: Omit<AIAgent, "id">) =>
      ipcRenderer.invoke("ai-agents:add", agent),
    update: (id: string, updates: Partial<Omit<AIAgent, "id">>) =>
      ipcRenderer.invoke("ai-agents:update", id, updates),
    delete: (id: string) => ipcRenderer.invoke("ai-agents:delete", id),
    clear: () => ipcRenderer.invoke("ai-agents:clear"),
  },
  themes: {
    get: () => ipcRenderer.invoke("themes:get"),
    set: (activeTheme: string) => ipcRenderer.invoke("themes:set", activeTheme),
  },
  aiAgentsHistory: {
    getAll: (agentId: string) =>
      ipcRenderer.invoke("ai-agents-history:get-all", agentId),
    get: (agentId: string, sessionId: string) =>
      ipcRenderer.invoke("ai-agents-history:get", agentId, sessionId),
    save: (chatSession: ChatSession) =>
      ipcRenderer.invoke("ai-agents-history:save", chatSession),
    delete: (agentId: string, sessionId: string) =>
      ipcRenderer.invoke("ai-agents-history:delete", agentId, sessionId),
    deleteAll: (agentId: string) =>
      ipcRenderer.invoke("ai-agents-history:delete-all", agentId),
  },
  // The key store. Every channel is refused unless it comes from the main
  // window's main frame, so none of this is reachable from an add-on.
  //
  // `unlock()` opens the data key and holds it; a value is decrypted only when
  // something needs one, and once per session rather than once per secret. On
  // a machine whose keychain holds the wrap it opens SILENTLY at launch and the
  // renderer never has to ask — which is why the prompt below exists only for
  // the machines where it does.
  keystore: {
    state: () => ipcRenderer.invoke("secrets:state"),
    /** For a machine that cannot protect a store on its own: make one. */
    create: (passphrase: string) => ipcRenderer.invoke("secrets:create", passphrase),
    /** A generated passphrase. Call it again for another. */
    suggest: (kind: "words" | "characters", count?: number) =>
      ipcRenderer.invoke("secrets:suggest", kind, count),
    /** No argument is the silent keychain attempt; a string is the user's. */
    unlock: (passphrase?: string) => ipcRenderer.invoke("secrets:unlock", passphrase),
    lock: () => ipcRenderer.invoke("secrets:lock"),
    setPassphrase: (passphrase: string) =>
      ipcRenderer.invoke("secrets:set-passphrase", passphrase),
    /** The way out of a store wrapped by something that is not protection. */
    rewrap: (passphrase: string) => ipcRenderer.invoke("secrets:rewrap", passphrase),
    backupReadiness: () => ipcRenderer.invoke("secrets:backup-readiness"),
    /** Written main-side to a file the user chooses. The bytes never come here. */
    exportBackup: () => ipcRenderer.invoke("secrets:export"),
    inspectBackup: (passphrase: string) =>
      ipcRenderer.invoke("secrets:inspect-backup", passphrase),
    reveal: (id: string) => ipcRenderer.invoke("secrets:reveal", id),
  },
  mcpAPI,
  osAPI,
  gmail: gmailAPI,
  tools: {
    execute: (
      fullName: string,
      args: Record<string, unknown>,
      context?: { agentId?: string; turnHandle?: string },
    ) => ipcRenderer.invoke("tools:execute", fullName, args, context),
    listModules: () => ipcRenderer.invoke("tools:list-modules"),
    getSystemPrompt: () => ipcRenderer.invoke("tools:get-system-prompt"),
    getActionPatterns: () => ipcRenderer.invoke("tools:get-action-patterns"),
  },
  // Agent turns. `open` returns an opaque handle to pass as
  // `context.turnHandle` on `tools:execute`; the main process resolves it to
  // the agent. A handle only works from the window that opened it.
  turns: {
    open: (agentId: string) => ipcRenderer.invoke("turns:open", agentId),
    close: (handle: string) => ipcRenderer.invoke("turns:close", handle),
  },
  // Linux AppImage sandbox state (read-only)
  sandbox: {
    getState: () => ipcRenderer.invoke("sandbox:get-state"),
  },
  // Tool sandbox management (WASM tools)
  toolSandbox: {
    inspectManifest: (wasmPath: string) =>
      ipcRenderer.invoke("toolSandbox:inspectManifest", wasmPath),
    install: (wasmPath: string, approval: { approved: boolean }) =>
      ipcRenderer.invoke("toolSandbox:install", wasmPath, approval),
    update: (wasmPath: string, approval: { approved: boolean }) =>
      ipcRenderer.invoke("toolSandbox:update", wasmPath, approval),
    uninstall: (toolId: string) =>
      ipcRenderer.invoke("toolSandbox:uninstall", toolId),
    launch: (toolId: string) =>
      ipcRenderer.invoke("toolSandbox:launch", toolId),
    stop: (toolId: string) =>
      ipcRenderer.invoke("toolSandbox:stop", toolId),
    listInstalled: () =>
      ipcRenderer.invoke("toolSandbox:listInstalled"),
    listRunning: () =>
      ipcRenderer.invoke("toolSandbox:listRunning"),
    setPinned: (toolId: string, pinned: boolean) =>
      ipcRenderer.invoke("toolSandbox:setPinned", toolId, pinned),
    setInput: (toolId: string, key: string, value: string) =>
      ipcRenderer.invoke("toolSandbox:setInput", toolId, key, value),
    deleteInput: (toolId: string, key: string) =>
      ipcRenderer.invoke("toolSandbox:deleteInput", toolId, key),
    getInputStatus: (toolId: string) =>
      ipcRenderer.invoke("toolSandbox:getInputStatus", toolId),
    isAvailable: () =>
      ipcRenderer.invoke("toolSandbox:isAvailable"),
    renderPanel: (toolId: string, panelId: string, context?: Record<string, unknown>) =>
      ipcRenderer.invoke("toolSandbox:renderPanel", toolId, panelId, context),
    callFunction: (toolId: string, functionName: string, args: Record<string, unknown>) =>
      ipcRenderer.invoke("toolSandbox:callFunction", toolId, functionName, args),
  },
  // Chronicle (tool activity log)
  chronicle: {
    read: (toolId: string, query?: Record<string, unknown>) =>
      ipcRenderer.invoke("chronicle:read", toolId, query),
    hasEntries: (toolId: string) =>
      ipcRenderer.invoke("chronicle:hasEntries", toolId),
  },
  // File dialog
  dialog: {
    openFile: (options?: { filters?: Array<{ name: string; extensions: string[] }> }) =>
      ipcRenderer.invoke("dialog:open-file", options),
    openDirectory: () => ipcRenderer.invoke("dialog:open-directory"),
  },
  // Window controls (for custom title bar)
  window: {
    minimize: () => ipcRenderer.invoke("window:minimize"),
    maximize: () => ipcRenderer.invoke("window:maximize"),
    close: () => ipcRenderer.invoke("window:close"),
    isMaximized: () => ipcRenderer.invoke("window:is-maximized"),
  },
  // Web3 wallet & address book bridge
  trading: {
    saveWallet: (key: string) =>
      ipcRenderer.invoke("tools:execute", "web3:save-wallet", {
        privateKey: key,
      }),
    importFromClipboard: () =>
      ipcRenderer.invoke("web3:import-from-clipboard"),
    deleteWallet: () =>
      ipcRenderer.invoke("tools:execute", "web3:delete-wallet", {}),
    walletExists: () =>
      ipcRenderer.invoke("tools:execute", "web3:wallet-exists", {}),
    getAddress: () =>
      ipcRenderer.invoke("tools:execute", "web3:get_wallet_address", {}),
  },
  web3: {
    // Wallet
    getAddress: () =>
      ipcRenderer.invoke("tools:execute", "web3:get_wallet_address", {}),
    getBalance: (address?: string) =>
      ipcRenderer.invoke("tools:execute", "web3:get_wallet_balance", {
        address,
      }),
    // Address book
    getContacts: () =>
      ipcRenderer.invoke("tools:execute", "web3:list_saved_wallets", {}),
    saveContact: (name: string, address: string) =>
      ipcRenderer.invoke("tools:execute", "web3:save_wallet_contact", {
        name,
        address,
      }),
    deleteContact: (id: string) =>
      ipcRenderer.invoke("tools:execute", "web3:delete_wallet_contact", { id }),
    lookupContact: (name: string) =>
      ipcRenderer.invoke("tools:execute", "web3:lookup_saved_wallet", { name }),
    // Network
    getNetworkInfo: () =>
      ipcRenderer.invoke("tools:execute", "web3:get_network_info", {}),
    switchNetwork: (network: string) =>
      ipcRenderer.invoke("tools:execute", "web3:switch_network", { network }),
    // Token on-chain lookup
    lookupToken: (contractAddress: string) =>
      ipcRenderer.invoke("tools:execute", "web3:lookup_token_onchain", {
        contractAddress,
      }),
    // Config (direct IPC — not through tool registry, needs dedicated handler)
    getConfig: () => ipcRenderer.invoke("web3:get-config"),
    updateConfig: (updates: Record<string, unknown>) =>
      ipcRenderer.invoke("web3:update-config", updates),
    importFromClipboard: () =>
      ipcRenderer.invoke("web3:import-from-clipboard"),
    openSecureImportWindow: () =>
      ipcRenderer.invoke("web3:open-secure-import-window"),
    onWalletImported: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on("wallet:imported", handler);
      return () => ipcRenderer.removeListener("wallet:imported", handler);
    },
    // TODA
    saveTodaApiKey: (apiKey: string) =>
      ipcRenderer.invoke("web3:save-toda-api-key", apiKey),
    deleteTodaApiKey: () => ipcRenderer.invoke("web3:delete-toda-api-key"),
    todaHasConfig: () => ipcRenderer.invoke("web3:toda-has-config"),
    signHypercycleNonce: (nonce: string) =>
      ipcRenderer.invoke("web3:sign-hypercycle-nonce", nonce),
  },
  // HyperInsight is no longer a core plugin — it moved
  // wholesale into its own addon (main + renderer), reached through
  // addonAPI.invoke from inside its own webview, not window.electronAPI.
  // There is no core handler left to back a `hyperinsight` group here.
  // AIM Nodes — core's own local node registry / AIM data cache and payment
  // interception. Moved out of the `hyperinsight` group: none of this
  // is HyperInsight-API-specific, and aim-nodes stays core permanently even
  // after the HyperInsight addon migration. IPC channel names
  // (`aimnodes:*`) are unchanged — only which preload group exposes them.
  aimNodes: {
    saveNodeData: (license: string, data: any) => ipcRenderer.invoke("aimnodes:save-node-data", license, data),
    deleteNodeData: (license: string) => ipcRenderer.invoke("aimnodes:delete-node-data", license),
    getSavedAims: (license?: string) => ipcRenderer.invoke("aimnodes:get-saved-aims", license),
    handlePayment: (paymentData: any) => ipcRenderer.invoke("aimnodes:handle-payment", paymentData),
  },
  // Media — safe data: URI delivery for tool-generated media files
  media: {
    readAsDataUri: (mediaUrl: string) => ipcRenderer.invoke("media:read-as-data-uri", mediaUrl),
    getAutoDisplay: () => ipcRenderer.invoke("media:get-auto-display"),
    setAutoDisplay: (enabled: boolean) => ipcRenderer.invoke("media:set-auto-display", enabled),
  },
  // Addon management (renderer-side management bridge)
  addons: {
    list: () => ipcRenderer.invoke("addons:list"),
    listTabs: () => ipcRenderer.invoke("addons:list-tabs"),
    activate: (id: string) => ipcRenderer.invoke("addons:activate", id),
    deactivate: (id: string) => ipcRenderer.invoke("addons:deactivate", id),
    setEnabled: (id: string, enabled: boolean) => ipcRenderer.invoke("addons:set-enabled", id, enabled),
    installDev: (devPath: string) => ipcRenderer.invoke("addons:install-dev", devPath),
    getPreloadPath: () => ipcRenderer.invoke("addons:get-preload-path"),
    // Registry/installer surface
    fetchCatalogue: () => ipcRenderer.invoke("addons:fetch-catalogue"),
    catalogueStaleness: () => ipcRenderer.invoke("addons:catalogue-staleness"),
    install: (id: string) => ipcRenderer.invoke("addons:install", id),
    installConfirm: (id: string, acceptedPermissions: string[]) =>
      ipcRenderer.invoke("addons:install-confirm", id, acceptedPermissions),
    uninstall: (id: string, opts: { keepSettings: boolean; keepData: boolean }) =>
      ipcRenderer.invoke("addons:uninstall", id, opts),
    getDataSize: (id: string) => ipcRenderer.invoke("addons:get-data-size", id),
    bucketProposals: () => ipcRenderer.invoke("addons:bucket-proposals"),
    bucketDeclined: () => ipcRenderer.invoke("addons:bucket-declined"),
    bucketGrantDecide: (readerId: string, owner: string, bucket: string, decision: "connect" | "decline") =>
      ipcRenderer.invoke("addons:bucket-grant-decide", readerId, owner, bucket, decision),
    bucketGrantRevoke: (readerId: string, owner: string, bucket: string) =>
      ipcRenderer.invoke("addons:bucket-grant-revoke", readerId, owner, bucket),
    onBucketProposals: (handler: (proposals: unknown[]) => void) => {
      const listener = (_e: IpcRendererEvent, proposals: unknown[]) => handler(proposals);
      ipcRenderer.on("addons:bucket-proposals", listener);
      return () => ipcRenderer.removeListener("addons:bucket-proposals", listener);
    },
    upgrade: (id: string, acceptedPermissions?: string[]) =>
      ipcRenderer.invoke("addons:upgrade", id, acceptedPermissions),
    setVisibilityLink: (id: string, linked: boolean) => ipcRenderer.invoke("addons:set-visibility-link", id, linked),
    setUpdateCheckMode: (id: string, mode: "manual" | "automatic") =>
      ipcRenderer.invoke("addons:set-update-check-mode", id, mode),
    // One-time notice after the HyperInsight auto-install
    // migration; true only on the launch that actually performed it.
    wasHyperInsightJustMigrated: () => ipcRenderer.invoke("addons:was-hyperinsight-just-migrated"),
    onChanged: (callback: (tabs: unknown[]) => void) => {
      const handler = (_event: IpcRendererEvent, tabs: unknown[]) => callback(tabs);
      ipcRenderer.on("addons:changed", handler);
      return () => ipcRenderer.removeListener("addons:changed", handler);
    },
    onTitleChanged: (callback: (data: { addonId: string; title: string }) => void) => {
      const handler = (_event: IpcRendererEvent, data: { addonId: string; title: string }) => callback(data);
      ipcRenderer.on("addons:title-changed", handler);
      return () => ipcRenderer.removeListener("addons:title-changed", handler);
    },
    onMediaAccess: (callback: (data: { addonId: string; active: boolean }) => void) => {
      const handler = (_event: IpcRendererEvent, data: { addonId: string; active: boolean }) => callback(data);
      ipcRenderer.on("addons:media-access", handler);
      return () => ipcRenderer.removeListener("addons:media-access", handler);
    },
  },
  // Sidebar tab visibility preferences
  tabPrefs: {
    get: () => ipcRenderer.invoke("tab-prefs:get"),
    setVisibility: (tabId: string, visible: boolean) =>
      ipcRenderer.invoke("tab-prefs:set-visibility", tabId, visible),
    onChanged: (callback: (visibility: Record<string, boolean>) => void) => {
      const handler = (
        _event: IpcRendererEvent,
        visibility: Record<string, boolean>,
      ) => callback(visibility);
      ipcRenderer.on("tab-prefs:changed", handler);
      return () => ipcRenderer.removeListener("tab-prefs:changed", handler);
    },
  },
  // JIT Payments plugin
  paymentsJit: {
    onRequestApproval: (handler: (data: any) => void) => {
      const wrappedHandler = (_event: IpcRendererEvent, data: any) => handler(data);
      ipcRenderer.on('payments-jit:request_approval', wrappedHandler);
      return () => ipcRenderer.removeListener('payments-jit:request_approval', wrappedHandler);
    },
    approveResult: (requestId: string, approved: boolean) =>
      ipcRenderer.invoke('payments-jit:approve_tx_result', { requestId, approved }),
  },
  // IDE integration
  ide: {
    fs: {
      readDir: (dirPath: string) => ipcRenderer.invoke("ide:fs:read-dir", dirPath),
      readFile: (filePath: string) => ipcRenderer.invoke("ide:fs:read-file", filePath),
      writeFile: (filePath: string, content: string) => ipcRenderer.invoke("ide:fs:write-file", filePath, content),
      createFile: (filePath: string, content?: string) => ipcRenderer.invoke("ide:fs:create-file", filePath, content),
      createDir: (dirPath: string) => ipcRenderer.invoke("ide:fs:create-dir", dirPath),
      delete: (targetPath: string) => ipcRenderer.invoke("ide:fs:delete", targetPath),
      rename: (oldPath: string, newPath: string) => ipcRenderer.invoke("ide:fs:rename", oldPath, newPath),
      stat: (targetPath: string) => ipcRenderer.invoke("ide:fs:stat", targetPath),
      openFolder: () => ipcRenderer.invoke("ide:fs:open-folder"),
    },
    // What the editor is allowed to reach, and the user's say in it. A
    // default rather than a wall: see electron/integrations/ide/boundary.ts.
    access: {
      get: () => ipcRenderer.invoke("ide:access:get"),
      set: (level: "protected" | "secrets" | "open") => ipcRenderer.invoke("ide:access:set", level),
    },
    pty: {
      create: (cwd: string) => ipcRenderer.invoke("ide:pty:create", cwd),
      write: (id: string, data: string) => ipcRenderer.invoke("ide:pty:write", id, data),
      resize: (id: string, cols: number, rows: number) => ipcRenderer.invoke("ide:pty:resize", id, cols, rows),
      destroy: (id: string) => ipcRenderer.invoke("ide:pty:destroy", id),
      onData: (callback: (data: { id: string; data: string }) => void) => {
        const handler = (_e: IpcRendererEvent, data: { id: string; data: string }) => callback(data);
        ipcRenderer.on("ide:pty:data", handler);
        return () => ipcRenderer.removeListener("ide:pty:data", handler);
      },
      onExit: (callback: (data: { id: string; code: number }) => void) => {
        const handler = (_e: IpcRendererEvent, data: { id: string; code: number }) => callback(data);
        ipcRenderer.on("ide:pty:exit", handler);
        return () => ipcRenderer.removeListener("ide:pty:exit", handler);
      },
    },
    project: {
      getRecent: () => ipcRenderer.invoke("ide:project:get-recent"),
      saveRecent: (projectPath: string) => ipcRenderer.invoke("ide:project:save-recent", projectPath),
      getGitStatus: (cwd: string) => ipcRenderer.invoke("ide:project:get-git-status", cwd),
      getGitBranch: (cwd: string) => ipcRenderer.invoke("ide:project:get-git-branch", cwd),
    },
  },
  // Vault (named boxes & agent access)
  vault: {
    getBoxes: () => ipcRenderer.invoke("vault:get-boxes"),
    getBox: (id: string) => ipcRenderer.invoke("vault:get-box", id),
    addBox: (input: {
      name: string;
      description?: string;
      sourceType?: string;
    }) => ipcRenderer.invoke("vault:add-box", input),
    updateBox: (
      id: string,
      updates: { name?: string; description?: string; sourceType?: string },
    ) => ipcRenderer.invoke("vault:update-box", id, updates),
    deleteBox: (id: string) => ipcRenderer.invoke("vault:delete-box", id),
    getAgentBoxes: (agentId: string) =>
      ipcRenderer.invoke("vault:get-agent-boxes", agentId),
    configError: () => ipcRenderer.invoke("vault:config-error"),
    // Content
    getBoxContent: (boxId: string) =>
      ipcRenderer.invoke("vault:get-box-content", boxId),
    addEntry: (boxId: string, input: { content: string; label?: string }) =>
      ipcRenderer.invoke("vault:add-entry", boxId, input),
    updateEntry: (
      boxId: string,
      entryId: string,
      updates: { content?: string; label?: string },
    ) => ipcRenderer.invoke("vault:update-entry", boxId, entryId, updates),
    deleteEntry: (boxId: string, entryId: string) =>
      ipcRenderer.invoke("vault:delete-entry", boxId, entryId),
    onChanged: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on("vault:changed", handler);
      return () => ipcRenderer.removeListener("vault:changed", handler);
    },
    onOpen: (callback: (payload: { boxId: string; tab?: "access" | "content" }) => void) => {
      const handler = (_event: IpcRendererEvent, payload: { boxId: string; tab?: "access" | "content" }) =>
        callback(payload);
      ipcRenderer.on("vault:open", handler);
      return () => ipcRenderer.removeListener("vault:open", handler);
    },
  },
  // Grants — folder access held by agents and addons. Making one is two calls:
  // `pickFolder` opens the picker in the main process and is the only way a
  // path becomes grantable, then `create` names the holders.
  grants: {
    list: () => ipcRenderer.invoke("grants:list"),
    revoke: (id: string) => ipcRenderer.invoke("grants:revoke", id),
    pickFolder: () => ipcRenderer.invoke("grants:pick-folder"),
    // Call this when the user backs out of naming holders: the pick is
    // permission for the grant they were making, and they stopped making it.
    forgetPick: () => ipcRenderer.invoke("grants:forget-pick"),
    create: (folder: string, holders: { type: string; id: string }[]) =>
      ipcRenderer.invoke("grants:create", folder, holders),
  },
});

contextBridge.exposeInMainWorld("chatAPI", chatAPI);
