/**
 * Generic record envelope — seal/open for machine-authored records
 * (WP0 step 2, #110 rev 4 §11.2). Run with:
 *
 *   npm run test:vault-record-envelope
 *
 * The contract under test is the strict one: NO plaintext fallback, ever.
 * The stub's `decryptString` throws unless a test says otherwise, so every
 * successful seal must call `enableStubRoundTrip()` first — `sealRecord`
 * verifies its own output and throws rather than degrade.
 */

import assert from "assert";
import {
  app,
  enableStubRoundTrip,
  resetSafeStorage,
  safeStorage,
} from "../stubs/electron";
import * as envelope from "../../electron/integrations/vault/record-envelope";

let passed = 0;
function check(name: string, fn: () => void): void {
  resetSafeStorage();
  const realPlatform = process.platform;
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`  FAIL ${name}`);
    console.error(`       ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  } finally {
    Object.defineProperty(process, "platform", { value: realPlatform });
  }
}

/** Seal for real, asserting that it actually encrypted. */
function sealOk(boxId: string, value: unknown): string {
  enableStubRoundTrip();
  const sealed = envelope.sealRecord(boxId, value);
  assert.equal(sealed.encrypted, true, "expected this seal to encrypt");
  return sealed.json;
}

function valueOf(record: envelope.OpenedRecord): unknown {
  assert.notEqual(record.state, "corrupt", `corrupt: ${(record as { reason?: string }).reason}`);
  return (record as { value: unknown }).value;
}

function reasonOf(record: envelope.OpenedRecord): string {
  assert.equal(record.state, "corrupt");
  return (record as { reason: string }).reason;
}

// =============================================================================

console.log("\nModule surface");

check("the module exports no plaintext write path and no fallback", () => {
  // Documented absence of a plaintext fallback: the only export that produces
  // bytes is sealRecord, and its SealedRecord type pins encrypted: true.
  const runtimeExports = Object.keys(envelope).sort();
  assert.deepEqual(runtimeExports, ["openRecord", "sealRecord"]);
});

console.log("\nGeneric round-trip");

check("an arbitrary object round-trips", () => {
  const value = { seq: 7, proposalId: "p-1", kind: "append", canonicalDigest: "abc", payload: { a: 1 }, createdAt: 42 };
  assert.deepEqual(valueOf(envelope.openRecord("box-1", sealOk("box-1", value))), value);
});

check("an empty object round-trips", () => {
  assert.deepEqual(valueOf(envelope.openRecord("box-1", sealOk("box-1", {}))), {});
});

check("a string value round-trips", () => {
  assert.equal(valueOf(envelope.openRecord("box-1", sealOk("box-1", "hello"))), "hello");
});

check("null and false round-trip as values, not as corruption", () => {
  assert.equal(valueOf(envelope.openRecord("box-1", sealOk("box-1", null))), null);
  assert.equal(valueOf(envelope.openRecord("box-1", sealOk("box-1", false))), false);
});

check("a sealed record carries no plaintext of the payload", () => {
  const value = { secret: "hunter2" };
  const json = sealOk("box-1", value);
  assert.equal(json.includes("hunter2"), false, "content leaked into the file");
  assert.equal(json.includes("secret"), false, "a key leaked into the file");
  const parsed = JSON.parse(json);
  assert.equal(parsed.boxId, "box-1");
  assert.equal(typeof parsed.enc, "string");
  assert.equal("value" in parsed, false, "plaintext value sits next to the ciphertext");
});

console.log("\nboxId binding");

check("a blob opened with the wrong boxId is corrupt, not served", () => {
  const json = sealOk("box-1", { n: 1 });
  const record = envelope.openRecord("box-2", json);
  assert.equal(record.state, "corrupt");
  assert.match(reasonOf(record), /different box/);
});

check("a blob whose outer boxId lies is still bound by the sealed one", () => {
  const json = sealOk("box-1", { n: 1 });
  const parsed = JSON.parse(json);
  parsed.boxId = "box-9"; // outer field is unauthenticated convenience
  const record = envelope.openRecord("box-1", JSON.stringify(parsed));
  assert.deepEqual(valueOf(record), { n: 1 });
});

check("box A's blob copied over box B's file is refused", () => {
  const json = sealOk("box-a", { secret: "a" });
  const record = envelope.openRecord("box-b", json);
  assert.equal(record.state, "corrupt");
  assert.match(reasonOf(record), /different box/);
});

console.log("\nLegacy and corrupt input");

check("a plaintext record file opens as legacy", () => {
  const raw = JSON.stringify({ value: { seq: 1 } });
  const record = envelope.openRecord("box-1", raw);
  assert.equal(record.state, "legacy");
  assert.deepEqual(record.value, { seq: 1 });
});

check("a value that looks like ciphertext is still just a legacy value", () => {
  // Discrimination is out-of-band — which key is present — never a prefix on
  // a user-supplied or machine-authored string.
  const raw = JSON.stringify({ value: "MOSAIC-VAULT-V1\n{\"boxId\":\"box-1\"}" });
  const record = envelope.openRecord("box-1", raw);
  assert.equal(record.state, "legacy");
});

check("text that is not JSON is corrupt", () => {
  assert.equal(envelope.openRecord("box-1", "{ not json").state, "corrupt");
  assert.equal(envelope.openRecord("box-1", "").state, "corrupt");
});

check("JSON with neither shape is corrupt, not empty", () => {
  assert.equal(envelope.openRecord("box-1", JSON.stringify({ boxId: "box-1" })).state, "corrupt");
  assert.equal(envelope.openRecord("box-1", "[]").state, "corrupt");
  assert.equal(envelope.openRecord("box-1", "null").state, "corrupt");
  assert.equal(envelope.openRecord("box-1", "42").state, "corrupt");
});

check("a blob that will not decrypt is corrupt, in the user's terms", () => {
  const json = sealOk("box-1", { n: 1 });
  resetSafeStorage(); // default stub: decryptString throws, as on a machine without the key
  const record = envelope.openRecord("box-1", json);
  assert.equal(record.state, "corrupt");
  assert.match(reasonOf(record), /could not be unlocked on this device/);
});

check("a wrong key that happens to pass padding is caught by the canary", () => {
  const json = sealOk("box-1", { n: 1 });
  safeStorage.decryptString = () => "£ÿ garbage that happened to unpad";
  const record = envelope.openRecord("box-1", json);
  assert.equal(record.state, "corrupt");
  assert.match(reasonOf(record), /could not be unlocked on this device/);
});

check("a truncated blob is corrupt, not empty", () => {
  const parsed = JSON.parse(sealOk("box-1", { n: 1 }));
  parsed.enc = parsed.enc.slice(0, Math.floor(parsed.enc.length / 2));
  const record = envelope.openRecord("box-1", JSON.stringify(parsed));
  assert.equal(record.state, "corrupt");
});

check("a blob whose decrypted body has no value is corrupt", () => {
  // Built through the stub's own encryptString so the paired decryptStub can
  // open it — the stub refuses blobs it did not produce, and a hand-made blob
  // would fail as "could not be unlocked" instead of reaching the value check.
  enableStubRoundTrip();
  const enc = safeStorage
    .encryptString("MOSAIC-VAULT-V1\n" + JSON.stringify({ boxId: "box-1" }))
    .toString("base64");
  const record = envelope.openRecord("box-1", JSON.stringify({ boxId: "box-1", enc }));
  assert.equal(record.state, "corrupt");
  assert.match(reasonOf(record), /no value/);
});

check("a plaintext value beside an encrypted blob is corrupt, not served", () => {
  // The `{...content, enc}` accident: serving the plaintext would launder
  // unauthenticated data past the envelope.
  const json = sealOk("box-1", { n: 1 });
  const parsed = JSON.parse(json);
  parsed.value = { forged: true };
  const record = envelope.openRecord("box-1", JSON.stringify(parsed));
  assert.equal(record.state, "corrupt");
});

console.log("\nUnavailable or obfuscated backend");

check("an unavailable backend refuses to seal — no plaintext fallback", () => {
  safeStorage.isEncryptionAvailable = () => false;
  assert.throws(
    () => envelope.sealRecord("box-1", { seq: 1 }),
    /no plaintext fallback/,
  );
});

check("an obfuscated backend (basic_text) refuses to seal", () => {
  // isEncryptionAvailable() is true here; a naive check would seal under
  // obfuscation and report it as protected forever after.
  Object.defineProperty(process, "platform", { value: "linux" });
  safeStorage.getSelectedStorageBackend = () => "basic_text";
  enableStubRoundTrip();
  assert.throws(
    () => envelope.sealRecord("box-1", { seq: 1 }),
    /basic_text/,
  );
});

check("a real keyring backend seals normally", () => {
  Object.defineProperty(process, "platform", { value: "linux" });
  safeStorage.getSelectedStorageBackend = () => "gnome_libsecret";
  const json = sealOk("box-1", { seq: 1 });
  assert.deepEqual(valueOf(envelope.openRecord("box-1", json)), { seq: 1 });
});

check("seal refuses before the app is ready", () => {
  app.isReady = () => false;
  enableStubRoundTrip();
  assert.throws(() => envelope.sealRecord("box-1", { seq: 1 }), /unavailable/);
});

console.log("\nSeal failure and read-back failure");

check("an encryptString that throws propagates as a seal error", () => {
  enableStubRoundTrip();
  safeStorage.encryptString = () => {
    throw new Error("keychain says no");
  };
  assert.throws(() => envelope.sealRecord("box-1", { seq: 1 }), /failed to seal record/);
});

check("a seal that reads back as something else is never returned", () => {
  // §11.2 read-back: the caller is about to write this; a blob that does not
  // open again is the one outcome with no recovery.
  enableStubRoundTrip();
  safeStorage.decryptString = () => "something else entirely";
  assert.throws(() => envelope.sealRecord("box-1", { seq: 1 }), /failed to seal record/);
});

check("a seal whose verification throws is never returned", () => {
  // Stub default: decryptString throws. Same verdict by a different route.
  assert.throws(() => envelope.sealRecord("box-1", { seq: 1 }), /failed to seal record/);
});

check("a failed seal leaves the caller free to keep the file bytes untouched", () => {
  // The module has no write API, so the only bytes it can touch are the ones
  // a caller hands it. Simulate the caller's duty: an existing corrupt record
  // plus a seal failure must end with the same corrupt record — not empty,
  // not legacy, not silently replaced.
  const corrupt = "{ half a journal";
  enableStubRoundTrip();
  safeStorage.encryptString = () => {
    throw new Error("keychain says no");
  };
  let replacement: string | undefined;
  try {
    replacement = envelope.sealRecord("box-1", { seq: 1 }).json;
  } catch {
    // refused — the caller keeps the original bytes
  }
  assert.equal(replacement, undefined, "a failed seal must not hand back a file body");
  assert.equal(envelope.openRecord("box-1", corrupt).state, "corrupt");
});

console.log(`\n${passed} passed`);
if (process.exitCode) console.log("(with failures)");
