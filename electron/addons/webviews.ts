/**
 * webContents ↔ addonId identity map, and the main-process attach guards
 * that make it trustworthy (the security core). The renderer
 * never states which addon it is; the only place an addonId is ever attached
 * to a webContents is here, at `did-attach-webview` time, driven by the
 * `mosaic-addon://<id>/...` URL the *main process* validated in
 * `will-attach-webview` — never by anything the guest page can influence
 * after that point. `electron/addons/api/index.ts`'s dispatcher resolves
 * identity purely by looking up `event.sender.id` in this map.
 */

import path from "path";
import type { BrowserWindow, WebContents } from "electron";
import { isAddonActivated } from "./loader";
import { registerAddonProtocolForSession } from "./protocol";

const ADDON_PROTOCOL_PREFIX = "mosaic-addon://";

/**
 * Absolute filesystem path to the compiled addon preload — resolves inside
 * app.asar via __dirname, same pattern as the existing preload paths in
 * main.ts. Empirically (Electron 39), both `webPreferences.preload` set
 * programmatically here AND the `<webview preload="">` JSX attribute reject
 * a `file://` URL ("preload script must have absolute path" — a hard main
 * process error, not a warning); a plain absolute OS path is what both
 * actually want, despite some Electron docs/examples showing a file: URL.
 */
export const ADDON_PRELOAD_PATH = path.join(__dirname, "addon-preload.js");

interface AddonWebContentsEntry {
  addonId: string;
  webContents: WebContents;
  subscribedChannels: Set<string>;
}

/** Keyed by webContents.id — the only identity the dispatcher ever trusts. */
const registry = new Map<number, AddonWebContentsEntry>();

export function registerAddonWebContents(webContents: WebContents, addonId: string): void {
  registry.set(webContents.id, { addonId, webContents, subscribedChannels: new Set() });
}

export function unregisterAddonWebContents(webContentsId: number): void {
  registry.delete(webContentsId);
}

export function getAddonIdForSender(webContentsId: number): string | undefined {
  return registry.get(webContentsId)?.addonId;
}

export function subscribeChannel(webContentsId: number, channel: string): void {
  registry.get(webContentsId)?.subscribedChannels.add(channel);
}

export function unsubscribeChannel(webContentsId: number, channel: string): void {
  registry.get(webContentsId)?.subscribedChannels.delete(channel);
}

/**
 * Push `{ channel, payload }` as `addon-api:event` to every registered addon
 * webContents subscribed to `channel` — filtered so a subscription never
 * leaks another addon's traffic. Pass `onlyAddonId` for addon-scoped pushes
 * (`self:<name>`, ctx.events.send).
 */
export function broadcastAddonEvent(
  channel: string,
  payload: unknown,
  opts?: { onlyAddonId?: string; onlyAddonIds?: ReadonlySet<string> },
): void {
  for (const entry of registry.values()) {
    if (opts?.onlyAddonId && entry.addonId !== opts.onlyAddonId) continue;
    // A set, for a channel whose recipients are computed per emit rather than
    // being one known addon — bucket:changed goes to whoever currently holds a
    // grant, which is neither "everyone subscribed" nor a single addon.
    if (opts?.onlyAddonIds && !opts.onlyAddonIds.has(entry.addonId)) continue;
    if (!entry.subscribedChannels.has(channel)) continue;
    if (entry.webContents.isDestroyed()) continue;
    entry.webContents.send("addon-api:event", { channel, payload });
  }
}

/**
 * Installs the `will-attach-webview` / `did-attach-webview` guards on
 * the main app window. Main-process enforcement — the renderer's webview
 * attributes (`preload`, `webpreferences`, …) are never trusted; every
 * addon webview gets contextIsolation/sandbox/nodeIntegration and the addon
 * preload forced here, regardless of what the tag asked for. Every
 * *non*-addon webview (the existing external-site BrowserView) has its
 * preload stripped — a deliberate behavior change worth its own test, since
 * nothing should ever get the addon (or any) preload by accident.
 */
export function installWebviewAttachGuards(win: BrowserWindow): void {
  // Ids pushed by will-attach-webview, consumed by did-attach-webview. This is
  // NOT treated as a trusted FIFO: will-attach gives no webContents handle, so
  // a plain webview attaching in between, or an addon attach that never
  // reaches did-attach, can shift the queue. did-attach therefore re-derives
  // the id from the guest's own `mosaic-addon://<id>/...` URL — the same URL
  // class will-attach already validated — and only registers when the two
  // agree. A mismatched head is dropped and skipped, so a wrong webContents is
  // never registered under an addon identity (fail closed).
  const pendingAttach: string[] = [];

  win.webContents.on("will-attach-webview", (event, webPreferences, params) => {
    if (params.src?.startsWith(ADDON_PROTOCOL_PREFIX)) {
      let id: string;
      try {
        id = new URL(params.src).host;
      } catch {
        // Renderer-controlled src; a malformed URL must not throw in the main
        // process. Refuse the attach entirely.
        event.preventDefault();
        return;
      }
      if (!id || !isAddonActivated(id)) {
        event.preventDefault();
        return;
      }
      webPreferences.preload = ADDON_PRELOAD_PATH;
      webPreferences.contextIsolation = true;
      webPreferences.nodeIntegration = false;
      webPreferences.sandbox = true;
      pendingAttach.push(id);
    } else {
      delete webPreferences.preload;
    }
  });

  win.webContents.on("did-attach-webview", (_event, wc) => {
    // The guest URL is the only per-webContents evidence available here. A
    // non-addon webview (empty/external URL) consumes nothing from the queue.
    let urlHost: string | undefined;
    try {
      const url = new URL(wc.getURL());
      if (url.protocol === "mosaic-addon:") urlHost = url.host;
    } catch {
      urlHost = undefined;
    }
    if (!urlHost) return;

    // Skip stale heads from aborted addon attaches until the head matches
    // this webview's own URL host.
    while (pendingAttach.length > 0 && pendingAttach[0] !== urlHost) {
      const stale = pendingAttach.shift();
      console.warn(`[addons/webviews] Discarding stale pending attach for "${stale}" (guest URL host is "${urlHost}")`);
    }
    const id = pendingAttach.shift();
    if (!id || id !== urlHost) {
      console.warn(`[addons/webviews] Refusing to register webContents ${wc.id}: no pending attach matching "${urlHost}"`);
      return;
    }
    // The addon webview's `persist:addon:<id>` partition is its own Session
    // object — protocol.handle() on the module-level `protocol` import only
    // ever reaches session.defaultSession, so without this the guest can
    // never actually load `mosaic-addon://` content (the protocol is
    // otherwise a no-op from inside the webview).
    registerAddonProtocolForSession(wc.session);
    registerAddonWebContents(wc, id);
    wc.on("will-navigate", (navEvent, url) => {
      if (!url.startsWith(`${ADDON_PROTOCOL_PREFIX}${id}/`)) navEvent.preventDefault();
    });
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    wc.on("destroyed", () => unregisterAddonWebContents(wc.id));
  });
}
