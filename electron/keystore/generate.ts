/**
 * Passphrases the user does not have to invent.
 *
 * WHY NOTHING TYPED IS ACCEPTED ANY MORE. Robert, 2026-12-02: we should not let
 * a user choose their own in a way that obviously reduces entropy — better that
 * they keep resampling until they find one they like. So the two creation paths
 * offer a generated value, re-rolled as often as the user wants, and the only
 * place a passphrase is typed is unlocking, where they are typing back what
 * they were given.
 *
 * WHAT THE NUMBERS ARE, since "a strong passphrase" means nothing on its own.
 * The store's wrap is scrypt at N=131072, r=8 — about 128 MB and a tenth of a
 * second per guess — so the only question is how many guesses the space holds:
 *
 *   six words    66 bits   2048^6    the default
 *   seven words  77 bits
 *   twelve chars ~70 bits  57^12     the other default
 *   four words   44 bits   2048^4    the floor
 *   eight chars  ~46 bits  57^8      the floor
 *
 * For comparison, the eight-character minimum this replaces admitted roughly 30
 * bits of human-chosen password, which that KDF turns into weeks rather than
 * eons. The defaults are beyond reach at any price; the choice between them is
 * about what a person will actually write down, not about strength.
 *
 * THE TWO FLOORS HAVE TO SIT IN THE SAME PLACE, which is why they are written
 * here next to each other. They did not: words bottomed out at 44 bits while
 * characters could go no lower than 70, so one mode quietly offered a
 * passphrase 26 bits weaker than the other's weakest — against the rule below
 * that the two must not drift into offering different strengths. Found in a
 * live run, 2026-12-03.
 *
 * THE DRAWING IS WHERE THIS GETS GOT WRONG, not the wordlist. Uniform,
 * independent, with replacement, from `crypto.randomInt` — which rejection-samples
 * rather than taking a modulus, so the low indices are not favoured. No
 * reordering for euphony, no removing a repeat because it "looks wrong": every
 * such touch costs entropy and none of it is visible afterwards.
 */

import crypto from "crypto";
import { wordlist } from "@scure/bip39/wordlists/english";

/**
 * 2048 words, 11 bits each, already in the tree as part of the wallet's
 * dependencies — so nothing new is downloaded and nothing is vendored.
 *
 * ⚠️ It is also the BIP-39 list, which is what a wallet recovery phrase is
 * drawn from. The two are not the same thing and the surfaces must say so: a
 * user who files this away as a seed phrase, or tries to restore a wallet with
 * it, has been misled by us.
 */
const WORDS: readonly string[] = wordlist;

/**
 * No `O`/`0` and no `l`/`1`: a passphrase that must survive being written on
 * paper and typed back cannot afford a character that reads as another. 57
 * characters, 5.83 bits each.
 */
const CHARACTERS = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export type SuggestionKind = "words" | "characters";

export interface Suggestion {
  value: string;
  kind: SuggestionKind;
  /** How many words or characters it holds, so the caller can offer more. */
  count: number;
  /** Rounded down. For the caller to show, never to gate on. */
  bits: number;
}

const WORD_BOUNDS = { min: 4, max: 12, fallback: 6 } as const;
const CHARACTER_BOUNDS = { min: 8, max: 48, fallback: 16 } as const;

function clamp(count: unknown, bounds: { min: number; max: number; fallback: number }): number {
  if (typeof count !== "number" || !Number.isInteger(count)) return bounds.fallback;
  return Math.min(bounds.max, Math.max(bounds.min, count));
}

/** One draw. Call it again for another; nothing here remembers the last one. */
export function suggestPassphrase(kind: SuggestionKind, count?: number): Suggestion {
  if (kind === "characters") {
    const length = clamp(count, CHARACTER_BOUNDS);
    let value = "";
    for (let i = 0; i < length; i += 1) {
      value += CHARACTERS[crypto.randomInt(CHARACTERS.length)];
    }
    return {
      value,
      kind,
      count: length,
      bits: Math.floor(length * Math.log2(CHARACTERS.length)),
    };
  }

  const words = clamp(count, WORD_BOUNDS);
  const drawn: string[] = [];
  for (let i = 0; i < words; i += 1) {
    // With replacement. A draw that skipped a repeat would be drawing from a
    // smaller pool each time and would not be worth the bits it claims.
    drawn.push(WORDS[crypto.randomInt(WORDS.length)]);
  }
  return {
    value: drawn.join("-"),
    kind,
    count: words,
    bits: Math.floor(words * Math.log2(WORDS.length)),
  };
}
