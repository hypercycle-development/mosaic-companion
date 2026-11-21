/**
 * Gatekeeper — manifest policy + WASM host functions.
 * Run with:
 *
 *   npm run test:gatekeeper
 *
 * Plain assertions, no test framework, same shape as `tests/vault/encryption.test.ts`.
 * The electron stub covers the one Electron dependency in the chain:
 * `chronicle.getChronicle()` resolves `app.getPath("userData")` lazily, so the
 * gatekeeper runs unmodified against the stub's temp directory and writes real
 * chronicle JSONL files we can assert on.
 */

import assert from "assert";
import fs from "fs";
import path from "path";
import { resetUserData, userDataDir } from "../stubs/electron";
import {
  ManifestGatekeeperPolicy,
  createHostFunctions,
} from "../../electron/integrations/sandbox/gatekeeper";
import { setChronicleInstance, Chronicle } from "../../electron/integrations/sandbox/chronicle";
import type { ToolManifest } from "../../electron/integrations/sandbox/types";

const chroniclesDir = path.join(userDataDir, "chronicles");
setChronicleInstance(new Chronicle(chroniclesDir));

function makeManifest(overrides: Partial<ToolManifest> = {}): ToolManifest {
  return {
    manifestVersion: "1.0",
    id: "test-tool",
    version: "0.1.0",
    displayName: "Test Tool",
    description: "tool under test",
    runtime: { type: "wasm", entry: "tool.wasm" },
    permissions: {
      internet: true,
      allowed_domains: ["api.example.com"],
      files: [],
      services: [],
    },
    resources: { memory: "64m", timeout: "30s" },
    tools: {},
    ...overrides,
  };
}

let passed = 0;

/**
 * Tests are registered synchronously and run sequentially by `main()`. Several
 * tests are async (http_request), so firing each test off as an independent
 * promise would interleave them: `resetUserData()` from the next test would
 * wipe a chronicle the previous test was still asserting on. A sequential
 * runner keeps each test's setup, run, and assertions strictly ordered — and
 * makes failures set the exit code deterministically before the process ends.
 */
type Step =
  | { kind: "header"; text: string }
  | { kind: "test"; name: string; fn: () => void | Promise<void> };

const steps: Step[] = [];

function section(text: string): void {
  steps.push({ kind: "header", text });
}

function check(name: string, fn: () => void | Promise<void>): void {
  steps.push({ kind: "test", name, fn });
}

async function main(): Promise<void> {
  for (const step of steps) {
    if (step.kind === "header") {
      console.log(`\n${step.text}`);
      continue;
    }
    resetUserData();
    try {
      await step.fn();
      passed += 1;
      console.log(`  ok  ${step.name}`);
    } catch (error) {
      console.error(`  FAIL ${step.name}`);
      console.error(`       ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  }
  console.log(`\n${passed} passed${process.exitCode ? " (with failures)" : ""}`);
}

/** Read a tool's chronicle entries (raw JSONL lines). */
function chronicleLines(toolId: string): unknown[] {
  const p = path.join(chroniclesDir, toolId, "chronicle.jsonl");
  if (!fs.existsSync(p)) return [];
  return fs
    .readFileSync(p, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l));
}

// =============================================================================

section("Domain policy");

check("unregistered tools are denied everything", () => {
  const policy = new ManifestGatekeeperPolicy();
  const d = policy.checkDomain("ghost", "api.example.com");
  assert.equal(d.allowed, false);
  assert.match(d.reason!, /not registered/);
});

check("a tool without internet permission is denied even for allowed domains", () => {
  const policy = new ManifestGatekeeperPolicy();
  policy.registerTool(makeManifest({ permissions: { internet: false, allowed_domains: ["api.example.com"], files: [], services: [] } }));
  const d = policy.checkDomain("test-tool", "api.example.com");
  assert.equal(d.allowed, false);
  assert.match(d.reason!, /no internet permission/);
});

check("domains outside the allowlist are denied", () => {
  const policy = new ManifestGatekeeperPolicy();
  policy.registerTool(makeManifest());
  const d = policy.checkDomain("test-tool", "evil.example.net");
  assert.equal(d.allowed, false);
  assert.match(d.reason!, /not in allowlist/);
});

check("domain matching is case-insensitive and trimmed", () => {
  const policy = new ManifestGatekeeperPolicy();
  policy.registerTool(makeManifest());
  assert.equal(policy.checkDomain("test-tool", "  API.Example.COM ").allowed, true);
});

section("File path policy");

check("paths outside the allowed prefix are denied", () => {
  const policy = new ManifestGatekeeperPolicy();
  policy.registerTool(makeManifest({ permissions: { internet: false, allowed_domains: [], files: ["/tmp/mosaic-data"], services: [] } }));
  assert.equal(policy.checkFilePath("test-tool", "/tmp/mosaic-data/file.txt").allowed, true);
  const d = policy.checkFilePath("test-tool", "/etc/passwd");
  assert.equal(d.allowed, false);
});

check("path traversal cannot escape the allowed prefix", () => {
  const policy = new ManifestGatekeeperPolicy();
  policy.registerTool(makeManifest({ permissions: { internet: false, allowed_domains: [], files: ["/tmp/mosaic-data"], services: [] } }));
  // resolve() collapses the ../, so the resolved path must still sit under the prefix
  const d = policy.checkFilePath("test-tool", "/tmp/mosaic-data/../../etc/passwd");
  assert.equal(d.allowed, false);
  assert.match(d.reason!, /not in allowed paths/);
});

check("prefix guard: /foo/bar allows /foo/bar/file.txt but rejects /foo/barbaz/file.txt", () => {
  const policy = new ManifestGatekeeperPolicy();
  policy.registerTool(makeManifest({ permissions: { internet: false, allowed_domains: [], files: ["/foo/bar"], services: [] } }));
  assert.equal(policy.checkFilePath("test-tool", "/foo/bar/file.txt").allowed, true);
  const d = policy.checkFilePath("test-tool", "/foo/barbaz/file.txt");
  assert.equal(d.allowed, false);
  assert.match(d.reason!, /not in allowed paths/);
});

check("a tool with no file permissions is denied all paths", () => {
  const policy = new ManifestGatekeeperPolicy();
  policy.registerTool(makeManifest());
  const d = policy.checkFilePath("test-tool", "/tmp/anything");
  assert.equal(d.allowed, false);
  assert.match(d.reason!, /no file permissions/);
});

section("Service policy");

check("undeclared services are denied", () => {
  const policy = new ManifestGatekeeperPolicy();
  policy.registerTool(makeManifest({ permissions: { internet: false, allowed_domains: [], files: [], services: ["elasticsearch"] } }));
  assert.equal(policy.checkService("test-tool", "elasticsearch").allowed, true);
  const d = policy.checkService("test-tool", "postgresql");
  assert.equal(d.allowed, false);
  assert.match(d.reason!, /not allowed/);
});

check("a tool with no service permissions is denied all services", () => {
  const policy = new ManifestGatekeeperPolicy();
  policy.registerTool(makeManifest());
  const d = policy.checkService("test-tool", "elasticsearch");
  assert.equal(d.allowed, false);
  assert.match(d.reason!, /no service permissions/);
});

section("Audit log cap");

check("audit log drops oldest entries beyond MAX_AUDIT_LOG (1000), keeps newest", () => {
  const policy = new ManifestGatekeeperPolicy();
  policy.registerTool(makeManifest());
  for (let i = 0; i < 1001; i++) {
    policy.logDecision({
      timestamp: new Date().toISOString(),
      toolId: "test-tool",
      resource: `resource-${i}`,
      action: "DENY",
      reason: "cap test",
      type: "domain",
    });
  }
  const log = policy.getAuditLog("test-tool");
  assert.equal(log.length, 1000);
  // The oldest entry (resource-0) must be evicted
  assert.ok(!log.some((e) => e.resource === "resource-0"), "resource-0 should be dropped");
  // The kept entries are the newest 1000: resource-1 .. resource-1000
  assert.equal(log[0].resource, "resource-1");
  assert.equal(log[log.length - 1].resource, "resource-1000");
});

section("http_request host function");

check("allowed domains pass through to a mocked fetch", async () => {
  const policy = new ManifestGatekeeperPolicy();
  const manifest = makeManifest();
  policy.registerTool(manifest);
  const hf = createHostFunctions(manifest, policy, new Map());

  // Local fetch mock — no real network. Records every call so the test can
  // verify the host function passes the URL through untouched, and returns
  // a canned response to check the status/body round-trip.
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify({ ok: true, echo: "mock" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const res = JSON.parse(
      await hf.http_request({ toolId: "test-tool" }, "https://api.example.com/anything", "GET", "", ""),
    );
    // The mock was actually called, exactly once, with the right URL and method
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.example.com/anything");
    assert.equal(calls[0].init.method, "GET");
    // Expected status and body round-trip through the host function
    assert.equal(res.status, 200);
    assert.equal(res.body, JSON.stringify({ ok: true, echo: "mock" }));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

check("denied domains throw and are audited", async () => {
  const policy = new ManifestGatekeeperPolicy();
  const manifest = makeManifest();
  policy.registerTool(manifest);
  const hf = createHostFunctions(manifest, policy, new Map());
  await assert.rejects(
    () => hf.http_request({ toolId: "test-tool" }, "https://evil.example.net/steal", "GET", "", ""),
    /Domain denied/,
  );
  // Async checks interleave: the allowed-domain check above appends its ALLOW
  // audit to this same chronicle before this body runs (resets happen at
  // registration, bodies run as microtasks). Count only this request's entry.
  const audits = chronicleLines("test-tool").filter(
    (e) =>
      (e as { type: string }).type === "audit" &&
      (e as { data: { resource: string } }).data.resource === "evil.example.net",
  );
  assert.equal(audits.length, 1);
  const data = (audits[0] as { data: Record<string, unknown> }).data;
  assert.equal(data.action, "DENY");
  assert.equal(data.resource, "evil.example.net");
});

check("invalid URLs are denied and audited", async () => {
  const policy = new ManifestGatekeeperPolicy();
  const manifest = makeManifest();
  policy.registerTool(manifest);
  const hf = createHostFunctions(manifest, policy, new Map());
  await assert.rejects(
    () => hf.http_request({ toolId: "test-tool" }, "not a url", "GET", "", ""),
    /Invalid URL/,
  );
  // Same interleaving as above: earlier checks' audit entries are still in
  // this chronicle, so count only this request's entry.
  const audits = chronicleLines("test-tool").filter(
    (e) =>
      (e as { type: string }).type === "audit" &&
      (e as { data: { resource: string } }).data.resource === "not a url",
  );
  assert.equal(audits.length, 1);
  assert.equal((audits[0] as { data: { action: string } }).data.action, "DENY");
});

console.log("\nRedirect safety");

check("redirects to allowlisted domains are followed", async () => {
  const policy = new ManifestGatekeeperPolicy();
  const manifest = makeManifest();
  policy.registerTool(manifest);
  const hf = createHostFunctions(manifest, policy, new Map());

  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; init: RequestInit }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    if (calls.length === 1) {
      return new Response(null, {
        status: 302,
        headers: { location: "https://api.example.com/redirected" },
      });
    }
    return new Response(JSON.stringify({ landed: true }), { status: 200 });
  }) as typeof fetch;

  try {
    const res = JSON.parse(
      await hf.http_request({ toolId: "test-tool" }, "https://api.example.com/start", "GET", "", ""),
    );
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, "https://api.example.com/redirected");
    assert.equal(calls[1].init.redirect, "manual");
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body), { landed: true });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

check("redirects to non-allowlisted domains are denied and audited", async () => {
  const policy = new ManifestGatekeeperPolicy();
  const manifest = makeManifest();
  policy.registerTool(manifest);
  const hf = createHostFunctions(manifest, policy, new Map());

  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return new Response(null, {
      status: 302,
      headers: { location: "https://evil.example.net/steal" },
    });
  }) as typeof fetch;

  try {
    await assert.rejects(
      () => hf.http_request({ toolId: "test-tool" }, "https://api.example.com/bounce", "GET", "", ""),
      /Domain denied/,
    );
    // The request must NOT have been re-issued to the unapproved host
    assert.equal(calls.length, 1);
    // The denied hop is audited
    const audits = chronicleLines("test-tool").filter(
      (e) =>
        (e as { type: string }).type === "audit" &&
        (e as { data: { resource: string } }).data.resource === "evil.example.net",
    );
    assert.equal(audits.length, 1);
    assert.equal((audits[0] as { data: { action: string } }).data.action, "DENY");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

check("redirect loops are capped", async () => {
  const policy = new ManifestGatekeeperPolicy();
  const manifest = makeManifest();
  policy.registerTool(manifest);
  const hf = createHostFunctions(manifest, policy, new Map());

  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    // Always redirect back to itself — an infinite loop the cap must break
    return new Response(null, {
      status: 302,
      headers: { location: "https://api.example.com/loop" },
    });
  }) as typeof fetch;

  try {
    await assert.rejects(
      () => hf.http_request({ toolId: "test-tool" }, "https://api.example.com/loop", "GET", "", ""),
      /Too many redirects/,
    );
    // Initial request + one per allowed redirect hop (MAX_REDIRECTS = 5)
    assert.equal(calls, 6);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

check("relative Location headers are resolved against the current URL", async () => {
  const policy = new ManifestGatekeeperPolicy();
  const manifest = makeManifest();
  policy.registerTool(manifest);
  const hf = createHostFunctions(manifest, policy, new Map());

  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    if (calls.length === 1) {
      return new Response(null, {
        status: 302,
        headers: { location: "/moved-here" }, // relative — no scheme or host
      });
    }
    return new Response(JSON.stringify({ moved: true }), { status: 200 });
  }) as typeof fetch;

  try {
    const res = JSON.parse(
      await hf.http_request({ toolId: "test-tool" }, "https://api.example.com/old", "GET", "", ""),
    );
    assert.equal(calls.length, 2);
    assert.equal(calls[1], "https://api.example.com/moved-here");
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body), { moved: true });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

check("Authorization and Cookie are stripped when a redirect crosses origins", async () => {
  const manifest = makeManifest({
    permissions: {
      internet: true,
      allowed_domains: ["api.example.com", "partner.example.com"],
      files: [],
      services: [],
    },
  });
  const policy = new ManifestGatekeeperPolicy();
  policy.registerTool(manifest);
  const hf = createHostFunctions(manifest, policy, new Map());

  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; init: RequestInit }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    if (calls.length === 1) {
      return new Response(null, {
        status: 302,
        headers: { location: "https://partner.example.com/handoff" },
      });
    }
    return new Response(JSON.stringify({ handed: true }), { status: 200 });
  }) as typeof fetch;

  try {
    const headers = JSON.stringify({
      Authorization: "Bearer secret",
      Cookie: "session=abc",
      "X-Custom": "keep",
    });
    await hf.http_request(
      { toolId: "test-tool" },
      "https://api.example.com/send-secret",
      "GET",
      headers,
      "",
    );
    // First hop carries the credentials
    const h1 = calls[0].init.headers as Record<string, string>;
    assert.equal(h1["Authorization"], "Bearer secret");
    assert.equal(h1["Cookie"], "session=abc");
    // Second hop is a different origin: credentials must be gone (any casing)
    const h2 = calls[1].init.headers as Record<string, string>;
    const keys2 = Object.keys(h2).map((k) => k.toLowerCase());
    assert.ok(!keys2.includes("authorization"), "Authorization must be stripped on origin change");
    assert.ok(!keys2.includes("cookie"), "Cookie must be stripped on origin change");
    // Non-credential headers survive
    assert.equal(h2["X-Custom"], "keep");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

check("every redirect hop is domain-checked before its fetch", async () => {
  const manifest = makeManifest({
    permissions: {
      internet: true,
      allowed_domains: ["api.example.com", "hop1.example.com", "hop2.example.com"],
      files: [],
      services: [],
    },
  });
  const policy = new ManifestGatekeeperPolicy();
  policy.registerTool(manifest);
  const hf = createHostFunctions(manifest, policy, new Map());

  // Record the interleaving of allowlist checks and fetches
  const events: string[] = [];
  const realCheck = policy.checkDomain.bind(policy);
  (policy as unknown as { checkDomain: (t: string, d: string) => unknown }).checkDomain = (
    toolId: string,
    domain: string,
  ) => {
    events.push(`check ${domain}`);
    return realCheck(toolId, domain);
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    events.push(`fetch ${url}`);
    if (url === "https://api.example.com/chain") {
      return new Response(null, {
        status: 302,
        headers: { location: "https://hop1.example.com/step2" },
      });
    }
    if (url === "https://hop1.example.com/step2") {
      return new Response(null, {
        status: 302,
        headers: { location: "https://hop2.example.com/final" },
      });
    }
    return new Response(JSON.stringify({ chain: "done" }), { status: 200 });
  }) as typeof fetch;

  try {
    const res = JSON.parse(
      await hf.http_request({ toolId: "test-tool" }, "https://api.example.com/chain", "GET", "", ""),
    );
    // Each hop: allowlist check strictly before its fetch
    assert.deepEqual(events, [
      "check api.example.com",
      "fetch https://api.example.com/chain",
      "check hop1.example.com",
      "fetch https://hop1.example.com/step2",
      "check hop2.example.com",
      "fetch https://hop2.example.com/final",
    ]);
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body), { chain: "done" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

section("Input host functions");

check("read_input returns empty string for missing keys, not a throw", () => {
  const policy = new ManifestGatekeeperPolicy();
  const manifest = makeManifest();
  policy.registerTool(manifest);
  const hf = createHostFunctions(manifest, policy, new Map());
  assert.equal(hf.read_input({ toolId: "test-tool" }, "missing"), "");
});

check("read_input returns values seeded into the input map", () => {
  const policy = new ManifestGatekeeperPolicy();
  const manifest = makeManifest({ inputs: { api_key: { type: "secret", description: "key" } } });
  policy.registerTool(manifest);
  const hf = createHostFunctions(manifest, policy, new Map([["api_key", "s3cret"]]));
  assert.equal(hf.read_input({ toolId: "test-tool" }, "api_key"), "s3cret");
});

check("write_input only accepts keys declared in the manifest", () => {
  const policy = new ManifestGatekeeperPolicy();
  const manifest = makeManifest({ inputs: { api_key: { type: "secret", description: "key" } } });
  policy.registerTool(manifest);
  const hf = createHostFunctions(manifest, policy, new Map());
  assert.throws(() => hf.write_input({ toolId: "test-tool" }, "undeclared", "x"), /not declared in manifest/);
});

check("write_input updates the session map, persists via callback, and returns an ack", () => {
  const policy = new ManifestGatekeeperPolicy();
  const manifest = makeManifest({ inputs: { api_key: { type: "secret", description: "key" } } });
  policy.registerTool(manifest);
  const inputData = new Map<string, string>();
  const written: Array<[string, string, string]> = [];
  const hf = createHostFunctions(manifest, policy, inputData, (toolId, key, value) => {
    written.push([toolId, key, value]);
  });
  const ack = hf.write_input({ toolId: "test-tool" }, "api_key", "rotated");
  assert.equal(ack, "ok");
  assert.equal(inputData.get("api_key"), "rotated");
  assert.equal(hf.read_input({ toolId: "test-tool" }, "api_key"), "rotated");
  assert.deepEqual(written, [["test-tool", "api_key", "rotated"]]);
});

section("Log + output host functions");

check("log and write_output land in the tool's chronicle", () => {
  const policy = new ManifestGatekeeperPolicy();
  const manifest = makeManifest();
  policy.registerTool(manifest);
  const hf = createHostFunctions(manifest, policy, new Map());
  hf.log({ toolId: "test-tool" }, "hello from the sandbox");
  hf.write_output({ toolId: "test-tool" }, '{"result":42}');
  hf.write_output({ toolId: "test-tool" }, "not json");
  const entries = chronicleLines("test-tool");
  const logs = entries.filter((e) => (e as { type: string }).type === "log");
  const outputs = entries.filter((e) => (e as { type: string }).type === "output");
  assert.equal(logs.length, 1);
  assert.equal((logs[0] as { data: { message: string } }).data.message, "hello from the sandbox");
  assert.deepEqual((outputs[0] as { data: unknown }).data, { result: 42 });
  assert.deepEqual((outputs[1] as { data: unknown }).data, { raw: "not json" });
});

// All checks are registered synchronously above; `main()` runs them in order
// and prints the summary when the last one settles.
void main();
