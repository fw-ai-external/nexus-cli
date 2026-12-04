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
});