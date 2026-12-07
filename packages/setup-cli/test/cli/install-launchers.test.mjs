import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { printHelp } from "../../lib/cli/commands/global.mjs";
import { runInternalCommand } from "../../lib/cli/commands/launcher.mjs";
import { HARNESSES } from "../../lib/harness/id.mjs";
import { readTestUserPath, readWindowsInstallRecord, removeUserPathEntry } from "../../lib/system/windows-path-env.mjs";

const IS_WINDOWS = process.platform === "win32";

// The install writes the user Path. NEXUS_TEST=1 makes windows-path-env.mjs use
// its in-memory store on every platform, so this file can never touch the real
// registry. Restored after the file finishes.
const SAVED_ENV = {
  NEXUS_TEST: process.env.NEXUS_TEST,
};
process.env.NEXUS_TEST = "1";
after(() => {
  for (const [name, value] of Object.entries(SAVED_ENV)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
});

/** Collects everything the internal command writes. */
class Sink {
  chunks = [];
  write(chunk) {
    this.chunks.push(String(chunk));
    return true;
  }
  text() {
    return this.chunks.join("");
  }
}

/**
 * Run `nexus internal install-launchers` through the same entry the CLI uses.
 * @param {string} home
 * @param {string} launcherDir
 * @param {object} [extraCtx] extra context keys (noPath, withProfile)
 * @param {object} [overrides] test seams (installPowerShellHook)
 * @returns {Promise<{code: number, text: string}>}
 */
async function runInternal(home, launcherDir, extraCtx = {}, overrides = {}) {
  const output = new Sink();
  const saved = process.exitCode;
  let code = 0;
  process.exitCode = 0;
  try {
    await runInternalCommand("install-launchers", { home, launcherDir, ...extraCtx }, output, overrides);
    code = process.exitCode ?? 0;
  } finally {
    process.exitCode = saved;
  }
  return { code, text: output.text() };
}

/**
 * @param {string} topic
 * @returns {string}
 */
function helpTextFor(topic) {
  const original = console.log;
  let text = "";
  console.log = (line = "") => { text += `${line}\n`; };
  try {
    printHelp(topic);
  } finally {
    console.log = original;
  }
  return text;
}

/**
 * The Path entries a run recorded, blank ones dropped.
 * @returns {string[]}
 */
function pathEntries() {
  return readTestUserPath()
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

/**
 * Empty the in-memory Path store. The store outlives one test, so each test
 * clears it and starts from a known state.
 * @returns {Promise<void>}
 */
async function clearTestPath() {
  for (const entry of pathEntries()) {
    await removeUserPathEntry(entry);
  }
  assert.deepEqual(pathEntries(), []);
}

/** The record fields the Windows install writes, in file order. */
const RECORD_FIELDS = [
  "schemaVersion",
  "version",
  "platform",
  "installRoot",
  "launcherDir",
  "launchers",
  "pathEntry",
  "pathEntryScope",
  "pathEntryAdded",
];

/**
 * @param {string} record
 * @param {string} launcherDir
 */
function assertRecordShape(record, launcherDir) {
  assert.deepEqual(Object.keys(record), RECORD_FIELDS);
  assert.equal(record.schemaVersion, 1);
  assert.match(record.version, /^\d+\.\d+\.\d+/);
  assert.equal(record.platform, "win32");
  assert.ok(path.isAbsolute(record.installRoot), "installRoot must be absolute");
  assert.equal(record.launcherDir, launcherDir);
  assert.deepEqual(record.launchers, ["nexus.cmd", "nexus.ps1"]);
  assert.equal(record.pathEntry, launcherDir);
  assert.equal(record.pathEntryScope, "user");
}

describe("nexus internal install-launchers", () => {
  it("writes both launchers, the install record, and exactly one Path entry", async (t) => {
    if (!IS_WINDOWS) {
      t.skip("the Windows launchers are written on win32 only");
      return;
    }
    await clearTestPath();
    const root = await mkdtemp(path.join(os.tmpdir(), "nexus-install-launchers-"));
    const home = path.join(root, "home");
    const launcherDir = path.join(root, "bin");
    try {
      const result = await runInternal(home, launcherDir);
      assert.equal(result.code, 0, result.text);
      assert.match(result.text, /^Launcher installed: /);

      const cmd = await readFile(path.join(launcherDir, "nexus.cmd"));
      const ps1 = await readFile(path.join(launcherDir, "nexus.ps1"));
      assert.ok(cmd.length > 0, "nexus.cmd is empty");
      assert.ok(ps1.length > 0, "nexus.ps1 is empty");

      // nexus.cmd is CRLF-only: every line break is \r\n, never a lone \n or \r.
      const cmdText = cmd.toString("utf8");
      assert.match(cmdText, /\r\n/);
      assert.equal(cmdText.replaceAll("\r\n", "").includes("\n"), false, "nexus.cmd has a lone LF");
      assert.equal(cmdText.replaceAll("\r\n", "").includes("\r"), false, "nexus.cmd has a lone CR");
      assert.match(ps1.toString("utf8"), /\n/);

      const record = await readWindowsInstallRecord(home);
      assert.ok(record, "windows-install.json is missing");
      assertRecordShape(record, launcherDir);
      assert.equal(record.pathEntryAdded, true);

      const entries = pathEntries();
      assert.deepEqual(entries, [launcherDir], "exactly one Path entry must be recorded");
      assert.equal(entries[0].toLowerCase(), launcherDir.toLowerCase());
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("is idempotent: a second run leaves the launchers byte-identical", async (t) => {
    if (!IS_WINDOWS) {
      t.skip("the Windows launchers are written on win32 only");
      return;
    }
    await clearTestPath();
    const root = await mkdtemp(path.join(os.tmpdir(), "nexus-install-launchers-"));
    const home = path.join(root, "home");
    const launcherDir = path.join(root, "bin");
    try {
      const first = await runInternal(home, launcherDir);
      assert.equal(first.code, 0, first.text);
      const cmdBefore = await readFile(path.join(launcherDir, "nexus.cmd"));
      const ps1Before = await readFile(path.join(launcherDir, "nexus.ps1"));

      const second = await runInternal(home, launcherDir);
      assert.equal(second.code, 0, second.text);
      const cmdAfter = await readFile(path.join(launcherDir, "nexus.cmd"));
      const ps1After = await readFile(path.join(launcherDir, "nexus.ps1"));

      assert.ok(cmdBefore.equals(cmdAfter), "nexus.cmd changed on the second run");
      assert.ok(ps1Before.equals(ps1After), "nexus.ps1 changed on the second run");

      const record = await readWindowsInstallRecord(home);
      assertRecordShape(record, launcherDir);
      assert.equal(record.pathEntryAdded, false, "the Path entry was already present");
      assert.deepEqual(pathEntries(), [launcherDir], "the second run must not add a Path entry");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses a foreign nexus.cmd and exits 1", async (t) => {
    if (!IS_WINDOWS) {
      t.skip("the Windows launchers are written on win32 only");
      return;
    }
    await clearTestPath();
    const root = await mkdtemp(path.join(os.tmpdir(), "nexus-install-launchers-"));
    const home = path.join(root, "home");
    const launcherDir = path.join(root, "bin");
    try {
      const foreign = "@echo off\r\necho this nexus.cmd belongs to another program\r\n";
      await mkdir(launcherDir, { recursive: true });
      const foreignFile = path.join(launcherDir, "nexus.cmd");
      await writeFile(foreignFile, foreign, "utf8");

      const result = await runInternal(home, launcherDir);
      assert.equal(result.code, 1, result.text);
      assert.match(result.text, /not a Nexus launcher/);
      assert.equal(await readFile(foreignFile, "utf8"), foreign, "the foreign file was overwritten");
      assert.equal(await readFile(path.join(launcherDir, "nexus.ps1"), "utf8").catch(() => null), null,
        "nexus.ps1 must not be written after the refusal");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("stays out of the root help and every harness help", () => {
    const rootHelp = helpTextFor("");
    assert.doesNotMatch(rootHelp, /install-launchers/);
    assert.doesNotMatch(rootHelp, /\binternal\b/);
    for (const harnessId of HARNESSES) {
      const help = helpTextFor(harnessId);
      assert.doesNotMatch(help, /install-launchers/, `${harnessId}: help advertises the internal command`);
    }
  });

  it("exits 1 with the Windows-only message off win32", async (t) => {
    if (IS_WINDOWS) {
      t.skip("win32 writes the launchers instead of refusing");
      return;
    }
    await clearTestPath();
    const root = await mkdtemp(path.join(os.tmpdir(), "nexus-install-launchers-"));
    try {
      const result = await runInternal(path.join(root, "home"), path.join(root, "bin"));
      assert.equal(result.code, 1);
      assert.equal(result.text, "nexus launchers are Windows-only.\n");
      assert.deepEqual(pathEntries(), [], "a refused run must not record a Path entry");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("--no-path writes the launchers and record without a Path entry", async (t) => {
    if (!IS_WINDOWS) {
      t.skip("the Windows launchers are written on win32 only");
      return;
    }
    await clearTestPath();
    const root = await mkdtemp(path.join(os.tmpdir(), "nexus-install-launchers-"));
    const home = path.join(root, "home");
    const launcherDir = path.join(root, "bin");
    try {
      const result = await runInternal(home, launcherDir, { noPath: true });
      assert.equal(result.code, 0, result.text);
      assert.match(result.text, /^Launcher installed: /);
      assert.ok(existsSync(path.join(launcherDir, "nexus.cmd")), "nexus.cmd is missing");
      assert.ok(existsSync(path.join(launcherDir, "nexus.ps1")), "nexus.ps1 is missing");
      assert.deepEqual(pathEntries(), [], "--no-path must not add a Path entry");

      const record = await readWindowsInstallRecord(home);
      assert.ok(record, "windows-install.json is missing");
      assertRecordShape(record, launcherDir);
      assert.equal(record.pathEntryAdded, false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("--with-profile installs the PowerShell hook once, and only with the flag", async (t) => {
    if (!IS_WINDOWS) {
      t.skip("the Windows launchers are written on win32 only");
      return;
    }
    await clearTestPath();
    const root = await mkdtemp(path.join(os.tmpdir(), "nexus-install-launchers-"));
    const home = path.join(root, "home");
    const launcherDir = path.join(root, "bin");
    try {
      const calls = [];
      const installPowerShellHook = async (hookHome) => {
        calls.push(hookHome);
        return { profilePath: path.join(root, "profile.ps1") };
      };

      const withoutFlag = await runInternal(home, launcherDir, {}, { installPowerShellHook });
      assert.equal(withoutFlag.code, 0, withoutFlag.text);
      assert.deepEqual(calls, [], "the hook ran without --with-profile");
      assert.doesNotMatch(withoutFlag.text, /PowerShell profile/);

      const withFlag = await runInternal(home, launcherDir, { withProfile: true }, { installPowerShellHook });
      assert.equal(withFlag.code, 0, withFlag.text);
      assert.deepEqual(calls, [home], "--with-profile must call the hook with home exactly once");
      assert.match(withFlag.text, /PowerShell profile updated: /);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("is idempotent with --no-path: a second run adds no Path entry", async (t) => {
    if (!IS_WINDOWS) {
      t.skip("the Windows launchers are written on win32 only");
      return;
    }
    await clearTestPath();
    const root = await mkdtemp(path.join(os.tmpdir(), "nexus-install-launchers-"));
    const home = path.join(root, "home");
    const launcherDir = path.join(root, "bin");
    try {
      const first = await runInternal(home, launcherDir, { noPath: true });
      assert.equal(first.code, 0, first.text);
      const second = await runInternal(home, launcherDir, { noPath: true });
      assert.equal(second.code, 0, second.text);
      assert.deepEqual(pathEntries(), [], "a --no-path run must never add a Path entry");
      const record = await readWindowsInstallRecord(home);
      assertRecordShape(record, launcherDir);
      assert.equal(record.pathEntryAdded, false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});