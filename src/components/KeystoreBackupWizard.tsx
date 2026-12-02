/**
 * Setting up a backup of the stored keys, in three steps.
 *
 * WHY A FLOW AND NOT A BUTTON. A store wrapped only by this machine's keyring
 * opens here and nowhere else: a new machine, a reinstalled system or a reset
 * keyring, and what is in it is gone. Today that costs re-entering API keys.
 * It stops being cheap the moment a key that cannot be re-entered goes in,
 * which is what a wallet is. So the passphrase, the file and the check that
 * the file actually opens belong together — a passphrase with no file saved
 * protects nothing, and a file nobody has ever opened is a hope rather than a
 * backup.
 *
 * The passphrase is the second way in, not a second lock: the keyring still
 * opens the store silently on this machine, and this is what opens it
 * somewhere else.
 */

import React, { useState } from "react";
import { Check, Download, FileCheck2, KeyRound, Loader2, X } from "lucide-react";

type Step = "passphrase" | "save" | "check" | "done";

interface Props {
  /** True when the store already has a passphrase wrap, so step one is done. */
  hasPassphrase: boolean;
  onClose: () => void;
  /** Called after anything that changes the store's state. */
  onChanged: () => void | Promise<void>;
}

const MIN_LENGTH = 8;

export const KeystoreBackupWizard: React.FC<Props> = ({ hasPassphrase, onClose, onChanged }) => {
  const [step, setStep] = useState<Step>(hasPassphrase ? "save" : "passphrase");
  const [passphrase, setPassphrase] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [savedTo, setSavedTo] = useState<string | null>(null);
  const [checked, setChecked] = useState<string | null>(null);

  const keystore = window.electronAPI?.keystore;

  const setThePassphrase = async (): Promise<void> => {
    if (passphrase !== again) {
      setProblem("Those two do not match.");
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      const answer = await keystore?.setPassphrase(passphrase);
      if (answer?.ok === true) {
        await onChanged();
        setStep("save");
      } else {
        setProblem(answer?.reason ?? "That passphrase was not accepted.");
      }
    } finally {
      setBusy(false);
    }
  };

  const save = async (): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      const answer = (await keystore?.exportBackup()) as
        | { ok: boolean; path?: string; reason?: string; cancelled?: boolean }
        | undefined;
      if (answer?.ok === true) {
        setSavedTo(answer.path ?? null);
        setStep("check");
      } else if (answer?.cancelled !== true) {
        setProblem(answer?.reason ?? "The backup could not be written.");
      }
    } finally {
      setBusy(false);
    }
  };

  const check = async (): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      const answer = (await keystore?.inspectBackup(passphrase)) as
        | {
            ok: boolean;
            summary?: { ok?: boolean; ids?: string[]; unreadable?: string[]; reason?: string };
            reason?: string;
            cancelled?: boolean;
          }
        | undefined;
      if (answer?.cancelled === true) return;

      // TWO VERDICTS, AND THE OUTER ONE IS NOT THE ANSWER. `ok` here means the
      // file could be READ; whether it OPENS is `summary.ok`. Reading only the
      // outer one told the user their backup was good when they had typed the
      // wrong passphrase or picked any other .json file — on the one step the
      // whole flow exists for.
      if (answer?.ok !== true) {
        setProblem(answer?.reason ?? "That file could not be read.");
        return;
      }
      const summary = answer.summary;
      if (summary?.ok !== true) {
        setProblem(summary?.reason ?? "That file did not open with this passphrase.");
        return;
      }

      const held = summary.ids?.length ?? 0;
      const lost = summary.unreadable?.length ?? 0;
      setChecked(
        `It opened, and holds ${held} ${held === 1 ? "key" : "keys"}.` +
          // Entries that are there and do not open would not come back from a
          // restore, so the one moment the user is looking at the file is the
          // moment to say so.
          (lost > 0 ? ` ${lost} more ${lost === 1 ? "entry does" : "entries do"} not open.` : ""),
      );
      setStep("done");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6">
      <div className="w-full max-w-md rounded-xl border border-gray-800 bg-gray-950 p-5 space-y-4 shadow-xl">
        <div className="flex items-start justify-between gap-4">
          <h2 className="text-sm font-semibold text-gray-100 flex items-center gap-2">
            <KeyRound size={16} className="text-indigo-400" />
            Back up your keys
          </h2>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-300" title="Close">
            <X size={16} />
          </button>
        </div>

        {step === "passphrase" && (
          <>
            <p className="text-xs text-gray-400 leading-relaxed">
              Right now these keys open on this computer and nowhere else. Choose a passphrase and
              they can be opened from a backup too — on a new machine, or after this one&apos;s
              keyring is reset. You will not be asked for it day to day.
            </p>
            <input
              type="password"
              autoFocus
              value={passphrase}
              onChange={(event) => setPassphrase(event.target.value)}
              placeholder={`A passphrase — at least ${MIN_LENGTH} characters`}
              className="w-full px-3 py-2 text-sm bg-gray-900 border border-gray-800 rounded-lg text-gray-100 placeholder-gray-600 focus:outline-none focus:border-indigo-500"
            />
            <input
              type="password"
              value={again}
              onChange={(event) => setAgain(event.target.value)}
              placeholder="And again"
              className="w-full px-3 py-2 text-sm bg-gray-900 border border-gray-800 rounded-lg text-gray-100 placeholder-gray-600 focus:outline-none focus:border-indigo-500"
            />
            <p className="text-[11px] text-gray-600">
              Nothing here can recover it for you. If you lose both this passphrase and this
              computer&apos;s keyring, the keys are gone.
            </p>
          </>
        )}

        {step === "save" && (
          <p className="text-xs text-gray-400 leading-relaxed">
            Now save the backup file somewhere that is not this computer — another drive, or
            wherever you keep things you cannot lose. It is encrypted with your passphrase, so the
            file on its own gives nothing away.
          </p>
        )}

        {step === "check" && (
          <>
            <p className="text-xs text-gray-400 leading-relaxed">
              {savedTo ? `Saved to ${savedTo}.` : "Saved."} One more step worth doing now rather
              than finding out later: open it, to prove it opens.
            </p>
            {passphrase.length === 0 && (
              // The wizard can start here, when a passphrase was set long ago
              // and only the file is missing. Then it has to be typed: this
              // process holds the data key, not the passphrase.
              <input
                type="password"
                autoFocus
                value={passphrase}
                onChange={(event) => setPassphrase(event.target.value)}
                placeholder="Your backup passphrase"
                className="w-full px-3 py-2 text-sm bg-gray-900 border border-gray-800 rounded-lg text-gray-100 placeholder-gray-600 focus:outline-none focus:border-indigo-500"
              />
            )}
          </>
        )}

        {step === "done" && (
          <p className="text-xs text-gray-300 flex items-start gap-1.5">
            <Check size={14} className="text-emerald-400 shrink-0 mt-0.5" />
            {checked} Keep it somewhere other than this machine.
          </p>
        )}

        {problem && <p className="text-xs text-red-400">{problem}</p>}

        <div className="flex items-center justify-end gap-2">
          <button
            onClick={onClose}
            className="px-3 py-1.5 text-sm text-gray-400 hover:text-gray-200 rounded-lg transition-colors"
          >
            {step === "done" ? "Close" : "Not now"}
          </button>

          {step === "passphrase" && (
            <button
              onClick={() => void setThePassphrase()}
              disabled={busy || passphrase.length < MIN_LENGTH || again.length === 0}
              className="px-4 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:bg-gray-700 disabled:cursor-not-allowed text-white rounded-lg text-sm font-medium flex items-center gap-1.5"
            >
              {busy ? <Loader2 size={14} className="animate-spin" /> : <KeyRound size={14} />}
              Set it
            </button>
          )}

          {step === "save" && (
            <button
              onClick={() => void save()}
              disabled={busy}
              className="px-4 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:bg-gray-700 text-white rounded-lg text-sm font-medium flex items-center gap-1.5"
            >
              {busy ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
              Save the file
            </button>
          )}

          {step === "check" && (
            <button
              onClick={() => void check()}
              disabled={busy || passphrase.length === 0}
              className="px-4 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:bg-gray-700 disabled:cursor-not-allowed text-white rounded-lg text-sm font-medium flex items-center gap-1.5"
            >
              {busy ? <Loader2 size={14} className="animate-spin" /> : <FileCheck2 size={14} />}
              Open it
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
