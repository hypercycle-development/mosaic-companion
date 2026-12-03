/**
 * What the editor may reach, as a setting the user owns.
 *
 * The IDE is the one place in the app a person may deliberately point at any
 * file they like, so this is a default rather than a wall. The middle level is
 * the useful one: it lifts "only inside your home folder", which is a scope
 * rule and theirs to lift, and keeps the credential directories refused,
 * which is not a scope rule.
 *
 * Lowering it is confirmed rather than instant, and the confirmation says more
 * when the operating system has assistive technology running — a screen reader
 * reads what the editor shows, so opening a credential file sends it somewhere
 * the app has no say over. Said, never enforced: refusing on the basis of how
 * someone uses their computer would be deciding for them.
 */

import React, { useCallback, useEffect, useState } from "react";
import { FolderLock, ShieldAlert } from "lucide-react";

type Level = "protected" | "secrets" | "open";

const LEVELS: { id: Level; label: string; detail: string }[] = [
  {
    id: "protected",
    label: "Your own files",
    detail:
      "Inside your home folder, and not the folder itself. Credential directories and files, " +
      "this app's own data and other applications' data are refused. Close to the boundary an " +
      "agent is held to, but not identical: an agent is also refused hidden files, and an editor " +
      "that could not open one would not be an editor.",
  },
  {
    id: "secrets",
    label: "Anywhere, except where secrets live",
    detail:
      "Open anything on this computer, except credential directories, this app's own data and " +
      "other applications' data. Choose this if you work on files outside your home folder.",
  },
  {
    id: "open",
    label: "Anywhere at all",
    detail: "No boundary. The editor can open, change and delete anything you can.",
  },
];

export const IdeAccessSettings: React.FC = () => {
  const [level, setLevel] = useState<Level>("protected");
  const [assistive, setAssistive] = useState(false);
  const [confirming, setConfirming] = useState<Level | null>(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      const answer = await window.electronAPI?.ide?.access?.get();
      if (answer?.level) setLevel(answer.level as Level);
      setAssistive(answer?.assistiveTechnology === true);
    } catch {
      // No bridge: leave the default showing rather than claiming a state.
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const apply = async (next: Level): Promise<void> => {
    setConfirming(null);
    const answer = await window.electronAPI?.ide?.access?.set(next);
    if (answer?.success === true) setLevel(next);
    await load();
  };

  const choose = (next: Level): void => {
    if (next === level) return;
    // Only loosening asks. Tightening is always safe and asking about it
    // trains people to click through the question that matters.
    const order: Level[] = ["protected", "secrets", "open"];
    if (order.indexOf(next) > order.indexOf(level)) setConfirming(next);
    else void apply(next);
  };

  return (
    <div className="space-y-3">
      <h3 className="text-sm font-semibold text-gray-200 flex items-center gap-2">
        <FolderLock size={16} className="text-indigo-400" />
        What the editor may open
      </h3>

      <div className="space-y-2">
        {LEVELS.map((option) => (
          <button
            key={option.id}
            onClick={() => choose(option.id)}
            className={`w-full text-left px-3 py-2 rounded-lg border transition-colors ${
              level === option.id
                ? "border-indigo-500/40 bg-indigo-900/20"
                : "border-gray-800 hover:border-gray-700"
            }`}
          >
            <p className="text-sm text-gray-200">{option.label}</p>
            <p className="text-xs text-gray-500 mt-0.5">{option.detail}</p>
          </button>
        ))}
      </div>

      {confirming && (
        <div className="p-3 rounded-lg border border-amber-500/30 bg-amber-950/20 space-y-2">
          <p className="text-xs text-amber-200/90 flex items-start gap-1.5">
            <ShieldAlert size={14} className="shrink-0 mt-0.5" />
            {confirming === "open"
              ? "The editor will be able to open, change and delete anything you can, including your keys and this app's own data."
              : "The editor will be able to open anything outside your home folder. Credential directories stay refused."}
          </p>
          {assistive && (
            <p className="text-xs text-amber-200/90">
              This computer has assistive technology running. Whatever the editor shows is read by
              it, so a file opened here leaves through a path MosAIc has no say over.
            </p>
          )}
          <div className="flex items-center justify-end gap-2">
            <button
              onClick={() => setConfirming(null)}
              className="px-3 py-1 text-xs text-gray-400 hover:text-gray-200"
            >
              Leave it
            </button>
            <button
              onClick={() => void apply(confirming)}
              className="px-3 py-1 text-xs bg-amber-600/80 hover:bg-amber-600 text-white rounded-lg"
            >
              Allow it
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
