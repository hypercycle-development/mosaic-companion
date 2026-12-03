/**
 * Web permission handling (camera, microphone, notifications, geolocation, …)
 * for every session. Electron grants every request when no handler is set,
 * which hands them to addon webviews and to any site in the browser tab —
 * a surface the addon manifest's `permissions` list never covered, because
 * that list gates `window.addonAPI`, not the web platform.
 *
 * Deny by default. Windows *this app created* keep everything; every other
 * page gets only the harmless set below.
 *
 * Trust is by webContents identity, not by `getType()`. A popup opened from
 * the browser tab is a real BrowserWindow and reports type `"window"`, so a
 * type check would hand a visited site the camera through `window.open`.
 * `addons/webviews.ts` denies that popup; this registry would refuse it even
 * if one were created some other way. Same principle as the addon identity
 * map: the only identity trusted is one the main process recorded itself.
 */

import { app, session, type Session, type WebContents } from "electron";

/** Harmless, and expected by ordinary sites in the browser tab. */
const ALWAYS_ALLOWED = new Set(["fullscreen", "clipboard-sanitized-write"]);

/** webContents ids of the windows this app constructed. Nothing else. */
const appWindows = new Set<number>();

/**
 * Record a window as the app's own, granting it every web permission. Call on
 * every `new BrowserWindow` in the app, right after construction and before
 * anything is loaded into it.
 */
export function registerAppWindow(webContents: WebContents): void {
  // Captured now: `.id` throws once the webContents is destroyed.
  const id = webContents.id;
  appWindows.add(id);
  webContents.once("destroyed", () => appWindows.delete(id));
}

/** `null` arrives for checks with no associated frame (a service worker). */
export function isAppWindow(wc: WebContents | null): boolean {
  return !!wc && appWindows.has(wc.id);
}

function installPermissionHandlers(s: Session): void {
  s.setPermissionRequestHandler((wc, permission, callback) => {
    callback(ALWAYS_ALLOWED.has(permission) || isAppWindow(wc));
  });
  s.setPermissionCheckHandler((wc, permission) => ALWAYS_ALLOWED.has(permission) || isAppWindow(wc));
}

/** Call before `app.whenReady()`, so every session gets handlers before it loads anything. */
export function installPermissionPolicy(): void {
  app.on("session-created", installPermissionHandlers);
  app.whenReady().then(() => installPermissionHandlers(session.defaultSession));
}
