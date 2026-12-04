/**
 * Choosing a passphrase, where choosing means picking one of ours rather than
 * inventing one.
 *
 * Robert, 2026-12-02: a user should not be able to pick something that
 * obviously reduces entropy, and the way to make that bearable is to let them
 * resample until they find one they like. So there is no text field here. They
 * take words or characters, re-roll as often as they want, ask for more of
 * either, copy it, and say they have written it down.
 *
 * The acknowledgement is the control that matters. A generated value cannot be
 * mistyped, so there is nothing to confirm by retyping — the risk has moved
 * from "typed it wrong" to "did not keep it", and nothing but their word can
 * speak to that.
 *
 * Used by both creation paths — the lock prompt and the backup flow — so the
 * two cannot drift into offering different strengths.
 */

import React, { useCallback, useEffect, useState } from "react";
import { Check, Copy, Dices, Minus, Plus } from "lucide-react";

type Kind = "words" | "characters";

interface Suggestion {
  value: string;
  kind: Kind;
  count: number;
  bits: number;
}

interface Props {
  /** Called with the passphrase whenever it changes, and with "" when it is not ready. */
  onReady: (passphrase: string) => void;
  /** Shown under the value — what accepting it will do. */
  consequence: string;
}

/**
 * What can honestly be said at this strength.
 *
 * The sentence used to be fixed, so the floor made the same absolute promise
 * as the top — "not guessable by anyone, at any price" at 44 bits as well as
 * at 66. Found in a live run 2026-12-03. The claim now moves with the number
 * beside it, and only the default and above keep the absolute form.
 */
function strengthWords(bits: number, kind: Kind): string {
  if (bits >= 66) return "not guessable by anyone, at any price";
  if (bits >= 55) return "far beyond anyone who takes a copy of this file";
  // The advice has to name the thing being counted: at the character floor it
  // said "a word or two more", which is the other mode's unit.
  const more = kind === "words" ? "another word or two" : "a few more characters";
  return `the weakest offered here, and enough against a stolen copy; ${more} is better`;
}

export const PassphraseChooser: React.FC<Props> = ({ onReady, consequence }) => {
  const [kind, setKind] = useState<Kind>("words");
  const [count, setCount] = useState(6);
  const [suggestion, setSuggestion] = useState<Suggestion | null>(null);
  const [kept, setKept] = useState(false);
  const [copied, setCopied] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const draw = useCallback(
    async (nextKind: Kind, nextCount: number): Promise<void> => {
      // Every re-roll is a new passphrase, so anything the user said about the
      // last one is no longer true of this one.
      setKept(false);
      setCopied(false);
      onReady("");
      try {
        const answer = await window.electronAPI?.keystore?.suggest(nextKind, nextCount);
        if (answer?.ok === true && answer.suggestion) {
          const drawn = answer.suggestion as Suggestion;
          setSuggestion(drawn);
          // Take the count back from the generator, which clamps it. Keeping a
          // local one meant pressing Fewer past the floor moved a number
          // nothing could see, and the next press appeared to do nothing. The
          // bounds live in one place and this is how they reach here.
          setCount(drawn.count);
          setProblem(null);
        } else {
          setProblem(answer?.reason ?? "Could not generate one here.");
        }
      } catch {
        setProblem("Could not generate one here.");
      }
    },
    [onReady],
  );

  useEffect(() => {
    void draw(kind, count);
  }, [draw, kind, count]);

  const choose = (nextKind: Kind): void => {
    setKind(nextKind);
    setCount(nextKind === "words" ? 6 : 16);
  };

  const keep = (next: boolean): void => {
    setKept(next);
    onReady(next && suggestion ? suggestion.value : "");
  };

  const copy = (): void => {
    if (!suggestion) return;
    void navigator.clipboard?.writeText(suggestion.value);
    setCopied(true);
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-1 text-xs">
        {(["words", "characters"] as Kind[]).map((option) => (
          <button
            key={option}
            onClick={() => choose(option)}
            className={`px-2.5 py-1 rounded-lg transition-colors ${
              kind === option ? "bg-gray-800 text-gray-100" : "text-gray-500 hover:text-gray-300"
            }`}
          >
            {option === "words" ? "Words" : "Characters"}
          </button>
        ))}
        <div className="flex-1" />
        <button
          onClick={() => setCount((c) => c - (kind === "words" ? 1 : 4))}
          className="p-1 text-gray-500 hover:text-gray-200 rounded"
          title="Fewer"
        >
          <Minus size={12} />
        </button>
        <span className="text-gray-500 tabular-nums w-6 text-center">{suggestion?.count ?? count}</span>
        <button
          onClick={() => setCount((c) => c + (kind === "words" ? 1 : 4))}
          className="p-1 text-gray-500 hover:text-gray-200 rounded"
          title="More"
        >
          <Plus size={12} />
        </button>
      </div>

      <div className="flex items-stretch gap-2">
        <p className="flex-1 px-3 py-2 rounded-lg bg-gray-900 border border-gray-800 font-mono text-sm text-gray-100 break-all select-all">
          {suggestion?.value ?? "…"}
        </p>
        <button
          onClick={() => void draw(kind, count)}
          className="px-2 rounded-lg border border-gray-800 text-gray-400 hover:text-gray-100 hover:border-gray-700 transition-colors"
          title="Another one"
        >
          <Dices size={14} />
        </button>
        <button
          onClick={copy}
          className="px-2 rounded-lg border border-gray-800 text-gray-400 hover:text-gray-100 hover:border-gray-700 transition-colors"
          title="Copy"
        >
          {copied ? <Check size={14} className="text-emerald-400" /> : <Copy size={14} />}
        </button>
      </div>

      <p className="text-[11px] text-gray-600">
        About {suggestion?.bits ?? 0} bits — {strengthWords(suggestion?.bits ?? 0, kind)}. Not a wallet
        recovery phrase: it opens your stored keys and nothing else.
      </p>

      <label className="flex items-start gap-2 text-xs text-gray-300 cursor-pointer">
        <input
          type="checkbox"
          checked={kept}
          onChange={(event) => keep(event.target.checked)}
          className="mt-0.5 accent-indigo-500"
        />
        <span>
          I have written this down somewhere I will still have it. {consequence}
        </span>
      </label>

      {problem && <p className="text-xs text-red-400">{problem}</p>}
    </div>
  );
};
