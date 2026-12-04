import { mkdir, readFile, writeFile, access } from "node:fs/promises";
import path from "node:path";
import { describe, it, before, after, mock } from "node:test";
import assert from "node:assert/strict";

import { addUserPathEntry, readTestUserPath, writeWindowsInstallRecord } from "../../lib/system/windows-path-env.mjs";
import { POWERSHELL_HOOK_BEGIN, POWERSHELL_HOOK_END, powershellHookBlock, resolvePowerShellProfilePath } from "../../lib/io/powershell-profile.mjs";
import { runUninstallCommand } from "../../lib/cli/commands/global.mjs";
import { withIsolatedProfileEnv, withTempHome } from "../helpers.mjs";

/**
 * Windows-only uninstall cleanup: the recorded user Path entry, the managed
 * PowerShell profile block, and the stored API key.
 *
 * Every test runs against a temp home with NEXUS_TEST=1, so:
 *   - the user Path is the module-level in-memory store, never the registry;
 *   - the secret store is in-memory;
 *   - uninstall does not pace itself.
 *
 * USERPROFILE is pointed at the temp home (isolatedProfileEnv), so PowerShell's
 * `$PROFILE.CurrentUserAllHosts` resolves inside the temp home. The real profile
 * is never read and never written.
 */

const SECRET = "fw_test_uninstall_secret_key_0000000";

/** Env saved for the whole file, restored afterwards. */
const SAVED_ENV = {};

before(() => {
  for (const key of ["NEXUS_TEST", "NEXUS_SECRET_STORE", "NEXUS_TEST_CLAUDE_KEYCHAIN", "NEXUS_FORCE_UNINSTALL"]) {
    SAVED_ENV[key] = process.env[key];
  }
  process.env.NEXUS_TEST = "1";
  process.env.NEXUS_SECRET_STORE = "memory";
  process.env.NEXUS_TEST_CLAUDE_KEYCHAIN = "";
  delete process.env.NEXUS_FORCE_UNINSTALL;
});

after(() => {
  for (const [key, value] of Object.entries(SAVED_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function pathExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Capture everything the uninstall prints. Returns the joined output and the
 * callback's own value.
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<{ value: T, output: string }>}
 */
async function captureOutput(fn) {
  const lines = [];
  const sinks = ["log", "warn", "error"].map((name) =>
    mock.method(console, name, (...args) => { lines.push(args.map(String).join(" ")); }));
  try {
    const value = await fn();
    return { value, output: lines.join("\n") };
  } finally {
    for (const sink of sinks) sink.mock.restore();
  }
}

/**
 * Run `fn` with PATH reduced to the Node install directory.
 *
 * Neither pwsh nor powershell.exe is reachable that way, which buys two things
 * the cleanup path needs and nothing else:
 *   - resolvePowerShellProfilePath falls back to a path under the temp home, so
 *     the real PowerShell profile is never read and never written;
 *   - removeWindowsUninstallEntry cannot reach the HKCU uninstall key.
 *
 * Everything else the cleanup path touches is in-memory under NEXUS_TEST=1.
 * @template T
 * @param {() => Promise<T> | T} fn
 * @returns {Promise<T>}
 */
async function withSandboxedPath(fn) {
  const previous = process.env.PATH;
  process.env.PATH = path.dirname(process.execPath);
  try {
    return await fn();
  } finally {
    process.env.PATH = previous;
  }
}

/**
 * Run the uninstall cleanup path against a temp home.
 * @param {string} home
 */
function runCleanup(home) {
  return withSandboxedPath(() => runUninstallCommand(
    { home, platform: "win32", force: true },
    { checkProcesses: async () => ({ moduleInspection: true }) },
  ));
}

describe("uninstall windows cleanup", () => {
  it("drops the recorded Path entry although the record sits above the removed install root", async () => {
    await withTempHome("uninstall-windows-path-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const kept = [path.join(home, "keep-one"), path.join(home, "keep-two")];
        const recorded = path.join(home, "recorded-bin");

        // Seed the in-memory user Path: kept[0] ; recorded ; kept[1].
        for (const dir of [kept[0], recorded, kept[1]]) {
          await addUserPathEntry(dir);
        }
        assert.equal(readTestUserPath(), [kept[0], recorded, kept[1]].join(";"));

        // The record lives in ~/.nexus, above ~/.nexus/cli (the install root)
        // and above ~/.nexus itself, both of which cleanup deletes.
        const recordFile = path.join(home, ".nexus", "windows-install.json");
        await writeWindowsInstallRecord(home, {
          version: 1,
          installRoot: path.join(home, ".nexus", "cli"),
          pathEntry: recorded,
        });
        assert.equal(await pathExists(recordFile), true);

        const { output } = await captureOutput(() => runCleanup(home));

        const value = readTestUserPath();
        const segments = value.split(";");

        // The recorded entry is gone even though its record was deleted with
        // the root that held it.
        assert.ok(
          !segments.some((part) => part.trim().toLowerCase() === recorded.toLowerCase()),
          `recorded Path entry survived: ${value}`,
        );

        // No empty segment: no leading, trailing, or doubled separator.
        assert.ok(!value.startsWith(";"), `leading empty segment: ${value}`);
        assert.ok(!value.endsWith(";"), `trailing empty segment: ${value}`);
        assert.ok(!value.includes(";;"), `empty segment between entries: ${value}`);
        assert.deepEqual(segments.filter((part) => part === ""), []);

        // Every other entry survives, in its original order and spelling.
        assert.deepEqual(segments.filter((part) => kept.includes(part)), kept);
        assert.equal(value, kept.join(";"));

        // The record and the install root above it really were removed.
        assert.equal(await pathExists(recordFile), false);
        assert.equal(await pathExists(path.join(home, ".nexus")), false);

        // The run completed; it did not abort on a harness restore error.
        assert.ok(output.includes("Nexus CLI has been uninstalled"), output);
        assert.ok(!output.includes("could not be restored"), output);
      });
    });
  });

  it("removes only the managed PowerShell block and leaves every other line byte-identical", async () => {
    await withTempHome("uninstall-windows-profile-", async (home) => {
      await withIsolatedProfileEnv(home, () => withSandboxedPath(async () => {
        // Resolved under the same sandboxed PATH the uninstall run uses, so the
        // test writes to the exact profile the cleanup path will edit.
        const { profilePath } = await resolvePowerShellProfilePath();
        assert.ok(profilePath.startsWith(home), `profile escaped the temp home: ${profilePath}`);

        const head = "function Get-Prompt { 'hi' }\r\n";
        const tail = "$env:PATH += ';C:\\keep'\r\nImport-Module -Name posh-git\r\n";
        const block = powershellHookBlock(home);
        await mkdir(path.dirname(profilePath), { recursive: true });
        await writeFile(profilePath, `${head}${block}${tail}`, "utf8");

        await captureOutput(() => runCleanup(home));

        const result = await readFile(profilePath, "utf8");

        // The block body and both marker lines are gone. head and tail meet
        // directly, so every line outside the block survives byte-for-byte.
        assert.equal(result, `${head}${tail}`);

        // Spot-check the parts that must be identical, including CRLF endings.
        assert.ok(result.includes("function Get-Prompt { 'hi' }\r\n"));
        assert.ok(result.includes("$env:PATH += ';C:\\keep'\r\n"));
        assert.ok(result.includes("Import-Module -Name posh-git\r\n"));

        assert.ok(!result.includes(POWERSHELL_HOOK_BEGIN), "begin marker survived");
        assert.ok(!result.includes(POWERSHELL_HOOK_END), "end marker survived");
        assert.ok(!result.includes("key export"), "hook body survived");
      }));
    });
  });

  it("never prints the stored API key", async () => {
    await withTempHome("uninstall-windows-secret-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        // Seed the in-memory secret store's on-disk file directly. The store
        // keeps its secret at <home>/.nexus/.secret-memory under NEXUS_TEST=1,
        // and the cleanup path reads that file when it deletes the secret.
        // Seeding through persistApiKeyToKeychain is avoided here: on this
        // machine a security agent intermittently blocks read-back of the file
        // that the store's atomic write produces, which would fail the test for
        // a reason that has nothing to do with uninstall.
        const storeFile = path.join(home, ".nexus", ".secret-memory");
        await mkdir(path.dirname(storeFile), { recursive: true });
        await writeFile(storeFile, SECRET, "utf8");

        const { output } = await captureOutput(() => runCleanup(home));

        assert.ok(!output.includes(SECRET), `stored key leaked into output:\n${output}`);
        assert.ok(!output.toLowerCase().includes(SECRET.toLowerCase()), "stored key leaked case-insensitively");
        assert.ok(!/fw_[A-Za-z0-9_]+/.test(output), `key-shaped token in output:\n${output}`);

        // The secret store lived under the data dir, which cleanup removed.
        assert.equal(await pathExists(storeFile), false);
        assert.equal(await pathExists(path.join(home, ".nexus")), false);
      });
    });
  });

  it("removes the recorded launchers and prunes their directory when it holds only them", async () => {
    await withTempHome("uninstall-windows-launchers-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const launcherDir = path.join(home, "launcher-bin");
        await mkdir(launcherDir, { recursive: true });
        await writeFile(path.join(launcherDir, "nexus.cmd"), "@echo off\r\n", "utf8");
        await writeFile(path.join(launcherDir, "nexus.ps1"), "# nexus shim\r\n", "utf8");

        await writeWindowsInstallRecord(home, {
          version: 1,
          installRoot: path.join(home, ".nexus", "cli"),
          pathEntry: launcherDir,
          launcherDir,
          launchers: ["nexus.cmd", "nexus.ps1"],
        });

        const { output } = await captureOutput(() => runCleanup(home));

        assert.equal(await pathExists(path.join(launcherDir, "nexus.cmd")), false, "nexus.cmd survived");
        assert.equal(await pathExists(path.join(launcherDir, "nexus.ps1")), false, "nexus.ps1 survived");
        // The directory held nothing but recorded launchers, so it is gone too.
        assert.equal(await pathExists(launcherDir), false, "empty launcher directory survived");
        assert.ok(output.includes("Nexus CLI has been uninstalled"), output);
      });
    });
  });

  it("keeps the launcher directory and foreign files when the directory holds more than launchers", async () => {
    await withTempHome("uninstall-windows-launchers-foreign-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const launcherDir = path.join(home, "launcher-bin");
        await mkdir(launcherDir, { recursive: true });
        await writeFile(path.join(launcherDir, "nexus.cmd"), "@echo off\r\n", "utf8");
        await writeFile(path.join(launcherDir, "nexus.ps1"), "# nexus shim\r\n", "utf8");
        const foreignFile = path.join(launcherDir, "foreign-tool.txt");
        const foreignContent = "not a nexus file\r\n";
        await writeFile(foreignFile, foreignContent, "utf8");

        await writeWindowsInstallRecord(home, {
          version: 1,
          installRoot: path.join(home, ".nexus", "cli"),
          pathEntry: launcherDir,
          launcherDir,
          launchers: ["nexus.cmd", "nexus.ps1"],
        });

        await captureOutput(() => runCleanup(home));

        assert.equal(await pathExists(path.join(launcherDir, "nexus.cmd")), false, "nexus.cmd survived");
        assert.equal(await pathExists(path.join(launcherDir, "nexus.ps1")), false, "nexus.ps1 survived");
        assert.equal(await pathExists(launcherDir), true, "launcher directory was pruned");
        assert.equal(await readFile(foreignFile, "utf8"), foreignContent, "foreign file changed");
      });
    });
  });

  it("removes only this package's npm shims and never another package's shim", async () => {
    await withTempHome("uninstall-windows-npm-shims-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        // An npm-global install keeps its state under ~/.nexus; seed the data
        // dir so the cleanup path treats this home as an installed Nexus.
        await mkdir(path.join(home, ".nexus"), { recursive: true });

        // Simulated npm-global prefix: package tree plus three shims.
        const prefix = path.join(home, "npm-global");
        const packageDir = path.join(prefix, "node_modules", "@nexus", "cli");
        const entryPath = path.join(packageDir, "bin", "nexus.js");
        await mkdir(path.dirname(entryPath), { recursive: true });
        await writeFile(entryPath, "// stub entry\r\n", "utf8");

        // Owned shims: their text points at this package's directory, which is
        // the content check uninstall uses to claim a shim.
        const ownedText = `@echo off\r\nnode "${path.join(packageDir, "bin", "nexus.js")}" %*\r\n`;
        await writeFile(path.join(prefix, "nexus.cmd"), ownedText, "utf8");
        await writeFile(path.join(prefix, "nexus.ps1"), ownedText, "utf8");

        // A different global package's shim: must survive untouched.
        const foreignShim = path.join(prefix, "other-tool.cmd");
        const foreignText = "@echo off\r\nnode \"C:\\other\\bin\\cli.js\" %*\r\n";
        await writeFile(foreignShim, foreignText, "utf8");

        // Cleanup claims shims for the package the running entry belongs to;
        // point the running entry at the simulated install for the run only.
        const savedArgv = process.argv[1];
        process.argv[1] = entryPath;
        try {
          await captureOutput(() => runCleanup(home));
        } finally {
          process.argv[1] = savedArgv;
        }

        assert.equal(await pathExists(path.join(prefix, "nexus.cmd")), false, "owned nexus.cmd survived");
        assert.equal(await pathExists(path.join(prefix, "nexus.ps1")), false, "owned nexus.ps1 survived");
        assert.equal(await pathExists(foreignShim), true, "another package's shim was removed");
        assert.equal(await readFile(foreignShim, "utf8"), foreignText, "foreign shim content changed");
        // npm owns the package tree; uninstall must not delete it.
        assert.equal(await pathExists(entryPath), true, "the package tree was touched");
      });
    });
  });
});