import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";
import { applyOwnerOnlyAcl, readEffectiveAcl } from "../../lib/keys/win-acl.mjs";

const SYSTEM32 = "C:\\Windows\\System32";
const STUB_ENV = { SystemRoot: "C:\\Windows", USERNAME: "alice", DOMAIN: "ACME" };

/** Records every spawn call; result may be a value or a function of (exe, args). */
function recorder(result) {
  const calls = [];
  const run = (exe, args, options) => {
    calls.push({ exe, args, options });
    return typeof result === "function" ? result(exe, args) : result;
  };
  return { calls, run };
}

test("applyOwnerOnlyAcl returns owner-only on success", () => {
  const { calls, run } = recorder({ status: 0, stdout: "Successfully processed 1 files; Failed processing 0 files", stderr: "" });
  const state = applyOwnerOnlyAcl("C:\\temp\\f.txt", { platform: "win32", env: STUB_ENV, run, system32: SYSTEM32 });
  assert.equal(state, "owner-only");
  assert.equal(calls.length, 1);
  // The tool must be an absolute System32 path, never a bare name.
  assert.equal(calls[0].exe, "C:\\Windows\\System32\\icacls.exe");
  assert.ok(path.win32.isAbsolute(calls[0].exe));
  assert.deepEqual(calls[0].args, ["C:\\temp\\f.txt", "/inheritance:r", "/grant:r", "ACME\\alice:F"]);
  assert.equal(calls[0].options.windowsHide, true);
  assert.equal(typeof calls[0].options.timeout, "number");
  assert.ok(calls[0].options.timeout > 0);
});

test("applyOwnerOnlyAcl reports failed on icacls failure without throwing", () => {
  const { run } = recorder({ status: 1, stdout: "", stderr: "Access is denied." });
  let state;
  assert.doesNotThrow(() => {
    state = applyOwnerOnlyAcl("C:\\temp\\f.txt", { platform: "win32", env: STUB_ENV, run, system32: SYSTEM32 });
  });
  assert.equal(state, "failed");
});

test("applyOwnerOnlyAcl reports failed when the spawn call throws", () => {
  const run = () => { throw new Error("spawn boom"); };
  let state;
  assert.doesNotThrow(() => {
    state = applyOwnerOnlyAcl("C:\\temp\\f.txt", { platform: "win32", env: STUB_ENV, run, system32: SYSTEM32 });
  });
  assert.equal(state, "failed");
});

test("applyOwnerOnlyAcl reports failed when spawn returns an error result", () => {
  const { run } = recorder({ error: new Error("ENOENT"), status: null, stdout: "", stderr: "" });
  assert.equal(applyOwnerOnlyAcl("C:\\temp\\f.txt", { platform: "win32", env: STUB_ENV, run, system32: SYSTEM32 }), "failed");
});

test("applyOwnerOnlyAcl falls back to System32 whoami and uses its account", () => {
  const { calls, run } = recorder((exe) => {
    if (exe.endsWith("whoami.exe")) return { status: 0, stdout: "ACME\\bob\r\n", stderr: "" };
    return { status: 0, stdout: "Successfully processed 1 files; Failed processing 0 files", stderr: "" };
  });
  const env = { SystemRoot: "C:\\Windows" };
  const state = applyOwnerOnlyAcl("C:\\temp\\f.txt", { platform: "win32", env, run, system32: SYSTEM32 });
  assert.equal(state, "owner-only");
  assert.equal(calls[0].exe, "C:\\Windows\\System32\\whoami.exe");
  const grant = calls.at(-1);
  assert.equal(grant.exe, "C:\\Windows\\System32\\icacls.exe");
  assert.deepEqual(grant.args, ["C:\\temp\\f.txt", "/inheritance:r", "/grant:r", "ACME\\bob:F"]);
});

test("applyOwnerOnlyAcl reports failed when whoami fails", () => {
  const { calls, run } = recorder((exe) => {
    if (exe.endsWith("whoami.exe")) return { status: 1, stdout: "", stderr: "denied" };
    return { status: 0, stdout: "ok", stderr: "" };
  });
  const state = applyOwnerOnlyAcl("C:\\temp\\f.txt", { platform: "win32", env: { SystemRoot: "C:\\Windows" }, run, system32: SYSTEM32 });
  assert.equal(state, "failed");
  // icacls must not run without a resolved account.
  assert.equal(calls.filter((call) => call.exe.endsWith("icacls.exe")).length, 0);
});

test("readEffectiveAcl returns owner-only only with a proven single grant", () => {
  const stdout = "C:\\temp\\f.txt\r\n    ACME\\alice:(F)\r\n\r\nSuccessfully processed 1 files; Failed processing 0 files";
  const { calls, run } = recorder({ status: 0, stdout, stderr: "" });
  assert.equal(readEffectiveAcl("C:\\temp\\f.txt", { platform: "win32", env: STUB_ENV, run, system32: SYSTEM32 }), "owner-only");
  assert.equal(calls[0].exe, "C:\\Windows\\System32\\icacls.exe");
  assert.deepEqual(calls[0].args, ["C:\\temp\\f.txt"]);
});

test("readEffectiveAcl never returns owner-only without proof", () => {
  const probe = (stdout) => readEffectiveAcl("C:\\temp\\f.txt", {
    platform: "win32", env: STUB_ENV,
    run: () => ({ status: 0, stdout, stderr: "" }),
    system32: SYSTEM32,
  });
  // Inherited flags mean the list is not owner-only.
  assert.equal(probe("NT AUTHORITY\\SYSTEM:(I)(F)\r\nACME\\alice:(F)"), "inherited");
  // Several explicit grants are not a single-user protected list.
  assert.notEqual(probe("ACME\\alice:(F)\r\nBUILTIN\\Users:(M)"), "owner-only");
  // Unparseable output is unknown, never owner-only.
  assert.equal(probe("total garbage"), "unknown");
});

test("readEffectiveAcl reports failed when the probe command fails", () => {
  // A successful-looking stdout must not flip a failed probe.
  const { run } = recorder({ status: 1, stdout: "ACME\\alice:(F)", stderr: "not found" });
  assert.equal(readEffectiveAcl("C:\\temp\\f.txt", { platform: "win32", env: STUB_ENV, run, system32: SYSTEM32 }), "failed");
  const throwing = () => { throw new Error("spawn boom"); };
  let state;
  assert.doesNotThrow(() => {
    state = readEffectiveAcl("C:\\temp\\f.txt", { platform: "win32", env: STUB_ENV, run: throwing, system32: SYSTEM32 });
  });
  assert.equal(state, "failed");
});

test("non-win32 platforms fail without spawning anything", () => {
  const { calls, run } = recorder({ status: 0, stdout: "", stderr: "" });
  assert.equal(applyOwnerOnlyAcl("C:\\temp\\f.txt", { platform: "linux", env: STUB_ENV, run, system32: SYSTEM32 }), "failed");
  assert.equal(readEffectiveAcl("C:\\temp\\f.txt", { platform: "linux", env: STUB_ENV, run, system32: SYSTEM32 }), "failed");
  assert.equal(calls.length, 0);
});

test("real icacls protects a temp file end to end", { skip: process.platform !== "win32" }, async () => {
  // Only a temp file is touched; the real profile's ACLs stay untouched.
  const dir = await mkdtemp(path.join(os.tmpdir(), "win-acl-"));
  try {
    const file = path.join(dir, "secret.txt");
    await writeFile(file, "value");
    assert.equal(applyOwnerOnlyAcl(file), "owner-only");
    assert.equal(readEffectiveAcl(file), "owner-only");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});