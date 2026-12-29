#!/usr/bin/env node
/**
 * `nexus --home <dir> key export --stored-only`, without the rest of the CLI:
 * prints the stored Fireworks key for a harness that fetches it per session
 * (Codex's `gateway_oauth.credential_export`, set up by `nexus codex on`).
 * Accepts only that argument shape, so the config keeps reading as the
 * `nexus key export` it stands for. Exit 1 with a message on stderr otherwise.
 */
import "../lib/system/legacy-env.mjs";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { exportFireworksApiKey } from "../lib/keys/export-key.mjs";
import { SHELL_ONLY_KEY_STORE_ENV } from "../lib/keys/shell-key-store-env.mjs";

/**
 * Strict positional match: `--read-only` is only accepted after `--stored-only`
 * (e.g. `key export --read-only --stored-only` returns null).
 * @param {string[]} argv
 * @returns {{ home: string, readOnly: boolean } | null}
 */
export function parseKeyExportCommand(argv) {
  const args = [...argv];
  let home = process.env.HOME ?? "";
  if (args[0] === "--home") {
    if (!args[1]) return null;
    home = args[1];
    args.splice(0, 2);
  }
  const joined = args.join(" ");
  if (joined === "key export --stored-only") return { home, readOnly: false };
  if (joined === "key export --stored-only --read-only") return { home, readOnly: true };
  return null;
}

/** @param {string[]} argv @returns {string | null} the home, or null when the shape is wrong */
export function parseKeyExportArgs(argv) {
  const parsed = parseKeyExportCommand(argv);
  return parsed && !parsed.readOnly ? parsed.home : null;
}

/**
 * On Windows, the PATH (and PATHEXT) the key store gets: the system's
 * PowerShell and System32 folders only. Its keychain library looks up and
 * starts `powershell` by name while it picks a backend, and a project's
 * settings can set PATH, SystemRoot and windir for the session, so none of
 * them is trusted: the folder is the fixed `C:\Windows`, when PowerShell is
 * there. Otherwise PATH is empty, and the native backend works without it.
 * @param {(file: string) => boolean} [exists]
 * @returns {{ PATH: string, PATHEXT: string }}
 */
export function trustedWindowsKeyStorePath(exists = existsSync) {
  const dir = "C:\\Windows";
  const powershellDir = path.win32.join(dir, "System32", "WindowsPowerShell", "v1.0");
  if (!exists(path.win32.join(powershellDir, "powershell.exe"))) return { PATH: "", PATHEXT: ".EXE" };
  return { PATH: [powershellDir, path.win32.join(dir, "System32"), dir].join(";"), PATHEXT: ".EXE" };
}

/**
 * On Windows, the only session variables the key store keeps. Everything
 * else is dropped before it runs: the keychain library can start
 * PowerShell, and .NET reads code-loading settings (COR_PROFILER*,
 * COMPLUS_*, APPDOMAIN_MANAGER_*, DEVPATH), PowerShell its module path,
 * from the environment, all of which a project's settings could set. The
 * locations Windows itself needs are pinned in windowsKeyStoreEnv.
 */
export const WINDOWS_KEY_STORE_ENV_KEEP = Object.freeze([
  "OS",
  "PROCESSOR_ARCHITECTURE",
  "PROCESSOR_ARCHITEW6432",
  "NUMBER_OF_PROCESSORS",
  "COMPUTERNAME",
  "USERNAME",
  "USERDOMAIN",
  // The test suite's in-memory store; nothing else reads these.
  "NEXUS_TEST",
  "NEXUS_SECRET_STORE",
]);

/**
 * The whole environment the key store gets on Windows: the kept variables,
 * the export's own home, the system folders at the fixed C:\Windows, and
 * trustedWindowsKeyStorePath's PATH.
 * @param {NodeJS.ProcessEnv} env the session's
 * @param {string} home the export's absolute --home
 * @param {(file: string) => boolean} [exists]
 */
export function windowsKeyStoreEnv(env, home, exists = existsSync) {
  const kept = {};
  for (const name of WINDOWS_KEY_STORE_ENV_KEEP) {
    const value = env[name];
    if (typeof value === "string") kept[name] = value;
  }
  const local = path.win32.join(home, "AppData", "Local");
  return {
    ...kept,
    ...trustedWindowsKeyStorePath(exists),
    SystemRoot: "C:\\Windows",
    windir: "C:\\Windows",
    SystemDrive: "C:",
    COMSPEC: "C:\\Windows\\System32\\cmd.exe",
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: local,
    APPDATA: path.win32.join(home, "AppData", "Roaming"),
    TEMP: path.win32.join(local, "Temp"),
    TMP: path.win32.join(local, "Temp"),
  };
}

/**
 * Outside Windows, the PATH the key store gets: the folders the system and
 * its package managers install the keychain tools in (`security` on macOS,
 * `secret-tool` on Linux, including Homebrew and Nix), never the session's
 * PATH, which a project's settings can set. Nix's per-user profile is read
 * under the export's own home.
 * @param {string} home the export's absolute --home
 */
export function trustedPosixKeyStorePath(home) {
  return [
    "/usr/bin",
    "/bin",
    "/usr/local/bin",
    "/opt/homebrew/bin",
    "/home/linuxbrew/.linuxbrew/bin",
    "/run/current-system/sw/bin",
    "/nix/var/nix/profiles/default/bin",
    path.posix.join(home, ".nix-profile", "bin"),
  ].join(":");
}

/**
 * Print the stored key for `argv`. It first moves into the home it was
 * given: a harness starts it in the project folder, and the key store's
 * keychain library starts helper programs by bare name (PowerShell on
 * Windows), which Windows looks for in the current folder before PATH, so a
 * repository could otherwise supply its own. It then drops the key store
 * settings a session can carry (SHELL_ONLY_KEY_STORE_ENV: backend choice,
 * file-store master key and location), which a project's settings could
 * use to point it at a store of their own; `on` only sets up a helper that
 * works without them. HOME (and on Windows USERPROFILE, LOCALAPPDATA,
 * APPDATA) then names the home it was given, so the key store reads that
 * home's store and not the session's; PATH is narrowed to the system's
 * folders, since the keychain library looks up helper programs on it on
 * every platform (secret-tool on Linux, security on macOS).
 * @param {string[]} argv
 * @param {{ exportKey?: typeof exportFireworksApiKey, chdir?: (dir: string) => void, stdout?: { write: (text: string) => unknown }, stderr?: { write: (text: string) => unknown }, platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, exists?: (file: string) => boolean }} [deps]
 * @returns {Promise<number>} the exit code
 */
export async function runKeyExport(argv, {
  exportKey = exportFireworksApiKey,
  chdir = (dir) => process.chdir(dir),
  stdout = process.stdout,
  stderr = process.stderr,
  platform = process.platform,
  env = process.env,
  exists = existsSync,
} = {}) {
  const parsed = parseKeyExportCommand(argv);
  const given = parsed?.home ?? null;
  // Absolute before the move, so a relative --home isn't resolved twice.
  const home = given ? path.resolve(given) : given;
  if (home === null) {
    stderr.write("usage: nexus-key-export [--home <dir>] key export --stored-only [--read-only] (--read-only must follow --stored-only)\n");
    return 1;
  }
  if (!home) {
    stderr.write("HOME is not set; pass --home or set HOME\n");
    return 1;
  }
  try {
    chdir(home);
  } catch (error) {
    stderr.write(`Couldn't open ${home}: ${error?.message ?? error}\n`);
    return 1;
  }
  for (const name of SHELL_ONLY_KEY_STORE_ENV) delete env[name];
  // The home the export was set up for, so the store's own home-override
  // handling doesn't fall back to the session's (or an unset HOME's).
  env.HOME = home;
  if (platform === "win32") {
    // An allowlist, not a denylist: see WINDOWS_KEY_STORE_ENV_KEEP.
    const next = windowsKeyStoreEnv(env, home, exists);
    for (const name of Object.keys(env)) delete env[name];
    Object.assign(env, next);
  } else {
    env.PATH = trustedPosixKeyStorePath(home);
  }
  try {
    stdout.write(await exportKey(home, {
      storedOnly: true,
      ...(parsed.readOnly ? { readOnly: true } : {}),
    }));
    return 0;
  } catch (error) {
    stderr.write(`${error?.message ?? error}\n`);
    return 1;
  }
}

function isEntryPoint() {
  try {
    return realpathSync(process.argv[1] ?? "") === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  process.exitCode = await runKeyExport(process.argv.slice(2));
}
