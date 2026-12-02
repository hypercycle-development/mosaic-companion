/**
 * The key store, as the user sees it: a small persistent mark when it is
 * locked, and the one prompt that can open it.
 *
 * WHY THERE IS SO LITTLE HERE. On a machine whose keychain holds the wrap, the
 * store opens silently at launch — no prompt, nothing to consent to, nothing
 * to remember. A prompt only ever arises where there is no usable keychain, or
 * where the user set a passphrase. So the common case is that this component
 * renders nothing at all, and that is correct rather than broken.
 *
 * Unlocking opens the data key and holds it. It does not decrypt anything on
 * its own: a value is decrypted when something needs it, once per session
 * rather than once per secret. The prompt says so, because "unlock" otherwise
 * reads as "put all my keys in memory in the clear".
 *
 * Refusing is a real answer. The store stays locked, anything that needs a
 * secret fails fast, and nothing re-prompts — the mark stays, and the user
 * opens it when they want to.
 */

import React, { useCallback, useEffect, useState } from "react";
import { KeyRound, Loader2, Lock, X } from "lucide-react";
import type { KeystoreState } from "../../electron/keystore/ipc";

/** What the store's state means for this component, in one word. */
type Mood = "quiet" | "locked" | "exposed" | "unopenable" | "unprotected";

function moodOf(state: KeystoreState | null): Mood {
  if (!state) return "quiet";
  if (state.status === "unopenable") return "unopenable";
  // Exposed outranks locked: a store that opens but is not protected is a
  // worse thing to be quiet about than one that is merely shut.
  if (state.exposed) return "exposed";
  // Before locked, because this machine has no store at all and the thing to
  // say is not "unlock" but "nothing is protecting these yet".
  if (state.needsPassphrase) return "unprotected";
  if (state.status === "locked") return "locked";
  return "quiet";
}

const WORDS: Record<Exclude<Mood, "quiet">, { chip: string; title: string; body: string }> = {
  locked: {
    chip: "Keys locked",
    title: "Unlock your stored keys",
    body:
      "Your API keys and server secrets are encrypted on this machine. Unlocking lets MosAIc " +
      "use one when something asks for it — it does not decrypt them all, and it lasts until " +
      "you close the app.",
  },
  unprotected: {
    chip: "Keys not encrypted",
    title: "Your keys are not encrypted yet",
    body:
      "This machine has no keyring for MosAIc to use, so your API keys and server secrets are " +
      "still sitting in plain configuration files. Choose a passphrase and they move into an " +
      "encrypted store. You will be asked for it once each time you start MosAIc, and it is " +
      "also what lets you keep a backup off this machine.",
  },
  exposed: {
    chip: "Keys not protected",
    title: "Your keys are not really protected",
    body:
      "This machine has no working keyring, so the only thing holding your keys is a key that " +
      "is the same on every machine. Setting a passphrase re-wraps them properly. Until then, " +
      "treat the file as readable by anything running as you.",
  },
  unopenable: {
    chip: "Keys unreachable",
    title: "Your stored keys cannot be opened",
    body:
      "Nothing on this machine can open the store — most often because the keyring entry it " +
      "was wrapped with has gone. A passphrase will only help if you set one before this " +
      "happened.",
  },
};

export const KeystoreLock: React.FC = () => {
  const [state, setState] = useState<KeystoreState | null>(null);
  const [open, setOpen] = useState(false);
  const [asked, setAsked] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  const read = useCallback(async (): Promise<KeystoreState | null> => {
    try {
      const answer = await window.electronAPI?.keystore?.state();
      const next = answer?.ok === true && answer.state ? answer.state : null;
      setState(next);
      return next;
    } catch {
      // A build with no key store bridge is not an error to shout about: there
      // is nothing to unlock and nothing to say.
      setState(null);
      return null;
    }
  }, []);

  useEffect(() => {
    void (async () => {
      const first = await read();
      // Asked once, at startup, and only where the user has to do something:
      // a locked store that needs their passphrase, or a machine that cannot
      // protect one without them. Never again on its own.
      const mood = moodOf(first);
      if (!asked && (mood === "locked" || mood === "unprotected")) {
        setAsked(true);
        setOpen(true);
      }
    })();
    // `asked` is deliberately not a dependency: this runs once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [read]);

  const mood = moodOf(state);
  if (mood === "quiet") return null;
  const words = WORDS[mood];

  const unlock = async (): Promise<void> => {
    setBusy(true);
    setFailed(null);
    try {
      const keystore = window.electronAPI?.keystore;
      const answer =
        mood === "unprotected"
          ? await keystore?.create(passphrase)
          : mood === "exposed"
            ? await keystore?.rewrap(passphrase)
            : await keystore?.unlock(passphrase);
      if (answer?.ok === true) {
        setPassphrase("");
        setOpen(false);
        await read();
      } else {
        // The wrap's own tag is the check, so a wrong passphrase and a missing
        // wrap arrive the same way. Say the plain thing.
        setFailed(answer?.reason ?? "That passphrase did not open it.");
        await read();
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        title={words.title}
        className="flex items-center gap-1 text-[10px] font-mono tracking-widest uppercase text-amber-500/80 hover:text-amber-400 transition-colors"
      >
        <Lock size={10} />
        {words.chip}
      </button>

      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6">
          <div className="w-full max-w-md rounded-xl border border-gray-800 bg-gray-950 p-5 space-y-4 shadow-xl">
            <div className="flex items-start justify-between gap-4">
              <div className="flex items-center gap-2 text-gray-100">
                <KeyRound size={16} className="text-amber-400" />
                <h2 className="text-sm font-semibold">{words.title}</h2>
              </div>
              <button
                onClick={() => setOpen(false)}
                className="text-gray-500 hover:text-gray-300 transition-colors"
                title="Not now"
              >
                <X size={16} />
              </button>
            </div>

            <p className="text-xs text-gray-400 leading-relaxed">{words.body}</p>

            {mood !== "unopenable" && (
              <>
                <input
                  type="password"
                  autoFocus
                  value={passphrase}
                  onChange={(event) => setPassphrase(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && passphrase.length > 0 && !busy) void unlock();
                  }}
                  placeholder={
                    mood === "exposed" || mood === "unprotected"
                      ? "Choose a passphrase — at least 8 characters"
                      : "Passphrase"
                  }
                  className="w-full px-3 py-2 text-sm bg-gray-900 border border-gray-800 rounded-lg text-gray-100 placeholder-gray-600 focus:outline-none focus:border-indigo-500"
                />
                {failed && <p className="text-xs text-red-400">{failed}</p>}
              </>
            )}

            <div className="flex items-center justify-end gap-2">
              <button
                onClick={() => setOpen(false)}
                className="px-3 py-1.5 text-sm text-gray-400 hover:text-gray-200 rounded-lg transition-colors"
              >
                Not now
              </button>
              {mood !== "unopenable" && (
                <button
                  onClick={() => void unlock()}
                  disabled={busy || passphrase.length === 0}
                  className="px-4 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:bg-gray-700 disabled:cursor-not-allowed text-white rounded-lg text-sm font-medium transition-colors flex items-center gap-1.5"
                >
                  {busy ? <Loader2 size={14} className="animate-spin" /> : <KeyRound size={14} />}
                  {mood === "exposed" || mood === "unprotected" ? "Protect them" : "Unlock"}
                </button>
              )}
            </div>

            <p className="text-[11px] text-gray-600">
              Saying no is fine. Anything that needs a key will say it could not get one, and
              you can unlock from here whenever you like.
            </p>
          </div>
        </div>
      )}
    </>
  );
};
