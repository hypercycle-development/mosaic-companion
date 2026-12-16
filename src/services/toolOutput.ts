/**
 * toolOutput.ts — JSON-safe truncation of oversized tool results (WP3).
 *
 * Contract:
 * - text <= TOOL_OUTPUT_LIMIT (or empty): returned unchanged.
 * - text > limit and valid JSON: a JSON envelope built with JSON.stringify,
 *   whose serialized length is guaranteed <= TOOL_OUTPUT_LIMIT via a
 *   serialize-check-shrink loop (escaping can expand the preview).
 * - text > limit, not valid JSON: notice line first, then a raw cut sized
 *   so the total is guaranteed <= TOOL_OUTPUT_LIMIT.
 */

export const TOOL_OUTPUT_LIMIT = 8000;

/** Initial preview sieve for the JSON envelope (approved value) */
const JSON_PREVIEW_SIEVE = 6000;

const safeName = (toolName: string): string =>
  (toolName || "tool").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40);

const noticeLine = (
  name: string,
  limit: number,
  original: number,
): string =>
  `\n\n[Tool output from ${name} truncated: showing first ${limit} of ${original} chars. If you need more, call the tool again with narrower arguments.]`;

export const truncateToolOutput = (
  text: string,
  toolName: string,
): string => {
  if (!text || text.length <= TOOL_OUTPUT_LIMIT) return text;

  const name = safeName(toolName);

  // JSON branch: the whole text must parse as valid JSON.
  let isJson = false;
  try {
    JSON.parse(text);
    isJson = true;
  } catch {
    isJson = false;
  }

  if (isJson) {
    // Serialize-check-shrink: JSON.stringify can expand quotes, backslashes
    // and control characters, so a fixed preview gives no size guarantee.
    let previewLen = Math.min(JSON_PREVIEW_SIEVE, text.length);
    let envelope = "";
    for (;;) {
      envelope = JSON.stringify({
        truncated: true,
        tool: name,
        originalLength: text.length,
        truncatedAt: previewLen,
        preview: text.slice(0, previewLen),
        note: `[Tool output from ${name} truncated: showing first ${previewLen} of ${text.length} chars. If you need more, call the tool again with narrower arguments.]`,
      });
      if (envelope.length <= TOOL_OUTPUT_LIMIT || previewLen === 0) break;
      previewLen = Math.floor(previewLen / 2);
    }
    return envelope;
  }

  // Plain-text branch: notice first, then a raw cut sized so the
  // total stays within TOOL_OUTPUT_LIMIT (E4 contract). The notice
  // reports the true shown count, so cut and notice length are
  // resolved together (the loop re-runs if the digit count shifts).
  let cut = TOOL_OUTPUT_LIMIT;
  for (;;) {
    const next = Math.max(0, TOOL_OUTPUT_LIMIT - noticeLine(name, cut, text.length).length);
    if (next === cut) break;
    cut = next;
  }
  return text.slice(0, cut) + noticeLine(name, cut, text.length);
};
