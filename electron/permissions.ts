/**
 * Web permission handling (camera, microphone, notifications, geolocation, …)
 * for every session. Electron grants every request when no handler is set,
 * which hands them to addon webviews and to any site in the browser tab —
 * a surface the addon manifest's `permissions` list never covered, because
 * that list gates `window.addonAPI`, not the web platform.
 *
 * Deny by default. Windows *this app created* keep everything; every other
 * page gets only the harmless set below. The one exception is an addon's
 * camera/microphone: it must be declared in the manifest, and the user is
 * asked the first time each launch.
 *
 * Trust is by webContents identity, not by `getType()`. A popup opened from
 * the browser tab is a real BrowserWindow and reports type `"window"`, so a
 * type check would hand a visited site the camera through `window.open`.
 * `addons/webviews.ts` denies that popup; this registry would refuse it even
 * if one were created some other way. Same principle as the addon identity
 * map: the only identity trusted is one the main process recorded itself —
 * which is also why the addon branch below keys on `getAddonIdForSender`
 * rather than on anything the page says about itself.
 */

import {
  app,
  BrowserWindow,
  dialog,
  session,
  systemPreferences,
  type MediaAccessPermissionRequest,
  type Session,
  type WebContents,
} from "electron";
import { getAddonIdForSender } from "./addons/webviews";
import { getGrantedPermissions, getLiveManifest } from "./addons/loader";
import { grantsMedia } from "./addons/manifest";

/** Harmless, and expected by ordinary sites in the browser tab. */
const ALWAYS_ALLOWED = new Set(["fullscreen", "clipboard-sanitized-write"]);

/** webContents ids of the windows this app constructed. Nothing else. */
const appWindows = new Set<number>();

const DEVICE = { video: "camera", audio: "microphone" } as const;

/** `<addonId>:<mediaType>` pairs the user allowed since launch. */
const allowedThisLaunch = new Set<string>();

/** webContents ids whose tab currently shows the media indicator. */
const indicated = new Set<number>();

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

async function requestAddonMedia(
  wc: WebContents,
  addonId: string,
  mediaTypes: Array<"video" | "audio">,
): Promise<boolean> {
  if (!grantsMedia(getGrantedPermissions(addonId), mediaTypes)) return false;
  const devices = mediaTypes.map((t) => DEVICE[t]);

  if (!mediaTypes.every((t) => allowedThisLaunch.has(`${addonId}:${t}`))) {
    const name = getLiveManifest(addonId)?.name ?? addonId;
    const { response } = await dialog.showMessageBox({
      type: "question",
      buttons: ["Allow", "Don't Allow"],
      defaultId: 1,
      cancelId: 1,
      message: `${name} wants to use your ${devices.join(" and ")}`,
      detail: "Allowed until you quit MosAIc.",
    });
    if (response !== 0) return false;
    for (const t of mediaTypes) allowedThisLaunch.add(`${addonId}:${t}`);
  }

  if (process.platform === "darwin") {
    for (const d of devices) if (!(await systemPreferences.askForMediaAccess(d))) return false;
  }
  showMediaIndicator(wc, addonId);
  return true;
}

/** Marks the addon's tab until its page navigates or closes. Errs towards showing. */
function showMediaIndicator(wc: WebContents, addonId: string): void {
  const id = wc.id;
  if (indicated.has(id)) return;
  indicated.add(id);
  const send = (active: boolean) => {
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send("addons:media-access", { addonId, active });
    }
  };
  const clear = () => {
    if (indicated.delete(id)) send(false);
  };
  send(true);
  wc.once("did-navigate", clear);
  wc.once("destroyed", clear);
}

function installPermissionHandlers(s: Session): void {
  s.setPermissionRequestHandler((wc, permission, callback, details) => {
    if (ALWAYS_ALLOWED.has(permission) || isAppWindow(wc)) return callback(true);
    // Not an app window. The only other page that can be granted anything is
    // an addon webview the main process itself registered, asking for media.
    const addonId = wc && getAddonIdForSender(wc.id);
    if (permission !== "media" || !addonId) return callback(false);
    const mediaTypes = ((details as MediaAccessPermissionRequest)?.mediaTypes ?? []) as Array<
      "video" | "audio"
    >;
    requestAddonMedia(wc, addonId, mediaTypes).then(callback, () => callback(false));
  });
  s.setPermissionCheckHandler((wc, permission, _origin, details) => {
    if (ALWAYS_ALLOWED.has(permission) || isAppWindow(wc)) return true;
    const addonId = wc && getAddonIdForSender(wc.id);
    const mediaType = details?.mediaType;
    if (permission !== "media" || !addonId || !mediaType) return false;
    return (
      grantsMedia(getGrantedPermissions(addonId), [mediaType]) &&
      allowedThisLaunch.has(`${addonId}:${mediaType}`)
    );
  });
}

/** Call before `app.whenReady()`, so every session gets handlers before it loads anything. */
export function installPermissionPolicy(): void {
  app.on("session-created", installPermissionHandlers);
  app.whenReady().then(() => installPermissionHandlers(session.defaultSession));
}
