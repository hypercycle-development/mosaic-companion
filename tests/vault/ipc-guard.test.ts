/**
 * 9 IPC trust boundary - static regression test for the Vault channels.
 *
 * Every `vault:` channel exposed over IPC must reject calls that do not come
 * from the main window's main frame: addons, webviews and sub-frames must not
 * be able to read or mutate Vault state. That invariant lives in
 * `electron/main.ts` as `requireTrustedMain(event)` / `isTrustedMainRenderer(event)`
 * and is easy to lose - adding a new channel and forgetting the guard produces a
 * fully working feature that no test notices.
 *
 * This test closes that hole statically. It parses the real sources instead of
 * exercising a mock, so channels added later are covered without anyone
 * remembering to register them here.
 *
 * Asserted:
 *   1. the scanner finds a non-empty Vault surface; every `vault:` channel is
 *      registered in `electron/main.ts`, once, with `ipcMain.handle`;
 *   2. the preload bridge exposes exactly the channels main registers - no dead
 *      surface (invoke with no handler), no hidden channel;
 *   3. every Vault handler enforces the boundary FIRST: the guard is the
 *      handler's first statement;
 *   4. the guard helpers still check frame identity, window liveness and the
 *      main window's own webContents;
 *   5. no Vault channel is guarded against the secure-import window instead;
 *   6. the detector is not vacuous - synthetic unguarded, comment-only and
 *      guard-too-late handlers are flagged, a guarded one passes.
 */
import fs from "fs";
import path from "path";
import assert from "assert";

// ---------------------------------------------------------------- harness

let passed = 0;
const failures: string[] = [];

function check(name: string, fn: () => void): void {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    const line = `${name}: ${err instanceof Error ? err.message : String(err)}`;
    failures.push(line);
    console.log(`FAIL  ${line}`);
  }
}

function section(title: string): void {
  console.log(`\n${title}`);
}

// ---------------------------------------------------------------- sources

function findRepoRoot(): string {
  const candidates = [
    process.cwd(),
    __dirname,
    path.resolve(__dirname, ".."),
    path.resolve(__dirname, "../.."),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "electron", "main.ts"))) return candidate;
  }
  throw new Error(`could not locate electron/main.ts (looked from: ${candidates.join(", ")})`);
}

const ROOT = findRepoRoot();
const ELECTRON_DIR = path.join(ROOT, "electron");
const MAIN_PATH = path.join(ELECTRON_DIR, "main.ts");
const PRELOAD_PATH = path.join(ELECTRON_DIR, "preload.ts");

const mainSource = fs.readFileSync(MAIN_PATH, "utf8");
const preloadSource = fs.readFileSync(PRELOAD_PATH, "utf8");

// ---------------------------------------------------------------- scanner
//
// Regexes alone are not enough: a handler body spans many lines and the channel
// literal is the only stable anchor. So we walk the source with index
// arithmetic - string literals are skipped, parens/braces are matched, and
// comments are blanked out (length-preserving, so offsets still line up with
// the original file and reported line numbers stay correct).

function readStringLiteral(src: string, i: number): { value: string; end: number } | null {
  const quote = src[i];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  let value = "";
  let j = i + 1;
  while (j < src.length) {
    const ch = src[j];
    if (ch === "\\") {
      value += src[j + 1] ?? "";
      j += 2;
      continue;
    }
    if (ch === quote) return { value, end: j + 1 };
    value += ch;
    j += 1;
  }
  return null;
}

/** Blanks // and block comments. Length-preserving: newlines are kept. */
function stripComments(src: string): string {
  const out = src.split("");
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const lit = readStringLiteral(src, i);
      if (lit) {
        i = lit.end;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") {
        out[i] = " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] !== "\n") out[i] = " ";
        i += 1;
      }
      if (i + 1 < src.length) {
        out[i] = " ";
        out[i + 1] = " ";
        i += 2;
      }
      continue;
    }
    i += 1;
  }
  return out.join("");
}

function matchDelimiter(src: string, openIndex: number, open: string, close: string): number {
  let depth = 0;
  for (let i = openIndex; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const lit = readStringLiteral(src, i);
      if (!lit) return -1;
      i = lit.end - 1;
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function lineOf(src: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < src.length; i += 1) {
    if (src[i] === "\n") line += 1;
  }
  return line;
}

// ---------------------------------------------------------------- registrations

type Registration = {
  channel: string;
  file: string;
  line: number;
  via: "handle" | "handleOnce" | "on" | "once";
  /** Text of the handler expression, comments blanked. */
  handler: string;
};

const REGISTRATION_RE = /\bipcMain\s*\.\s*(handle|handleOnce|on|once)\s*\(/g;

function scanRegistrations(source: string, file: string): Registration[] {
  const clean = stripComments(source);
  const found: Registration[] = [];
  REGISTRATION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = REGISTRATION_RE.exec(clean)) !== null) {
    const openParen = clean.indexOf("(", match.index + match[0].length - 1);
    if (openParen < 0) continue;
    const closeParen = matchDelimiter(clean, openParen, "(", ")");
    if (closeParen < 0) continue;

    let i = openParen + 1;
    while (i < closeParen && /\s/.test(clean[i])) i += 1;
    const channel = readStringLiteral(clean, i);
    if (!channel) continue;

    let j = channel.end;
    while (j < closeParen && /\s/.test(clean[j])) j += 1;
    const handlerStart = clean[j] === "," ? j + 1 : j;

    found.push({
      channel: channel.value,
      file,
      line: lineOf(clean, match.index),
      via: match[1] as Registration["via"],
      handler: clean.slice(handlerStart, closeParen),
    });
  }
  return found;
}

/** Everything after the handler's arrow, i.e. its actual body. */
function handlerBody(handler: string): string {
  const arrow = handler.indexOf("=>");
  return arrow < 0 ? handler : handler.slice(arrow + 2);
}

const GUARD_CALL_RE =
  /(?:^|[^A-Za-z0-9_$])(?:requireTrustedMain|isTrustedMainRenderer)\s*\(\s*event\s*\)/;

/** Offset of the guard call inside the handler body, or -1 when there is none. */
function guardIndex(handler: string): number {
  const body = handlerBody(handler);
  const match = GUARD_CALL_RE.exec(body);
  if (!match) return -1;
  const ident = match[0].search(/requireTrustedMain|isTrustedMainRenderer/);
  return match.index + ident;
}

/**
 * True when nothing but the handler's opening brace precedes the guard.
 *
 * Two shapes both count, and both only when they are the first statement:
 *   - the throwing helper:  requireTrustedMain(event);
 *   - the boolean helper:   if (!isTrustedMainRenderer(event)) return ...;
 * A bare `if (isTrustedMainRenderer(event))` does NOT count: without the
 * negation the body still runs for an untrusted sender.
 */
function guardIsFirstStatement(handler: string): boolean {
  const index = guardIndex(handler);
  if (index < 0) return false;
  const prefix = handlerBody(handler).slice(0, index);
  return /^[\s{]*$/.test(prefix) || /^[\s{]*if\s*\(\s*!\s*$/.test(prefix);
}

// ---------------------------------------------------------------- helpers from main.ts

function extractFunction(source: string, name: string): string {
  const clean = stripComments(source);
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(clean);
  if (!match) throw new Error(`function ${name}() not found in electron/main.ts`);
  const openParen = clean.indexOf("(", match.index);
  const closeParen = matchDelimiter(clean, openParen, "(", ")");
  if (closeParen < 0) throw new Error(`unbalanced parameter list for ${name}()`);
  let i = closeParen + 1;
  while (i < clean.length && clean[i] !== "{") i += 1;
  const bodyEnd = matchDelimiter(clean, i, "{", "}");
  if (bodyEnd < 0) throw new Error(`unbalanced body for ${name}()`);
  return clean.slice(i, bodyEnd + 1);
}

// ---------------------------------------------------------------- the surface

const mainRegistrations = scanRegistrations(mainSource, MAIN_PATH);
const vaultRegistrations = mainRegistrations.filter((r) => r.channel.startsWith("vault:"));
const registeredChannels = vaultRegistrations.map((r) => r.channel);

function preloadInvocations(source: string): string[] {
  const clean = stripComments(source);
  const channels = new Set<string>();
  const re = /\bipcRenderer\s*\.\s*invoke\s*\(\s*/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(clean)) !== null) {
    const lit = readStringLiteral(clean, match.index + match[0].length);
    if (lit && lit.value.startsWith("vault:")) channels.add(lit.value);
  }
  return [...channels];
}

const preloadChannels = preloadInvocations(preloadSource);

// ---------------------------------------------------------------- 1. inventory

section("vault IPC surface");

check("the scanner finds the Vault IPC surface", () => {
  assert.ok(
    vaultRegistrations.length > 0,
    "no vault: handler found in electron/main.ts - the scanner or the source layout changed",
  );
  assert.ok(preloadChannels.length > 0, "no vault: channel found in electron/preload.ts");
  console.log(
    `        ${vaultRegistrations.length} registered, ${preloadChannels.length} exposed in preload`,
  );
});

check("every vault: channel is registered in electron/main.ts", () => {
  const electronFiles: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
        walk(full);
      } else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry.name)) {
        electronFiles.push(full);
      }
    }
  };
  walk(ELECTRON_DIR);

  const strays: string[] = [];
  for (const file of electronFiles) {
    if (path.resolve(file) === path.resolve(MAIN_PATH)) continue;
    for (const reg of scanRegistrations(fs.readFileSync(file, "utf8"), file)) {
      if (reg.channel.startsWith("vault:")) {
        strays.push(`${reg.channel} in ${path.relative(ROOT, file)}:${reg.line}`);
      }
    }
  }
  assert.deepEqual(
    strays,
    [],
    "vault: channels must be registered in electron/main.ts only, next to the guard",
  );
});

check("no vault: channel is registered twice", () => {
  const seen = new Map<string, number>();
  for (const reg of vaultRegistrations) {
    const previous = seen.get(reg.channel);
    assert.equal(
      previous,
      undefined,
      `${reg.channel} is registered twice (lines ${previous} and ${reg.line})`,
    );
    seen.set(reg.channel, reg.line);
  }
});

check("vault: channels use ipcMain.handle, not fire-and-forget", () => {
  const odd = vaultRegistrations
    .filter((r) => r.via !== "handle")
    .map((r) => `${r.channel} via ipcMain.${r.via} (line ${r.line})`);
  assert.deepEqual(
    odd,
    [],
    "a vault: channel registered with on/once gives the renderer no promise to await",
  );
});

// ---------------------------------------------------------------- 2. parity

section("preload bridge parity");

check("every channel main registers is exposed in preload", () => {
  const missing = registeredChannels.filter((c) => !preloadChannels.includes(c));
  assert.deepEqual(missing, [], "registered but unreachable from the renderer (dead IPC surface)");
});

check("every channel preload exposes is registered in main", () => {
  const orphans = preloadChannels.filter((c) => !registeredChannels.includes(c));
  assert.deepEqual(
    orphans,
    [],
    "preload invokes a channel with no ipcMain.handle - it rejects at runtime",
  );
});

check("the preload bridge exposes no vault: channel outside invoke()", () => {
  const clean = stripComments(preloadSource);
  const leaks: string[] = [];
  const re = /\bipcRenderer\s*\.\s*(send|sendSync|postMessage)\s*\(\s*/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(clean)) !== null) {
    const lit = readStringLiteral(clean, match.index + match[0].length);
    if (lit && lit.value.startsWith("vault:")) {
      leaks.push(`${lit.value} via ipcRenderer.${match[1]}`);
    }
  }
  assert.deepEqual(
    leaks,
    [],
    "vault: channels must go through invoke() so main can enforce the trust boundary",
  );
});

// ---------------------------------------------------------------- 3. guarded

section("trust boundary in every handler");

for (const reg of vaultRegistrations) {
  check(`${reg.channel} (main.ts:${reg.line}) enforces the trust boundary`, () => {
    assert.ok(
      guardIndex(reg.handler) >= 0,
      `handler for ${reg.channel} has no requireTrustedMain(event) or ` +
        `isTrustedMainRenderer(event) guard - add it as the first statement`,
    );
    assert.ok(
      guardIsFirstStatement(reg.handler),
      `handler for ${reg.channel} does work before the guard - the guard must be the first ` +
        `statement so nothing runs for an untrusted sender`,
    );
  });
}

check("no Vault channel is guarded against the secure-import window", () => {
  const wrongGuard = vaultRegistrations
    .filter((r) => /isTrustedSecureImportRenderer\s*\(\s*event\s*\)/.test(r.handler))
    .map((r) => `${r.channel} (line ${r.line})`);
  assert.deepEqual(
    wrongGuard,
    [],
    "the secure-import window must never reach Vault state - use requireTrustedMain",
  );
});

// ---------------------------------------------------------------- 4. helpers

section("guard helpers");

check("requireTrustedMain throws unless isTrustedMainRenderer accepts", () => {
  const body = extractFunction(mainSource, "requireTrustedMain");
  assert.match(
    body,
    /if\s*\(\s*!\s*isTrustedMainRenderer\s*\(\s*event\s*\)\s*\)\s*throw\b/,
    "requireTrustedMain must stay the throwing wrapper around isTrustedMainRenderer",
  );
  assert.match(
    body,
    /throw\s+new\s+Error\s*\(\s*["'`]FORBIDDEN["'`]\s*\)/,
    "the rejection must stay a plain Error('FORBIDDEN') the renderer can recognise",
  );
});

check("isTrustedMainRenderer pins the sender to the main window's main frame", () => {
  const body = extractFunction(mainSource, "isTrustedMainRenderer");
  assert.match(body, /\bmainWindow\b/, "must compare against the module's mainWindow");
  assert.match(
    body,
    /event\s*\.\s*sender\s*\.\s*id\s*===\s*\w+\s*\.\s*webContents\s*\.\s*id/,
    "must check event.sender.id against a known webContents id",
  );
  assert.match(
    body,
    /event\s*\.\s*senderFrame\s*===\s*\w+\s*\.\s*webContents\s*\.\s*mainFrame/,
    "must reject sub-frames by comparing senderFrame to the window's mainFrame",
  );
  assert.match(body, /isDestroyed\s*\(\s*\)/, "must not trust a destroyed window");
  assert.match(body, /senderFrame/, "a null senderFrame must not be accepted");
});

// ---------------------------------------------------------------- 5. not vacuous

section("detector sanity (the checks above can actually fail)");

const guard = "requireTrustedMain(event);";

check("a guarded handler passes", () => {
  assert.ok(guardIndex(`(event) => { ${guard} return 1; }`) >= 0);
  assert.ok(guardIsFirstStatement(`(event) => { ${guard} return 1; }`));
});

check("the boolean form (isTrustedMainRenderer) also counts", () => {
  assert.ok(
    guardIsFirstStatement(`(event) => { if (!isTrustedMainRenderer(event)) throw new Error("x"); }`),
  );
});

check("the boolean form still fails when it runs after the work", () => {
  const handler = `(event) => { const boxes = vaultGetBoxes(); if (!isTrustedMainRenderer(event)) return []; return boxes; }`;
  assert.equal(guardIsFirstStatement(handler), false);
});

check("a non-negated isTrustedMainRenderer check does not count as a guard", () => {
  assert.equal(
    guardIsFirstStatement(`(event) => { if (isTrustedMainRenderer(event)) return 1; }`),
    false,
  );
});

check("an unguarded handler is flagged", () => {
  assert.equal(guardIndex(`(event) => { return vaultGetBoxes(); }`), -1);
  assert.equal(guardIsFirstStatement(`(event) => { return vaultGetBoxes(); }`), false);
});

check("a guard that only appears in a comment is flagged", () => {
  const handler = stripComments(`(event) => {\n  // ${guard}\n  return vaultGetBoxes();\n}`);
  assert.equal(guardIndex(handler), -1);
  assert.equal(guardIsFirstStatement(handler), false);
});

check("a guard that runs after the work is flagged", () => {
  const handler = `(event) => { const boxes = vaultGetBoxes(); ${guard} return boxes; }`;
  assert.ok(guardIndex(handler) >= 0, "the guard is present...");
  assert.equal(guardIsFirstStatement(handler), false, "...but it is not first, so it must fail");
});

check("a lookalike identifier is not mistaken for the guard", () => {
  assert.equal(guardIndex(`(event) => { requireTrustedMainLater(event); }`), -1);
});

// ---------------------------------------------------------------- summary

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.log("\nFailures:");
  for (const failure of failures) console.log(`  - ${failure}`);
  process.exitCode = 1;
} else {
  console.log("\nvault IPC trust boundary intact");
}

