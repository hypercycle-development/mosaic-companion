/**
 * The stored keys, as a section of the Access screen: what is in the store,
 * what it would take to back it up, and a way to look at an entry.
 *
 * It sits beside the grants rather than in Settings because it is the same
 * question — what is held, and on whose behalf — and because the lock mark in
 * the bottom bar sends the user here.
 *
 * Ids, never values, come back from `state`. A value crosses the bridge only
 * when the user asks for one entry by name, and the main process raises its
 * own confirmation at that moment: a confirmation collected out here is one it
 * cannot verify happened.
 */

import React, { useCallback, useEffect, useState } from "react";
import { Check, Download, Eye, EyeOff, KeyRound, Loader2, Lock } from "lucide-react";
import { KeystoreBackupWizard } from "./KeystoreBackupWizard";
import { KEYSTORE_CHANGED, announceKeystoreChange } from "./KeystoreLock";
import type { KeystoreState } from "../../electron/keystore/ipc";

interface Readiness {
  ready: boolean;
  needsPassphrase: boolean;
  reason?: string;
}

/**
 * A readable name for an entry id. The ids are well-known by design — a reader
 * of the encrypted file learns how many agents and servers exist, which was
 * accepted when they were chosen — so parsing one here gives away nothing the
 * file does not.
 */
function labelFor(id: string, names: Record<string, string>): { what: string; whose: string } {
  const [kind, owner, field] = id.split(":");
  // The name when the thing still exists, the id when it does not. An entry
  // whose owner is gone is the one most worth being able to see and remove,
  // so it keeps its id rather than being hidden or guessed at.
  const named = names[id];
  if (kind === "agent") return { what: "API key", whose: named ?? `Agent ${owner}` };
  if (kind === "mcp") {
    return {
      what: field === "env" ? "Environment" : "API key",
      whose: named ?? `MCP server ${owner}`,
    };
  }
  if (kind === "wallet") return { what: "Wallet key", whose: named ?? owner ?? "" };
  return { what: id, whose: "" };
}

export const KeystorePanel: React.FC = () => {
  const [state, setState] = useState<KeystoreState | null>(null);
  const [readiness, setReadiness] = useState<Readiness | null>(null);
  const [shown, setShown] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [wizard, setWizard] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    try {
      const answer = await window.electronAPI?.keystore?.state();
      setState(answer?.ok === true && answer.state ? answer.state : null);
      const ready = await window.electronAPI?.keystore?.backupReadiness();
      setReadiness(ready?.ok === true ? (ready.readiness as Readiness) : null);
    } catch {
      setState(null);
      setReadiness(null);
    }
  }, []);

  useEffect(() => {
    void load();
    // The lock mark in the bottom bar acts on the same store from a different
    // component. Without this the panel kept saying "Locked", with its reveal
    // buttons disabled, after the user had just unlocked from there.
    const refresh = (): void => void load();
    window.addEventListener(KEYSTORE_CHANGED, refresh);
    return () => window.removeEventListener(KEYSTORE_CHANGED, refresh);
  }, [load]);

  // A build with no key store bridge, or a profile with nothing stored: there
  // is nothing to say, so say nothing.
  if (!state || (state.status === "absent" && !state.needsPassphrase)) return null;

  const reveal = async (id: string): Promise<void> => {
    if (shown[id] !== undefined) {
      // Hiding is just forgetting it out here.
      setShown((current) => {
        const next = { ...current };
        delete next[id];
        return next;
      });
      return;
    }
    setBusyId(id);
    setNotice(null);
    try {
      const answer = await window.electronAPI?.keystore?.reveal(id);
      if (answer?.ok === true && typeof answer.value === "string") {
        setShown((current) => ({ ...current, [id]: answer.value as string }));
      } else {
        setNotice(answer?.reason ?? "That entry could not be shown.");
      }
    } finally {
      setBusyId(null);
    }
  };

  const backUp = async (): Promise<void> => {
    setNotice(null);
    const answer = await window.electronAPI?.keystore?.exportBackup();
    if (answer?.ok === true) {
      setNotice(answer.path ? `Backup written to ${answer.path}` : "Backup written.");
    } else if (answer?.reason) {
      setNotice(answer.reason);
    }
    await load();
  };

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-4 border-b border-gray-800 pb-2">
        <div>
          <h2 className="text-sm font-semibold text-gray-200 flex items-center gap-2">
            <KeyRound size={14} className="text-amber-400" />
            Keys
          </h2>
          <p className="text-xs text-gray-500 mt-0.5">
            API keys and server secrets MosAIc holds for you, encrypted on this computer.
          </p>
        </div>
        {state.status === "unlocked" && (
          <button
            onClick={() => (readiness?.ready === true ? void backUp() : setWizard(true))}
            className="px-3 py-1.5 bg-gray-800 hover:bg-gray-700 text-gray-200 rounded-lg text-sm transition-colors flex items-center gap-1.5 shrink-0"
          >
            <Download size={14} />
            {readiness?.ready === true ? "Save a backup" : "Set up a backup"}
          </button>
        )}
      </div>

      {state.status === "locked" && (
        <p className="text-xs text-amber-500/90 flex items-center gap-1.5">
          <Lock size={12} />
          Locked — unlock from the mark in the bottom bar to see or back these up.
        </p>
      )}

      {readiness?.needsPassphrase === true && (
        <p className="text-xs text-gray-400">
          {readiness.reason}. Until there is one, these keys open on this computer and nowhere
          else — if its keyring is lost, so are they.
        </p>
      )}

      {state.entries.length === 0 ? (
        <p className="text-sm text-gray-500 italic">Nothing is stored yet.</p>
      ) : (
        <ul className="space-y-1">
          {state.entries.map((id) => {
            const { what, whose } = labelFor(id, state.entryNames ?? {});
            const value = shown[id];
            return (
              <li
                key={id}
                className="flex items-center gap-3 px-3 py-2 rounded-lg border border-gray-800 bg-gray-900/40"
              >
                <div className="min-w-0 flex-1">
                  <p className="text-sm text-gray-200 truncate">
                    {what}
                    {whose && <span className="text-gray-500"> · {whose}</span>}
                  </p>
                  <p className="text-xs font-mono text-gray-500 truncate">
                    {value ?? "••••••••••••"}
                  </p>
                </div>
                <button
                  onClick={() => void reveal(id)}
                  disabled={busyId === id || state.status !== "unlocked"}
                  title={value === undefined ? "Show this" : "Hide it again"}
                  className="p-1.5 text-gray-500 hover:text-gray-200 disabled:opacity-40 disabled:cursor-not-allowed rounded-lg transition-colors"
                >
                  {busyId === id ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : value === undefined ? (
                    <Eye size={14} />
                  ) : (
                    <EyeOff size={14} />
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {notice && (
        <p className="text-xs text-gray-400 flex items-center gap-1.5">
          <Check size={12} className="text-indigo-400 shrink-0" />
          {notice}
        </p>
      )}

      {wizard && (
        <KeystoreBackupWizard
          hasPassphrase={state.hasPassphrase}
          onClose={() => setWizard(false)}
          onChanged={async () => {
            await load();
            announceKeystoreChange();
          }}
        />
      )}
    </section>
  );
};
