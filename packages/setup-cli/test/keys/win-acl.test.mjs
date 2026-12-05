import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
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

const SID = "S-1-5-21-1234-5678-9012-1001";
const WHOAMI_ARGS = ["/user", "/fo", "csv", "/nh"];
const OK_GRANT = { status: 0, stdout: "Successfully processed 1 files; Failed processing 0 files", stderr: "" };

/** whoami stdout carrying a SID in the documented CSV shape. */
const WHOAMI_SID = { status: 0, stdout: `"ACME\\alice","${SID}"\r\n`, stderr: "" };

function isWhoami(exe) {
  return exe.endsWith("whoami.exe");
}

function hasInheritanceRemoval(calls) {
  return calls.some((call) => call.args.includes("/inheritance:r"));
}

test("applyOwnerOnlyAcl grants first, then strips inheritance", () => {
  const { calls, run } = recorder(OK_GRANT);
  const state = applyOwnerOnlyAcl("C:\\temp\\f.txt", { platform: "win32", env: STUB_ENV, run, system32: SYSTEM32 });
  assert.equal(state, "owner-only");
  // Phase 0: the SID probe. No SID in this stub output, so DOMAIN\USERNAME wins.
  assert.deepEqual(calls[0].args, WHOAMI_ARGS);
  // Phase 1: the grant, with no inheritance flag anywhere near it.
  assert.deepEqual(calls[1].args, ["C:\\temp\\f.txt", "/grant:r", "ACME\\alice:F"]);
  // Phase 2: inheritance removal only as its own, later call.
  assert.deepEqual(calls[2].args, ["C:\\temp\\f.txt", "/inheritance:r"]);
  assert.equal(calls.length, 3);
  // Every tool must be an absolute System32 path, never a bare name.
  for (const call of calls) {
    assert.ok(path.win32.isAbsolute(call.exe));
    assert.equal(call.options.windowsHide, true);
    assert.ok(call.options.timeout > 0);
  }
  assert.equal(calls[1].exe, "C:\\Windows\\System32\\icacls.exe");
  assert.equal(calls[2].exe, "C:\\Windows\\System32\\icacls.exe");
});

test("applyOwnerOnlyAcl prefers the resolved SID over DOMAIN\\USERNAME", () => {
  const { calls, run } = recorder((exe) => (isWhoami(exe) ? WHOAMI_SID : OK_GRANT));
  const state = applyOwnerOnlyAcl("C:\\temp\\f.txt", { platform: "win32", env: STUB_ENV, run, system32: SYSTEM32 });
  assert.equal(state, "owner-only");
  const grant = calls.find((call) => call.args.includes("/grant:r"));
  // The "*" prefix makes icacls read the account as a SID, so an unresolvable
  // name can never silently produce an empty ACL.
  assert.deepEqual(grant.args, ["C:\\temp\\f.txt", "/grant:r", `*${SID}:F`]);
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

test("applyOwnerOnlyAcl falls back to DOMAIN\\USERNAME when whoami reports no SID", () => {
  const { calls, run } = recorder((exe) => {
    if (isWhoami(exe)) return { status: 0, stdout: "ACME\\bob\r\n", stderr: "" };
    return OK_GRANT;
  });
  const env = { SystemRoot: "C:\\Windows", USERNAME: "bob", DOMAIN: "ACME" };
  const state = applyOwnerOnlyAcl("C:\\temp\\f.txt", { platform: "win32", env, run, system32: SYSTEM32 });
  assert.equal(state, "owner-only");
  assert.equal(calls[0].exe, "C:\\Windows\\System32\\whoami.exe");
  assert.deepEqual(calls[0].args, WHOAMI_ARGS);
  const grant = calls.find((call) => call.args.includes("/grant:r"));
  assert.equal(grant.exe, "C:\\Windows\\System32\\icacls.exe");
  assert.deepEqual(grant.args, ["C:\\temp\\f.txt", "/grant:r", "ACME\\bob:F"]);
});

test("applyOwnerOnlyAcl reports failed when no account can be resolved", () => {
  const { calls, run } = recorder((exe) => {
    if (isWhoami(exe)) return { status: 1, stdout: "", stderr: "denied" };
    return { status: 0, stdout: "ok", stderr: "" };
  });
  const state = applyOwnerOnlyAcl("C:\\temp\\f.txt", { platform: "win32", env: { SystemRoot: "C:\\Windows" }, run, system32: SYSTEM32 });
  assert.equal(state, "failed");
  // icacls must not run without a resolved account.
  assert.equal(calls.filter((call) => isWhoami(call.exe) === false).length, 0);
  assert.equal(hasInheritanceRemoval(calls), false);
});

test("regression: a failing grant never removes inheritance", () => {
  // whoami resolves a SID, but the grant is refused. The old combined call
  // stripped inheritance anyway and left the directory with zero ACEs.
  const refused = { status: 1, stdout: "", stderr: "Access is denied." };
  const { calls, run } = recorder((exe) => (isWhoami(exe) ? WHOAMI_SID : refused));
  const state = applyOwnerOnlyAcl("C:\\temp\\dir", { platform: "win32", env: STUB_ENV, run, system32: SYSTEM32 });
  assert.equal(state, "failed");
  assert.equal(hasInheritanceRemoval(calls), false);
  // The ACL stays untouched, so the directory is still readable.
  assert.deepEqual(calls.filter((call) => !isWhoami(call.exe)).map((call) => call.args),
    [["C:\\temp\\dir", "/grant:r", `*${SID}:F`]]);
});

test("regression: icacls refusing the file counts as a failed grant", () => {
  // icacls can exit 0 while reporting a refused file; that is not a grant.
  const partial = { status: 0, stdout: "C:\\temp\\dir: Failed processing 1 files.", stderr: "" };
  const { calls, run } = recorder((exe) => (isWhoami(exe) ? WHOAMI_SID : partial));
  const state = applyOwnerOnlyAcl("C:\\temp\\dir", { platform: "win32", env: STUB_ENV, run, system32: SYSTEM32 });
  assert.equal(state, "failed");
  assert.equal(hasInheritanceRemoval(calls), false);
});

test("regression: a failed inheritance strip keeps the proven grant", () => {
  const { calls, run } = recorder((exe, args) => {
    if (isWhoami(exe)) return WHOAMI_SID;
    if (args.includes("/grant:r")) return OK_GRANT;
    return { status: 1, stdout: "", stderr: "The parameter is incorrect." };
  });
  const state = applyOwnerOnlyAcl("C:\\temp\\dir", { platform: "win32", env: STUB_ENV, run, system32: SYSTEM32 });
  // An inherited list with an explicit grant is still readable, so the order
  // grant-then-strip is what protects the directory.
  assert.equal(state, "failed");
  assert.equal(calls.filter((call) => call.args.includes("/grant:r")).length, 1);
  assert.equal(hasInheritanceRemoval(calls), true);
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

/**
 * Best-effort ACL restore so a hardened temp directory can be deleted:
 * /reset /t re-inherits the parent's ACEs. Never throws.
 */
function restoreAclForCleanup(dir) {
  if (process.platform !== "win32") return;
  try {
    spawnSync(path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe"),
      [dir, "/reset", "/t", "/c"], { windowsHide: true, timeout: 10_000, encoding: "utf8" });
  } catch {
    // Cleanup is best effort; a leftover temp directory is harmless.
  }
}

test("real icacls protects a temp directory and leaves it readable", { skip: process.platform !== "win32" }, async () => {
  // Only a temp directory is touched; the real profile's ACLs stay untouched.
  const dir = await mkdtemp(path.join(os.tmpdir(), "win-acl-"));
  try {
    assert.equal(applyOwnerOnlyAcl(dir), "owner-only");
    assert.equal(readEffectiveAcl(dir), "owner-only");
    // The owner is not locked out: the directory can still be listed, and a
    // file created afterwards inherits the owner-only grant and reads back.
    assert.deepEqual(await readdir(dir), []);
    const file = path.join(dir, "secret.txt");
    await writeFile(file, "value");
    assert.equal(await readFile(file, "utf8"), "value");
    assert.deepEqual(await readdir(dir), ["secret.txt"]);
  } finally {
    restoreAclForCleanup(dir);
    await rm(dir, { recursive: true, force: true });
  }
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