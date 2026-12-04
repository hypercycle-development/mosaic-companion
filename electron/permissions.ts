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

/**
 * Questions refused since launch, by the user or by the operating system, held
 * for the same span as an allowance so that "no" lasts as long as "yes" does.
 *
 * Keyed on the whole question — `<addonId>:camera+microphone` — rather than on
 * each device in it, so declining a combined request does not also answer a
 * narrower one the page has not asked yet.
 */
const refusedThisLaunch = new Set<string>();

/** The key both the refusal set and the one-dialog-at-a-time map use. */
function refusalKey(addonId: string, mediaTypes: Array<"video" | "audio">): string {
  return `${addonId}:${mediaTypes.map((t) => DEVICE[t]).join("+")}`;
}

/** One dialog per add-on and device set, shared by everyone waiting on it. */
const inFlight = new Map<string, Promise<boolean>>();

/** webContents ids whose page currently holds a capture grant. */
const indicated = new Set<number>();

/** How many of an addon's pages hold one, so the last to finish clears the mark. */
const capturing = new Map<string, number>();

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

/**
 * Is the add-on's own page asking, rather than something it has embedded?
 *
 * The handlers are told which webContents asked, and an iframe inside an
 * add-on's page shares it. So without this, an add-on granted the camera could
 * embed a remote page, let that page call `getUserMedia`, and the user would be
 * asked — under the ADD-ON'S NAME — to give the camera to a third party.
 * Nothing stops an add-on loading a remote frame: its session has no
 * Content-Security-Policy and no request filter, and the navigation guard
 * covers the top frame only.
 *
 * A granted add-on can of course capture and relay the stream itself, so this
 * does not change what a cooperating add-on can achieve. What it fixes is the
 * consent being collected on a name that is not the one that gets the camera,
 * and an injection flaw in an add-on's page turning into capture by whatever
 * origin was injected. Found by review 2026-12-02.
 */
function asksForItself(addonId: string, details: unknown): boolean {
  const asked = details as { isMainFrame?: boolean; requestingUrl?: string } | undefined;
  // A main-frame request is the add-on's own document, which the attach-time
  // host check already pinned to `mosaic-addon://<id>/`.
  if (asked?.isMainFrame === true) return true;
  // Otherwise the frame has to be the add-on's own origin. Parsed rather than
  // prefix-matched: `mosaic-addon://evil-id.example` starts with the right
  // characters and is not the right host.
  if (typeof asked?.requestingUrl !== "string") return false;
  try {
    const url = new URL(asked.requestingUrl);
    return url.protocol === "mosaic-addon:" && url.hostname === addonId;
  } catch {
    return false;
  }
}

async function requestAddonMedia(
  wc: WebContents,
  addonId: string,
  mediaTypes: Array<"video" | "audio">,
): Promise<boolean> {
  if (!grantsMedia(getGrantedPermissions(addonId), mediaTypes)) return false;
  const devices = mediaTypes.map((t) => DEVICE[t]);

  // A refusal is remembered for the launch, exactly as an allowance is. Without
  // it, "Don't Allow" was forgotten the moment it was given, and a page calling
  // getUserMedia in a loop could raise the dialog again and again — a page the
  // user has just said no to being able to keep asking is the shape of a
  // consent dialog nobody reads. Found by review 2026-12-03.
  //
  // KEYED ON THE WHOLE QUESTION, not on each device in it. Recording a refusal
  // of "camera and microphone" against each separately then blocked a later
  // camera-only request for the rest of the launch, silently and with no
  // dialog — a second review pass the same day found that, and it is the same
  // fault as the one above wearing the opposite sign. "No" now binds the
  // question it was asked about.
  const asked = refusalKey(addonId, mediaTypes);
  if (refusedThisLaunch.has(asked)) return false;

  if (!mediaTypes.every((t) => allowedThisLaunch.has(`${addonId}:${t}`))) {
    const name = getLiveManifest(addonId)?.name ?? addonId;
    // One dialog at a time per add-on. Two getUserMedia calls before the first
    // is answered used to raise two dialogs for the same question; the second
    // caller now waits on the first answer and is bound by it.
    const key = asked;
    let pending = inFlight.get(key);
    if (!pending) {
      pending = dialog
        .showMessageBox({
          type: "question",
          buttons: ["Allow", "Don't Allow"],
          defaultId: 1,
          cancelId: 1,
          message: `${name} wants to use your ${devices.join(" and ")}`,
          detail: "Allowed until you quit MosAIc.",
        })
        .then(({ response }) => response === 0)
        .finally(() => inFlight.delete(key));
      inFlight.set(key, pending);
    }
    const allowed = await pending;
    if (!allowed) {
      refusedThisLaunch.add(asked);
      return false;
    }
  }

  if (process.platform === "darwin") {
    // Recorded only once the operating system has answered too. Writing the
    // grant before this meant that a macOS refusal left the check handler
    // reporting granted for the rest of the launch, while every capture failed
    // — the app saying yes about a device it had been told it could not have.
    for (const d of devices) {
      if (!(await systemPreferences.askForMediaAccess(d))) {
        refusedThisLaunch.add(asked);
        return false;
      }
    }
  }
  for (const t of mediaTypes) allowedThisLaunch.add(`${addonId}:${t}`);
  showMediaIndicator(wc, addonId);
  return true;
}

/**
 * Marks the addon's tab until its page navigates or closes. Errs towards
 * showing.
 *
 * COUNTED PER ADD-ON, NOT PER PAGE, and that is the fix rather than the
 * shortcut. The mark is addressed by `addonId`, because that is what a tab in
 * the renderer knows itself by — but one add-on can have two live guests (open
 * a second tab, then click it in the sidebar), and both keep running when they
 * are not on screen. With a boolean, the first guest to navigate away cleared
 * the mark while the other was still capturing: the one cue the user has that
 * an off-screen page has the camera, switched off by an unrelated page. Found
 * by review 2026-12-02.
 *
 * So the mark goes out when the count rises from nothing, and only comes back
 * off when it returns to nothing. The remaining imprecision is that both of an
 * add-on's tabs show it when one is capturing, which is the direction to be
 * wrong in.
 */
function showMediaIndicator(wc: WebContents, addonId: string): void {
  const id = wc.id;
  if (indicated.has(id)) return;
  indicated.add(id);

  const send = (active: boolean) => {
    for (const win of BrowserWindow.getAllWindows()) {
      // Guarded, as `broadcastAddonEvent` is: `clear` runs from the guest's
      // own `destroyed` handler, which on app close fires while the host
      // window is being torn down — and `send` on a destroyed webContents
      // throws, with nothing above it to catch an uncaught main-process
      // exception.
      if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
      win.webContents.send("addons:media-access", { addonId, active });
    }
  };

  const before = capturing.get(addonId) ?? 0;
  capturing.set(addonId, before + 1);
  if (before === 0) send(true);

  const clear = () => {
    if (!indicated.delete(id)) return;
    const left = (capturing.get(addonId) ?? 1) - 1;
    if (left > 0) {
      capturing.set(addonId, left);
      return;
    }
    capturing.delete(addonId);
    send(false);
  };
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
    if (!asksForItself(addonId, details)) return callback(false);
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
    if (!asksForItself(addonId, details)) return false;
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
