/**
 * What the editor may reach, at each level the user can choose. Run with:
 *
 *   npx esbuild tests/ide/boundary.test.ts --bundle --platform=node \
 *     --alias:electron=./tests/stubs/electron.ts \
 *     --outfile=dist/ide-boundary.test.cjs && node dist/ide-boundary.test.cjs
 *
 * The editor is the one place in the app a user may deliberately point at
 * anything, so this is a default rather than a wall — and the test that
 * matters is the middle level: lifting the scope rules must not lift the
 * credential ones, because those are not about scope.
 */

import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";
import { app, resetUserData } from "../stubs/electron";
import { resetBoundariesForTest } from "../../electron/grants/mediator";
import { ideRefusal } from "../../electron/integrations/ide/boundary";

let passed = 0;
function check(name: string, fn: () => void): void {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`  FAIL ${name}`);
    console.error(`       ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

let home = "";
let outside = "";

function dirIn(root: string, ...segments: string[]): string {
  const dir = path.join(root, ...segments);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function reset(): void {
  resetUserData();
  home = fs.mkdtempSync(path.join(os.tmpdir(), "mosaic-ide-home-"));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), "mosaic-ide-out-"));
  const userData = dirIn(home, ".config", "mosaic-companion");
  app.getPath = (name: string): string => {
    if (name === "home") return home;
    if (name === "userData") return userData;
    return dirIn(userData, name);
  };
  resetBoundariesForTest();
}

console.log("\nwhat the editor may reach");

check("protected refuses what a grant would be refused", () => {
  reset();
  const work = dirIn(home, "work");
  assert.strictEqual(ideRefusal(work, "protected"), null, "an ordinary folder is fine");
  assert.ok(ideRefusal(outside, "protected"), "outside home");
  assert.ok(ideRefusal(home, "protected"), "home itself");
  assert.ok(ideRefusal(dirIn(home, ".ssh"), "protected"), "a credential directory");
  assert.ok(ideRefusal(app.getPath("userData"), "protected"), "our own profile");
});

check("the middle level lifts the scope rules and keeps the credential ones", () => {
  // This is the whole point of there being three rather than two. "Outside
  // your home folder" is a scope rule and the user's to lift; "inside .ssh"
  // is not a scope rule.
  reset();
  assert.strictEqual(ideRefusal(outside, "secrets"), null, "outside home is now theirs to choose");
  assert.strictEqual(ideRefusal(home, "secrets"), null, "and so is home itself");
  assert.ok(ideRefusal(dirIn(home, ".ssh"), "secrets"), "a credential directory is not");
  assert.ok(ideRefusal(dirIn(home, ".aws"), "secrets"), "nor another one");
  assert.ok(ideRefusal(app.getPath("userData"), "secrets"), "nor our own profile");
});

check("a file named like a credential is refused by name, at both levels", () => {
  // The second half of this is the fix for a review finding: the default was
  // LAXER than the level below it. `fixedDenyReason` — the grant layer's rule
  // — has no credential-name check, so with only that applied, `~/.npmrc` and
  // a stray `.pem` opened at "Your own files" and were refused at "Anywhere
  // except where secrets live". Each level must be at least as strict as the
  // one under it.
  reset();
  const work = dirIn(home, "work");
  for (const name of ["id_rsa", ".npmrc", ".netrc", "deploy.pem"]) {
    const file = path.join(work, name);
    fs.writeFileSync(file, "x");
    assert.ok(ideRefusal(file, "secrets"), `${name} at the middle level`);
    assert.ok(ideRefusal(file, "protected"), `${name} at the default level`);
  }
});

check("no level is laxer than the one below it", () => {
  // The invariant the test above is one instance of. Anything refused at
  // `secrets` must be refused at `protected`; `open` refuses nothing.
  reset();
  const work = dirIn(home, "work");
  const candidates = [outside, home, dirIn(home, ".ssh"), app.getPath("userData"), work];
  for (const name of [".npmrc", "config", "id_ed25519"]) {
    const file = path.join(work, name);
    fs.writeFileSync(file, "x");
    candidates.push(file);
  }
  for (const candidate of candidates) {
    if (ideRefusal(candidate, "secrets")) {
      assert.ok(ideRefusal(candidate, "protected"), `${candidate} is refused below but not above`);
    }
    assert.strictEqual(ideRefusal(candidate, "open"), null, candidate);
  }
});

check("open is open", () => {
  reset();
  assert.strictEqual(ideRefusal(outside, "open"), null);
  assert.strictEqual(ideRefusal(dirIn(home, ".ssh"), "open"), null);
  assert.strictEqual(ideRefusal(app.getPath("userData"), "open"), null);
});

check("a link into a credential directory is refused, not followed", () => {
  // Resolve first, compare second — the add-on file jail's rule. The other
  // order looks identical and escapes.
  reset();
  const secrets = dirIn(home, ".ssh");
  const link = path.join(dirIn(home, "work"), "shortcut");
  fs.symlinkSync(secrets, link, "dir");
  assert.ok(ideRefusal(link, "protected"), "protected");
  assert.ok(ideRefusal(link, "secrets"), "and at the middle level too");
});

check("a path that does not exist yet is judged by where it would go", () => {
  // `create-file` names something that is not there, and a string compared
  // against nothing is a string that gets through.
  reset();
  assert.ok(
    ideRefusal(path.join(home, ".ssh", "new-key"), "protected"),
    "a file about to be created inside a credential directory",
  );
  assert.strictEqual(
    ideRefusal(path.join(home, "work", "notes", "today.md"), "protected"),
    null,
    "and an ordinary one is still fine",
  );
});

check("a traversal is resolved before it is judged", () => {
  reset();
  const sneak = path.join(home, "work", "..", ".ssh");
  assert.ok(ideRefusal(sneak, "protected"), "protected");
  assert.ok(ideRefusal(sneak, "secrets"), "and at the middle level");
});

console.log(`\n${passed} checks passed\n`);
