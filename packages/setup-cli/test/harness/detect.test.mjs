/**
 * detect.test.mjs
 *
 * M10 detection tests for lib/harness/detect.mjs on Windows:
 * - the win32 fallback directories (npm global bin, %ProgramFiles%\nodejs,
 *   one level of %LOCALAPPDATA%\Programs, %USERPROFILE%\.local\bin),
 * - detection when %ProgramFiles%\nodejs is absent from PATH,
 * - the user+machine registry `Path` read: merged without duplicates, and
 *   missing values, denied reads, and timeouts resolve to "" so detection
 *   keeps its fallback directories, with no error escaping.
 *
 * The registry read is faked through test/fixtures/stub-child-process-async.mjs
 * (a resolve hook maps "node:child_process" to the stub), so no real process
 * and never the real registry is touched. Windows cases skip on non-win32;
 * the registry parse tests run everywhere because the spawn is stubbed.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { HARNESS } from "../../lib/harness/id.mjs";

const IS_WIN = process.platform === "win32";
const winOnly = IS_WIN ? false : "win32 only";

// --- spawn stub ---------------------------------------------------------------

const state = { calls: [], impl: () => { throw new Error("unexpected spawn call"); } };

globalThis.__stubSpawnAsyncImpl = (...args) => {
  state.calls.push({ exe: String(args[0]), args: args[1] });
  return state.impl(...args);
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "node:child_process") {
      return {
        url: new URL("../fixtures/stub-child-process-async.mjs", import.meta.url).href,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const detect = await import("../../lib/harness/detect.mjs");
const { readRegistryPathAsync } = await import("../../lib/system/windows-path-env.mjs");

// --- helpers -------------------------------------------------------------------

beforeEach(() => {
  state.calls.length = 0;
  state.impl = () => { throw new Error("unexpected spawn call"); };
});

afterEach(() => {
  // The registry and login-shell PATH reads cache one promise per process.
  detect.resetHarnessCommandPathForTests();
});

/** A fresh temp home, removed after the test. */
async function mkHome(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "detect-m10-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

/** A fake child for runPowerShellAsync: streams, error/close events, kill. */
function fakeChild({ stdout = "", stderr = "", code = 0, error = null, hang = false } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => { /* the fake never runs; nothing to kill */ };
  // runPowerShellAsync attaches its handlers synchronously after spawn()
  // returns, so emit on the next tick.
  setImmediate(() => {
    if (error) {
      child.emit("error", error);
      return;
    }
    if (stdout) child.stdout.emit("data", Buffer.from(stdout));
    if (stderr) child.stderr.emit("data", Buffer.from(stderr));
    if (!hang) child.emit("close", code);
  });
  return child;
}

/** A Windows process environment pointed entirely under a temp home. */
function winEnv(home, root) {
  return {
    PATH: path.join(home, "bin"),
    PATHEXT: ".EXE;.CMD",
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    APPDATA: path.join(home, "AppData", "Roaming"),
    USERPROFILE: home,
    ProgramFiles: path.join(root, "Program Files"),
  };
}

// --- win32 fallback directories --------------------------------------------------

describe("commandFallbackDirs (win32)", () => {
  it("includes npm, nodejs, one level of Programs, and .local\\bin", { skip: winOnly }, async (t) => {
    const home = await mkHome(t);
    const root = path.join(home, "root");
    const localAppData = path.join(home, "AppData", "Local");
    await mkdir(path.join(root, "Program Files", "nodejs"), { recursive: true });
    await mkdir(path.join(localAppData, "Programs", "Claude"), { recursive: true });
    // A second level must never be scanned: every per-user installer picks its
    // own name directly under Programs.
    await mkdir(path.join(localAppData, "Programs", "OpenCode", "deep"), { recursive: true });

    const dirs = detect.commandFallbackDirs(home, {
      env: winEnv(home, root), platform: "win32", root,
    });

    assert.ok(dirs.includes(path.join(home, "AppData", "Roaming", "npm")), "npm global bin");
    assert.ok(dirs.includes(path.join(root, "Program Files", "nodejs")), "nodejs install dir");
    assert.ok(dirs.includes(path.join(localAppData, "Programs", "Claude")), "Programs subfolder");
    assert.ok(dirs.includes(path.join(localAppData, "Programs", "OpenCode")), "Programs subfolder");
    assert.ok(!dirs.includes(path.join(localAppData, "Programs", "OpenCode", "deep")), "never deeper than one level");
    assert.ok(dirs.includes(path.join(home, ".local", "bin")), "user local bin");
  });

  it("falls back to home-relative dirs when env vars are missing or relative", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "detect-m10-env-"));
    try {
      const dirs = detect.commandFallbackDirs(home, { env: { PATH: "", PATHEXT: ".EXE" }, platform: "win32" });
      assert.ok(dirs.includes(path.join(home, "AppData", "Roaming", "npm")), "APPDATA default");
      assert.ok(dirs.includes(path.join(home, ".local", "bin")), "USERPROFILE default");

      // A relative APPDATA would resolve against the current directory, so it
      // is ignored in favor of the home-derived location.
      const dirs2 = detect.commandFallbackDirs(home, {
        env: { PATH: "", PATHEXT: ".EXE", APPDATA: "rel-appdata", USERPROFILE: "rel-profile" },
        platform: "win32",
      });
      assert.ok(dirs2.includes(path.join(home, "AppData", "Roaming", "npm")), "relative APPDATA ignored");
      assert.ok(dirs2.includes(path.join(home, ".local", "bin")), "relative USERPROFILE ignored");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("dedupes case-insensitively, keeping the first spelling", async (t) => {
    const home = await mkHome(t);
    const root = path.join(home, "root");
    const programFiles = path.join(root, "Program Files");
    const env = { ...winEnv(home, root), ProgramW6432: programFiles.toUpperCase() };
    const dirs = detect.commandFallbackDirs(home, { env, platform: "win32", root });

    const nodejsKey = path.join(programFiles, "nodejs").toLowerCase();
    assert.equal(dirs.filter((dir) => dir.toLowerCase() === nodejsKey).length, 1, "nodejs listed once");
    assert.equal(new Set(dirs.map((dir) => dir.toLowerCase())).size, dirs.length, "no other repeats");
  });
});

// --- detection without nodejs on PATH ---------------------------------------------

describe("detection without nodejs on PATH", () => {
  it("detects the claude command under %ProgramFiles%\\nodejs missing from PATH", { skip: winOnly }, async (t) => {
    const home = await mkHome(t);
    const root = path.join(home, "root");
    const env = winEnv(home, root);
    const options = { env, platform: "win32", root };
    const nodejs = path.join(root, "Program Files", "nodejs");
    await mkdir(nodejs, { recursive: true });
    await writeFile(path.join(nodejs, "claude.exe"), "fake");

    const found = detect.detectInstalledHarnesses(home, options);
    assert.ok(found.includes(HARNESS.CLAUDE), "found through the fallback dirs");

    // resolveHarnessCommand resolves the same fallback dir directly. The
    // extension carries the PATHEXT spelling, so compare case-insensitively.
    const bin = detect.resolveHarnessCommand("claude", home, options);
    assert.equal(bin.toLowerCase(), path.join(nodejs, "claude.exe").toLowerCase());

    await unlink(path.join(nodejs, "claude.exe"));
    assert.ok(!detect.detectInstalledHarnesses(home, options).includes(HARNESS.CLAUDE),
      "not detected when the file is gone");
  });
});

// --- registry Path read (fake registry; runs on every platform) -------------------

describe("readRegistryPathAsync (fake registry)", () => {
  // The product skips the read when NEXUS_TEST=1 (the suite sets it so a
  // normal run never touches the user registry), so the injected spawn stub
  // would be ignored. The stub makes a real read impossible, and the product
  // evaluates the flag on every call, so these tests flip it off and restore
  // it afterwards.
  let savedTestFlag;
  beforeEach(() => {
    savedTestFlag = process.env.NEXUS_TEST;
    process.env.NEXUS_TEST = "0";
  });
  afterEach(() => {
    if (savedTestFlag === undefined) delete process.env.NEXUS_TEST;
    else process.env.NEXUS_TEST = savedTestFlag;
  });

  it("merges user and machine entries without duplicates, keeping the first spelling", async () => {
    state.impl = () => fakeChild({ stdout: "C:\\Users\\me\\bin;C:\\Shared\r\nC:\\Tools\r\nC:\\users\\ME\\BIN\r\n" });
    const value = await readRegistryPathAsync();
    assert.equal(value, "C:\\Users\\me\\bin;C:\\Shared;C:\\Tools");
    assert.equal(state.calls.length, 1);
    assert.equal(state.calls[0].exe, "powershell.exe");
  });

  it("resolves to an empty string when the registry values are missing", async () => {
    state.impl = () => fakeChild({ stdout: "" });
    assert.equal(await readRegistryPathAsync(), "");
    state.impl = () => fakeChild({ stdout: "\r\n" });
    assert.equal(await readRegistryPathAsync(), "");
  });

  it("resolves to an empty string when access is denied", async () => {
    state.impl = () => fakeChild({ error: Object.assign(new Error("denied"), { code: "EPERM" }) });
    assert.equal(await readRegistryPathAsync(), "");
  });

  it("resolves to an empty string when the read exits non-zero", async () => {
    state.impl = () => fakeChild({ code: 1, stderr: "Access is denied." });
    assert.equal(await readRegistryPathAsync(), "");
  });

  it("resolves to an empty string on timeout without hanging", async () => {
    state.impl = () => fakeChild({ hang: true });
    const started = Date.now();
    const value = await readRegistryPathAsync({ timeoutMs: 30 });
    assert.equal(value, "");
    assert.ok(Date.now() - started < 5000, "the timeout settles the read");
  });
});

// --- async detection through the registry (win32 only) ------------------------------

describe("detectInstalledHarnessesAsync registry (win32)", () => {
  // Same seam fix as above: flip NEXUS_TEST off so the product reaches the
  // stubbed spawn instead of its in-memory guard.
  let savedTestFlag;
  beforeEach(() => {
    savedTestFlag = process.env.NEXUS_TEST;
    process.env.NEXUS_TEST = "0";
  });
  afterEach(() => {
    if (savedTestFlag === undefined) delete process.env.NEXUS_TEST;
    else process.env.NEXUS_TEST = savedTestFlag;
  });

  it("finds a harness whose command dir is only in the fake registry Path", { skip: winOnly }, async (t) => {
    detect.resetHarnessCommandPathForTests();
    const home = await mkHome(t);
    const root = path.join(home, "root");
    const regDir = path.join(home, "reg-bin");
    await mkdir(regDir, { recursive: true });
    await writeFile(path.join(regDir, "claude.exe"), "fake");

    const env = winEnv(home, root);
    state.impl = () => fakeChild({ stdout: `C:\\Users\\dup\r\n${regDir}` });

    const found = await detect.detectInstalledHarnessesAsync(home, { env, platform: "win32", root });
    assert.ok(found.includes(HARNESS.CLAUDE), "the registry dir was searched");
  });

  it("keeps the fallback result without error when the registry read fails", { skip: winOnly }, async (t) => {
    detect.resetHarnessCommandPathForTests();
    const home = await mkHome(t);
    const root = path.join(home, "root");
    const localAppData = path.join(home, "AppData", "Local");
    await mkdir(path.join(localAppData, "Programs", "Claude"), { recursive: true });
    await writeFile(path.join(localAppData, "Programs", "Claude", "claude.exe"), "fake");

    const env = winEnv(home, root);
    state.impl = () => fakeChild({ error: new Error("registry read failed") });

    // Nothing may escape: the fallback dirs still answer the question.
    const found = await detect.detectInstalledHarnessesAsync(home, { env, platform: "win32", root });
    assert.ok(found.includes(HARNESS.CLAUDE), "found through the fallback dirs");
  });

  it("returns the sync result without error when nothing is detected and the registry read fails", { skip: winOnly }, async (t) => {
    detect.resetHarnessCommandPathForTests();
    const home = await mkHome(t);
    const root = path.join(home, "root");
    const env = winEnv(home, root);
    state.impl = () => fakeChild({ error: new Error("registry read failed") });

    const found = await detect.detectInstalledHarnessesAsync(home, { env, platform: "win32", root });
    assert.deepEqual(found, []);
  });
});