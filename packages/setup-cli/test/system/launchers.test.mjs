import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { ensureLauncher, migrateLegacyLaunchers, ownedLaunchers, writeWindowsLaunchers } from "../../lib/system/launchers.mjs";
import { readTestUserPath, readWindowsInstallRecord, removeUserPathEntry } from "../../lib/system/windows-path-env.mjs";
import { IS_WINDOWS, itIfSymlinks, withTempHome } from "../helpers.mjs";

// ensureLauncher records a user Path entry on win32. Pin NEXUS_TEST=1 so
// windows-path-env.mjs uses its in-memory store there; restored in after().
const SAVED_NEXUS_TEST = process.env.NEXUS_TEST;
process.env.NEXUS_TEST = "1";
after(() => {
  if (SAVED_NEXUS_TEST === undefined) {
    delete process.env.NEXUS_TEST;
  } else {
    process.env.NEXUS_TEST = SAVED_NEXUS_TEST;
  }
});

async function writeBin(home, name, content) {
  const bin = path.join(home, ".local/bin");
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(bin, name), content);
}

async function exists(file) {
  return access(file).then(() => true, () => false);
}

async function installNexus(home) {
  const bin = path.join(home, ".nexus/cli/packages/setup-cli/bin");
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(bin, "nexus.mjs"), "");
}

const legacyLauncher = (home) => `#!/usr/bin/env bash\nexec node "${home}/.fireconnect/cli/packages/setup-cli/bin/fireconnect.mjs" "$@"\n`;

describe("migrateLegacyLaunchers", () => {
  it("replaces fireconnect with a nexus launcher pointing at ~/.nexus", async () => {
    await withTempHome("launchers-replace-", async (home) => {
      await installNexus(home);
      await writeBin(home, "fireconnect", legacyLauncher(home));

      const notes = await migrateLegacyLaunchers(home);
      assert.deepEqual(notes, ["Replaced the `fireconnect` command with `nexus`."]);
      assert.equal(
        await readFile(path.join(home, ".local/bin/nexus"), "utf8"),
        `#!/usr/bin/env bash\nexec node "${home}/.nexus/cli/packages/setup-cli/bin/nexus.mjs" "$@"\n`,
      );
      assert.equal(await exists(path.join(home, ".local/bin/fireconnect")), false);
      assert.deepEqual(await migrateLegacyLaunchers(home), [], "idempotent");
    });
  });

  it("keeps an installer-written nexus launcher and removes the legacy one", async () => {
    await withTempHome("launchers-existing-", async (home) => {
      const fresh = `exec node "${home}/.nexus/cli/packages/setup-cli/bin/nexus.mjs" "$@"\n`;
      await writeBin(home, "nexus", fresh);
      await writeBin(home, "fireconnect", legacyLauncher(home));

      await migrateLegacyLaunchers(home);
      assert.equal(await readFile(path.join(home, ".local/bin/nexus"), "utf8"), fresh);
      assert.equal(await exists(path.join(home, ".local/bin/fireconnect")), false);
    });
  });

  it("leaves another program's nexus alone and keeps the fireconnect command", async () => {
    await withTempHome("launchers-foreign-", async (home) => {
      await installNexus(home);
      const foreign = "#!/bin/sh\nexec other-tool \"$@\"\n";
      await writeBin(home, "nexus", foreign);
      await writeBin(home, "fireconnect", legacyLauncher(home));

      const notes = await migrateLegacyLaunchers(home);

      assert.equal(notes.length, 1);
      assert.match(notes[0], /~\/\.local\/bin\/nexus belongs to another program, so the `fireconnect` command stays/);
      assert.equal(await readFile(path.join(home, ".local/bin/nexus"), "utf8"), foreign);
      assert.equal(await exists(path.join(home, ".local/bin/fireconnect")), true);
      assert.deepEqual((await readdir(path.join(home, ".local/bin"))).sort(), ["fireconnect", "nexus"]);
    });
  });

  // Planting the symlink needs a Windows privilege (Developer Mode/elevation).
  itIfSymlinks("never writes through a symlinked nexus that isn't ours", async () => {
    await withTempHome("launchers-foreign-link-", async (home) => {
      await installNexus(home);
      const other = path.join(home, "other-tool");
      await writeFile(other, "#!/bin/sh\necho other\n");
      await mkdir(path.join(home, ".local/bin"), { recursive: true });
      await symlink(other, path.join(home, ".local/bin/nexus"));
      await writeBin(home, "fireconnect", legacyLauncher(home));

      await migrateLegacyLaunchers(home);
      assert.equal(await readFile(other, "utf8"), "#!/bin/sh\necho other\n");
      assert.equal(await readlink(path.join(home, ".local/bin/nexus")), other);
    });
  });

  it("keeps pointing at ~/.fireconnect until the new install exists there", async () => {
    await withTempHome("launchers-not-yet-", async (home) => {
      await writeBin(home, "fireconnect", legacyLauncher(home));

      await migrateLegacyLaunchers(home);
      assert.equal(
        await readFile(path.join(home, ".local/bin/nexus"), "utf8"),
        `#!/usr/bin/env bash\nexec node "${home}/.fireconnect/cli/packages/setup-cli/bin/nexus.mjs" "$@"\n`,
      );
    });
  });

  it("migrates the Windows cmd shim", async () => {
    await withTempHome("launchers-cmd-", async (home) => {
      await installNexus(home);
      await writeBin(home, "fireconnect.cmd", "@echo off\r\n\"C:\\node.exe\" \"C:\\Users\\dev\\.fireconnect\\cli\\packages\\setup-cli\\bin\\fireconnect.mjs\" %*\r\n");

      await migrateLegacyLaunchers(home);
      assert.equal(
        await readFile(path.join(home, ".local/bin/nexus.cmd"), "utf8"),
        "@echo off\r\n\"C:\\node.exe\" \"C:\\Users\\dev\\.nexus\\cli\\packages\\setup-cli\\bin\\nexus.mjs\" %*\r\n",
      );
      assert.equal(await exists(path.join(home, ".local/bin/fireconnect.cmd")), false);
    });
  });

  it("does nothing without a legacy launcher, and never touches foreign ones", async () => {
    await withTempHome("launchers-none-", async (home) => {
      assert.deepEqual(await migrateLegacyLaunchers(home), []);
      await writeBin(home, "fireconnect", "#!/bin/sh\necho someone else\n");
      assert.deepEqual(await migrateLegacyLaunchers(home), []);
      assert.equal(await exists(path.join(home, ".local/bin/fireconnect")), true);
      assert.deepEqual(await ownedLaunchers(home), []);
    });
  });
});

/**
 * The Path entries the in-memory store holds, blank ones dropped.
 * @returns {string[]}
 */
function storePathEntries() {
  return readTestUserPath()
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

/** Empty the in-memory Path store so a test starts from a known state. */
async function clearStorePath() {
  for (const entry of storePathEntries()) {
    await removeUserPathEntry(entry);
  }
}

/**
 * True when the runtime cmd.exe checks can run: win32, and a temp path that
 * cmd.exe quotes safely (os.tmpdir() has no space).
 * @returns {boolean}
 */
function canRunCmd() {
  return IS_WINDOWS && !os.tmpdir().includes(" ");
}

/**
 * Run the written nexus.cmd under cmd.exe with an env built from scratch:
 * SystemRoot plus System32 on PATH, then the caller's overrides. The parent
 * environment (HOME, USERPROFILE, LOCALAPPDATA, ...) never leaks in.
 * @param {string} cmdFile
 * @param {Record<string, string | undefined>} [overrides]
 * @returns {{status: number | null, stdout: string, stderr: string}}
 */
function runCmd(cmdFile, overrides = {}) {
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  const env = {
    SystemRoot: systemRoot,
    PATH: path.join(systemRoot, "System32"),
    ...overrides,
  };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      delete env[key];
    }
  }
  const result = spawnSync(path.join(systemRoot, "System32", "cmd.exe"), ["/c", cmdFile], {
    encoding: "utf8",
    env,
    timeout: 60000,
    windowsHide: true,
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/**
 * A CLI stub that prints one marker line, standing in for bin/nexus.mjs.
 * @param {string} dir
 * @param {string} [marker]
 * @returns {Promise<string>} absolute path of the stub
 */
async function writeCliStub(dir, marker = "CLI_STUB_RAN") {
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "cli-stub.mjs");
  await writeFile(file, `console.log(${JSON.stringify(marker)});\n`, "utf8");
  return file;
}

/**
 * A fake Node.js: a batch file that prints a marker when the launcher runs it.
 * @param {string} dir
 * @param {string} name
 * @param {string} marker
 * @returns {Promise<string>}
 */
async function writeNodeStub(dir, name, marker) {
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  await writeFile(file, `@echo off\r\necho ${marker}\r\n`, "utf8");
  return file;
}

describe("writeWindowsLaunchers", () => {
  it("writes nexus.cmd with explicit CRLF endings and a nexus.ps1", async (t) => {
    if (!IS_WINDOWS) {
      t.skip("the Windows launchers are written on win32 only");
      return;
    }
    await withTempHome("launchers-crlf-", async (home) => {
      const launcherDir = path.join(home, "bin");
      const result = await writeWindowsLaunchers(home, {
        launcherDir,
        cliPath: path.join(home, "cli", "nexus.mjs"),
        nodePath: path.join(home, "node.exe"),
      });
      assert.deepEqual(result.files.map((file) => path.basename(file)), ["nexus.cmd", "nexus.ps1"]);

      // nexus.cmd is CRLF-only: every line break is \r\n, never a lone LF or CR.
      const cmd = await readFile(path.join(launcherDir, "nexus.cmd"), "utf8");
      assert.match(cmd, /\r\n/);
      const stripped = cmd.replaceAll("\r\n", "");
      assert.equal(stripped.includes("\n"), false, "nexus.cmd has a lone LF");
      assert.equal(stripped.includes("\r"), false, "nexus.cmd has a lone CR");

      const ps1 = await readFile(path.join(launcherDir, "nexus.ps1"), "utf8");
      assert.ok(ps1.length > 0, "nexus.ps1 is empty");
    });
  });

  it("sets HOME only when it is not defined, defaulting to %USERPROFILE%", async (t) => {
    if (!IS_WINDOWS) {
      t.skip("the Windows launchers are written on win32 only");
      return;
    }
    await withTempHome("launchers-home-", async (home) => {
      const launcherDir = path.join(home, "bin");
      const cliFile = path.join(home, "cli", "home-stub.mjs");
      await mkdir(path.dirname(cliFile), { recursive: true });
      await writeFile(cliFile, "console.log(process.env.HOME);\n", "utf8");
      await writeWindowsLaunchers(home, {
        launcherDir,
        cliPath: cliFile,
        nodePath: path.join(home, "node.exe"),
      });

      // Content: exactly one HOME assignment per launcher, and it is guarded.
      const cmd = await readFile(path.join(launcherDir, "nexus.cmd"), "utf8");
      assert.deepEqual(
        cmd.split("\r\n").filter((line) => line.includes('set "HOME=')),
        ['if not defined HOME set "HOME=%USERPROFILE%"'],
      );
      const ps1 = await readFile(path.join(launcherDir, "nexus.ps1"), "utf8");
      assert.deepEqual(
        ps1.split("\n").filter((line) => line.includes("$env:HOME =")),
        ["if (-not $env:HOME) { $env:HOME = $env:USERPROFILE }"],
      );

      if (!canRunCmd()) {
        t.skip("cmd.exe runtime checks need win32 and a space-free temp path");
        return;
      }
      // Runtime: an explicit absolute HOME survives; an undefined HOME falls
      // back to %USERPROFILE%.
      const cmdFile = path.join(launcherDir, "nexus.cmd");

      const explicitHome = path.join(home, "explicit-home");
      const kept = runCmd(cmdFile, { NEXUS_NODE_BIN: process.execPath, HOME: explicitHome });
      assert.equal(kept.status, 0, kept.stderr);
      assert.equal(kept.stdout.trim(), explicitHome, "an explicit HOME must not be overwritten");

      const profileHome = path.join(home, "profile-home");
      const defaulted = runCmd(cmdFile, { NEXUS_NODE_BIN: process.execPath, USERPROFILE: profileHome });
      assert.equal(defaulted.status, 0, defaulted.stderr);
      assert.equal(defaulted.stdout.trim(), profileHome, "HOME must default to %USERPROFILE%");
    });
  });

  it("resolves Node in order: NEXUS_NODE_BIN, baked path, PATH, then fails", async (t) => {
    if (!IS_WINDOWS) {
      t.skip("the Windows launchers are written on win32 only");
      return;
    }
    await withTempHome("launchers-node-order-", async (home) => {
      const cliStub = await writeCliStub(home);
      const missingNode = path.join(home, "missing", "node.exe");

      // Content: the resolution lines appear in order, with the baked path
      // spelled exactly as given, and the error block exits 1.
      const contentDir = path.join(home, "content");
      await writeWindowsLaunchers(home, { launcherDir: contentDir, cliPath: cliStub, nodePath: missingNode });
      const cmd = await readFile(path.join(contentDir, "nexus.cmd"), "utf8");
      const lines = cmd.split("\r\n");
      const indexOf = (test) => lines.findIndex((line) => test(line));
      const binLine = indexOf((line) => line === 'set "NEXUS_NODE=%NEXUS_NODE_BIN%"');
      const bakedLine = indexOf((line) => line.startsWith("if not defined NEXUS_NODE if exist "));
      const pathLine = indexOf((line) => line.includes("for %%I in (node.exe) do set "));
      const errorLine = indexOf((line) => line.includes("Node.js was not found"));
      assert.ok(binLine >= 0, "NEXUS_NODE_BIN line is missing");
      assert.ok(binLine < bakedLine, "NEXUS_NODE_BIN must win over the baked path");
      assert.ok(bakedLine < pathLine, "the baked path must win over the PATH lookup");
      assert.ok(pathLine < errorLine, "the PATH lookup must run before the error block");
      assert.ok(lines[bakedLine].includes(`if exist "${missingNode}"`), "the baked path must appear verbatim");
      assert.ok(lines[bakedLine].includes(`set "NEXUS_NODE=${missingNode}"`));
      assert.match(cmd, /echo nexus: Node\.js was not found\. Install Node\.js 22 or later and run the Nexus CLI installer again\. 1>&2/);
      assert.match(cmd, /exit \/b 1/);

      if (!canRunCmd()) {
        t.skip("cmd.exe runtime checks need win32 and a space-free temp path");
        return;
      }
      const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
      const nodeDir = path.dirname(process.execPath);

      // (a) NEXUS_NODE_BIN wins even when the baked path exists.
      const dirA = path.join(home, "a");
      const binStub = await writeNodeStub(dirA, "bin-node.cmd", "NEXUS_BIN_STUB");
      const bakedStub = await writeNodeStub(dirA, "baked-node.cmd", "BAKED_STUB");
      await writeWindowsLaunchers(home, { launcherDir: dirA, cliPath: cliStub, nodePath: bakedStub });
      const a = runCmd(path.join(dirA, "nexus.cmd"), { NEXUS_NODE_BIN: binStub });
      assert.equal(a.status, 0, a.stderr);
      assert.match(a.stdout, /NEXUS_BIN_STUB/);
      assert.doesNotMatch(a.stdout, /BAKED_STUB/);

      // (b) A missing NEXUS_NODE_BIN falls to the baked path when it exists.
      const dirB = path.join(home, "b");
      await writeWindowsLaunchers(home, { launcherDir: dirB, cliPath: cliStub, nodePath: bakedStub });
      const b = runCmd(path.join(dirB, "nexus.cmd"));
      assert.equal(b.status, 0, b.stderr);
      assert.match(b.stdout, /BAKED_STUB/);

      // (c) A missing baked path falls to the PATH node.exe lookup.
      const dirC = path.join(home, "c");
      await writeWindowsLaunchers(home, { launcherDir: dirC, cliPath: cliStub, nodePath: missingNode });
      const c = runCmd(path.join(dirC, "nexus.cmd"), {
        PATH: `${nodeDir};${path.join(systemRoot, "System32")}`,
      });
      assert.equal(c.status, 0, c.stderr);
      assert.match(c.stdout, /CLI_STUB_RAN/, "PATH node.exe lookup must run the CLI entry");

      // (d) No Node anywhere: the error text goes to stderr and exit /b 1.
      const dirD = path.join(home, "d");
      await writeWindowsLaunchers(home, { launcherDir: dirD, cliPath: cliStub, nodePath: missingNode });
      const d = runCmd(path.join(dirD, "nexus.cmd"));
      assert.equal(d.status, 1);
      assert.match(d.stdout + d.stderr, /Node\.js was not found/);
    });
  });

  it("leaves the launchers byte-identical on a second write", async (t) => {
    if (!IS_WINDOWS) {
      t.skip("the Windows launchers are written on win32 only");
      return;
    }
    await withTempHome("launchers-idempotent-", async (home) => {
      const launcherDir = path.join(home, "bin");
      const options = {
        launcherDir,
        cliPath: path.join(home, "cli", "nexus.mjs"),
        nodePath: path.join(home, "node.exe"),
      };
      await writeWindowsLaunchers(home, options);
      const cmdFile = path.join(launcherDir, "nexus.cmd");
      const ps1File = path.join(launcherDir, "nexus.ps1");
      const cmdBefore = await readFile(cmdFile);
      const ps1Before = await readFile(ps1File);

      await writeWindowsLaunchers(home, options);
      assert.ok((await readFile(cmdFile)).equals(cmdBefore), "nexus.cmd changed on the second write");
      assert.ok((await readFile(ps1File)).equals(ps1Before), "nexus.ps1 changed on the second write");

      const leftovers = (await readdir(launcherDir)).filter((name) => name.endsWith(".tmp"));
      assert.deepEqual(leftovers, [], "the atomic write must leave no temp files");
    });
  });

  it("refuses to overwrite a foreign nexus.cmd", async (t) => {
    if (!IS_WINDOWS) {
      t.skip("the Windows launchers are written on win32 only");
      return;
    }
    await withTempHome("launchers-foreign-win-", async (home) => {
      const launcherDir = path.join(home, "bin");
      await mkdir(launcherDir, { recursive: true });
      const foreignFile = path.join(launcherDir, "nexus.cmd");
      const foreign = "@echo off\r\necho another program\r\n";
      await writeFile(foreignFile, foreign, "utf8");

      await assert.rejects(
        writeWindowsLaunchers(home, {
          launcherDir,
          cliPath: path.join(home, "cli", "nexus.mjs"),
          nodePath: path.join(home, "node.exe"),
        }),
        (error) => {
          assert.match(error.message, /exists and is not a Nexus launcher; refusing to overwrite\./);
          assert.ok(error.message.includes(foreignFile), "the error must name the offending file");
          return true;
        },
      );
      assert.equal(await readFile(foreignFile, "utf8"), foreign, "the foreign file was overwritten");
      assert.equal(await exists(path.join(launcherDir, "nexus.ps1")), false,
        "nexus.ps1 must not be written after the refusal");
    });
  });

  it("refuses a relative launcher dir, cliPath, or nodePath", async (t) => {
    if (!IS_WINDOWS) {
      t.skip("the Windows launchers are written on win32 only");
      return;
    }
    await withTempHome("launchers-relative-", async (home) => {
      const launcherDir = path.join(home, "bin");
      const cliPath = path.join(home, "cli", "nexus.mjs");
      const nodePath = path.join(home, "node.exe");
      await assert.rejects(
        writeWindowsLaunchers(home, { launcherDir: "relative\\bin", cliPath, nodePath }),
        /launcherDir must be an absolute path/,
      );
      await assert.rejects(
        writeWindowsLaunchers(home, { launcherDir, cliPath: "relative\\cli.mjs", nodePath }),
        /cliPath must be an absolute path/,
      );
      await assert.rejects(
        writeWindowsLaunchers(home, { launcherDir, cliPath, nodePath: "relative\\node.exe" }),
        /nodePath must be an absolute path/,
      );
      assert.equal(await exists(launcherDir), false, "a refused call must write nothing");
    });
  });

  it("accepts an absolute launcher dir, including the LOCALAPPDATA default", async (t) => {
    if (!IS_WINDOWS) {
      t.skip("the Windows launchers are written on win32 only");
      return;
    }
    await withTempHome("launchers-absolute-", async (home) => {
      const cliPath = path.join(home, "cli", "nexus.mjs");
      const nodePath = path.join(home, "node.exe");

      const explicit = path.join(home, "abs-bin");
      const result = await writeWindowsLaunchers(home, { launcherDir: explicit, cliPath, nodePath });
      assert.equal(result.launcherDir, path.resolve(explicit));
      assert.ok(await exists(path.join(explicit, "nexus.cmd")));

      const saved = process.env.LOCALAPPDATA;
      const fakeAppData = path.join(home, "appdata-local");
      try {
        delete process.env.LOCALAPPDATA;
        await assert.rejects(
          writeWindowsLaunchers(home, { cliPath, nodePath }),
          /LOCALAPPDATA is not set; pass options\.launcherDir/,
        );
        process.env.LOCALAPPDATA = fakeAppData;
        const defaulted = await writeWindowsLaunchers(home, { cliPath, nodePath });
        assert.equal(defaulted.launcherDir, path.join(fakeAppData, "nexus", "bin"));
        assert.ok(await exists(path.join(fakeAppData, "nexus", "bin", "nexus.cmd")));
      } finally {
        if (saved === undefined) {
          delete process.env.LOCALAPPDATA;
        } else {
          process.env.LOCALAPPDATA = saved;
        }
      }
    });
  });

  it("ensureLauncher adds one Path entry and a record, then stays put", async (t) => {
    if (!IS_WINDOWS) {
      t.skip("the Windows launchers are written on win32 only");
      return;
    }
    await clearStorePath();
    await withTempHome("launchers-ensure-", async (home) => {
      const launcherDir = path.join(home, "bin");
      const options = {
        launcherDir,
        cliPath: path.join(home, "cli", "nexus.mjs"),
        nodePath: path.join(home, "node.exe"),
        installRoot: path.join(home, "install-root"),
      };
      try {
        const first = await ensureLauncher(home, options);
        assert.equal(first.pathEntryAdded, true);
        assert.deepEqual(first.launchers, ["nexus.cmd", "nexus.ps1"]);
        assert.deepEqual(storePathEntries(), [launcherDir], "exactly one Path entry");

        const record = await readWindowsInstallRecord(home);
        assert.ok(record, "windows-install.json is missing");
        assert.equal(record.schemaVersion, 1);
        assert.equal(record.platform, "win32");
        assert.equal(record.installRoot, options.installRoot);
        assert.equal(record.launcherDir, launcherDir);
        assert.deepEqual(record.launchers, ["nexus.cmd", "nexus.ps1"]);
        assert.equal(record.pathEntry, launcherDir);
        assert.equal(record.pathEntryScope, "user");
        assert.equal(record.pathEntryAdded, true);

        const cmdFile = path.join(launcherDir, "nexus.cmd");
        const cmdBefore = await readFile(cmdFile);
        const second = await ensureLauncher(home, options);
        assert.equal(second.pathEntryAdded, false, "the Path entry was already present");
        assert.deepEqual(storePathEntries(), [launcherDir], "the second run must not add a Path entry");
        assert.ok((await readFile(cmdFile)).equals(cmdBefore), "nexus.cmd changed on the second run");
      } finally {
        await clearStorePath();
      }
    });
  });

  it("ensureLauncher inherits a recorded no-path choice and never re-adds the entry", async (t) => {
    if (!IS_WINDOWS) {
      t.skip("the Windows launchers are written on win32 only");
      return;
    }
    await clearStorePath();
    await withTempHome("launchers-inherit-", async (home) => {
      // Point LOCALAPPDATA at a temp dir so the no-options call resolves the
      // same default launcher dir the first call uses.
      const appData = path.join(home, "appdata-nopath");
      const launcherDir = path.join(appData, "nexus", "bin");
      const saved = process.env.LOCALAPPDATA;
      process.env.LOCALAPPDATA = appData;
      try {
        // The first write must stay recognizable as a Nexus launcher, so its
        // cliPath lives under a packages/setup-cli/bin tree (OWNED_LAUNCHER);
        // the no-options call then rewrites it against the real entry.
        const fakeCli = path.join(home, "tree", "packages", "setup-cli", "bin", "nexus.mjs");
        await mkdir(path.dirname(fakeCli), { recursive: true });
        await writeFile(fakeCli, "");
        const first = await ensureLauncher(home, {
          launcherDir,
          cliPath: fakeCli,
          nodePath: path.join(home, "node.exe"),
          skipPathEntry: true,
        });
        assert.equal(first.pathEntryAdded, false);
        assert.deepEqual(storePathEntries(), [], "the no-path write must not add a Path entry");
        const pathBefore = readTestUserPath();

        // A later finalize or update calls ensureLauncher(home) with no options.
        const second = await ensureLauncher(home);
        assert.equal(second.pathEntryAdded, false, "the recorded no-path choice must persist");
        assert.equal(readTestUserPath(), pathBefore, "the in-memory user Path must not change");
        assert.deepEqual(storePathEntries(), [], "no Path entry may be re-added");
        assert.ok(await exists(path.join(launcherDir, "nexus.cmd")), "the launchers must still be written");

        const record = await readWindowsInstallRecord(home);
        assert.equal(record.pathEntryAdded, false);
        assert.equal(record.pathEntry, launcherDir);
        assert.equal(record.pathEntryScope, "user");
      } finally {
        if (saved === undefined) {
          delete process.env.LOCALAPPDATA;
        } else {
          process.env.LOCALAPPDATA = saved;
        }
        await clearStorePath();
      }
    });
  });

  it("is a no-op off win32", async (t) => {
    if (IS_WINDOWS) {
      t.skip("win32 writes the launchers instead of skipping");
      return;
    }
    await withTempHome("launchers-skip-", async (home) => {
      const launcherDir = path.join(home, "bin");
      const options = { launcherDir, cliPath: path.join(home, "cli", "nexus.mjs") };
      assert.deepEqual(await writeWindowsLaunchers(home, options), { skipped: true, reason: "windows-only" });
      assert.deepEqual(await ensureLauncher(home, options), { skipped: true, reason: "windows-only" });
      assert.equal(await exists(launcherDir), false);
    });
  });
});
