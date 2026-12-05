import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DATA_DIRNAME, retargetLegacyPath } from "./data-dir.mjs";
import { addUserPathEntry, readWindowsInstallRecord, writeWindowsInstallRecord } from "./windows-path-env.mjs";

export const COMMAND = "nexus";
const LEGACY_COMMAND = "fireconnect";

const LAUNCHER_SUFFIXES = ["", ".cmd"];

/**
 * The entry point every launcher this CLI wrote runs, current or pre-rename,
 * as a RegExp source. install.sh's `foreign_launcher` keeps a shell copy.
 */
export const LAUNCHER_ENTRY_SOURCE = String.raw`packages[\\/]setup-cli[\\/]bin[\\/](?:nexus|fireconnect)\.mjs`;

/** Launchers this CLI wrote, current or pre-rename; foreign files never match. */
const OWNED_LAUNCHER = new RegExp(LAUNCHER_ENTRY_SOURCE);

/**
 * @param {string} home
 * @param {string} name
 */
function launcherPath(home, name) {
  return path.join(home, ".local/bin", name);
}

/**
 * @param {string} file
 * @returns {Promise<string | null>}
 */
/**
 * True when `file` exists (or is a link) and isn't one of our launchers.
 * @param {string} file
 */
async function isForeignFile(file) {
  try {
    await lstat(file);
  } catch {
    return false;
  }
  return !OWNED_LAUNCHER.test((await readIfPresent(file)) ?? "");
}

async function readIfPresent(file) {
  try {
    return await readFile(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * Bring a pre-rename launcher up to date: entry `bin/nexus.mjs`, install under
 * `~/.nexus/cli` once that exists.
 * @param {string} home
 * @param {string} content
 */
function currentLauncher(home, content) {
  const renamed = content
    .replaceAll("bin/fireconnect.mjs", "bin/nexus.mjs")
    .replaceAll("bin\\fireconnect.mjs", "bin\\nexus.mjs")
    .replaceAll("FIRECONNECT_NODE_BIN", "NEXUS_NODE_BIN")
    .replaceAll("fireconnect: Node.js was not found", "nexus: Node.js was not found")
    .replaceAll("FireConnect installer", "Nexus CLI installer");
  const installed = existsSync(path.join(home, DATA_DIRNAME, "cli", "packages", "setup-cli", "bin", "nexus.mjs"));
  return installed ? retargetLegacyPath(renamed) : renamed;
}

/**
 * Replace the pre-rename `fireconnect` launcher (and Windows `.cmd` shim) with
 * `nexus`. A `nexus` that belongs to another program is never touched: the
 * `fireconnect` command stays, and the user is told why.
 *
 * @param {string} home
 * @returns {Promise<string[]>} notes for the user
 */
export async function migrateLegacyLaunchers(home) {
  const notes = [];
  for (const suffix of LAUNCHER_SUFFIXES) {
    const legacyPath = launcherPath(home, `${LEGACY_COMMAND}${suffix}`);
    const legacy = await readIfPresent(legacyPath);
    if (legacy === null || !OWNED_LAUNCHER.test(legacy)) {
      continue;
    }
    const target = launcherPath(home, `${COMMAND}${suffix}`);
    if (await isForeignFile(target)) {
      if (suffix === "") {
        notes.push(`~/.local/bin/${COMMAND} belongs to another program, so the \`${LEGACY_COMMAND}\` command stays. `
          + `Rename or remove that file, then run any \`${LEGACY_COMMAND}\` command to switch to \`${COMMAND}\`.`);
      }
      continue;
    }
    if (!OWNED_LAUNCHER.test((await readIfPresent(target)) ?? "")) {
      await writeFile(target, currentLauncher(home, legacy), { mode: 0o755 });
    }
    await rm(legacyPath, { force: true });
    if (suffix === "") {
      notes.push(`Replaced the \`${LEGACY_COMMAND}\` command with \`${COMMAND}\`.`);
    }
  }
  return notes;
}

/**
 * True while our pre-rename `fireconnect` launcher is still installed, which
 * means the rename never finished (an upgrader that skips finalize, or an
 * interrupted upgrade). Synchronous and cheap: it runs on every CLI start.
 *
 * @param {string} home
 * @returns {boolean}
 */
export function hasOwnedLegacyLauncher(home) {
  if (!home) {
    return false;
  }
  return LAUNCHER_SUFFIXES.some((suffix) => {
    try {
      return OWNED_LAUNCHER.test(readFileSync(launcherPath(home, `${LEGACY_COMMAND}${suffix}`), "utf8"));
    } catch {
      return false;
    }
  });
}

/**
 * Launchers this CLI installed under either name, for uninstall. Foreign files
 * are excluded so uninstall never deletes another tool's command.
 *
 * @param {string} home
 * @returns {Promise<string[]>}
 */
export async function ownedLaunchers(home) {
  const owned = [];
  for (const name of [COMMAND, LEGACY_COMMAND]) {
    for (const suffix of LAUNCHER_SUFFIXES) {
      const file = launcherPath(home, `${name}${suffix}`);
      const content = await readIfPresent(file);
      if (content !== null && OWNED_LAUNCHER.test(content)) {
        owned.push(file);
      }
    }
  }
  return owned;
}

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

/** Windows launchers this CLI writes; nexus.cmd and nexus.ps1 only. */
const WINDOWS_LAUNCHERS = ["nexus.cmd", "nexus.ps1"];

/** Baked fallback Node.js location, matching the installer's default. */
const DEFAULT_WINDOWS_NODE = "C:\\Program Files\\nodejs\\node.exe";

/**
 * Directory that contains `packages/`, i.e. where the CLI is installed.
 * @returns {string}
 */
function windowsInstallRoot() {
  return path.resolve(MODULE_DIR, "..", "..", "..", "..");
}

/**
 * Absolute path of the CLI entry this machine's launchers should run.
 * @returns {string}
 */
function windowsCliEntry() {
  return path.join(MODULE_DIR, "..", "..", "bin", "nexus.mjs");
}

/**
 * @returns {string} version from packages/setup-cli/package.json
 */
function windowsCliVersion() {
  const manifest = JSON.parse(
    readFileSync(path.join(MODULE_DIR, "..", "..", "package.json"), "utf8"),
  );
  return manifest.version;
}

/**
 * Resolve the launcher directory; it must end up absolute.
 * @param {{launcherDir?: string}} options
 * @returns {string}
 */
function resolveWindowsLauncherDir(options) {
  if (options.launcherDir) {
    if (!path.isAbsolute(options.launcherDir)) {
      throw new Error("launcherDir must be an absolute path");
    }
    return path.resolve(options.launcherDir);
  }
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) {
    throw new Error("LOCALAPPDATA is not set; pass options.launcherDir");
  }
  return path.join(localAppData, "nexus", "bin");
}

/**
 * nexus.cmd content, with explicit CRLF line endings. Node order:
 * NEXUS_NODE_BIN, baked path if it exists, PATH node.exe, then error exit.
 * @param {{cliEntry: string, nodePath: string}} target
 * @returns {string}
 */
function windowsCmdScript({ cliEntry, nodePath }) {
  const lines = [
    "@echo off",
    "setlocal",
    'if not defined HOME set "HOME=%USERPROFILE%"',
    'set "NEXUS_NODE=%NEXUS_NODE_BIN%"',
    `if not defined NEXUS_NODE if exist "${nodePath}" set "NEXUS_NODE=${nodePath}"`,
    "if not defined NEXUS_NODE for %%I in (node.exe) do set \"NEXUS_NODE=%%~$PATH:I\"",
    "if not defined NEXUS_NODE (",
    "  echo nexus: Node.js was not found. Install Node.js 22 or later and run the Nexus CLI installer again. 1>&2",
    "  exit /b 1",
    ")",
    `"%NEXUS_NODE%" --disable-warning=ExperimentalWarning "${cliEntry}" %*`,
    "exit /b %ERRORLEVEL%",
  ];
  return `${lines.join("\r\n")}\r\n`;
}

/**
 * nexus.ps1 content, with LF line endings.
 * @param {{cliEntry: string, nodePath: string}} target
 * @returns {string}
 */
function windowsPs1Script({ cliEntry, nodePath }) {
  const lines = [
    "if (-not $env:HOME) { $env:HOME = $env:USERPROFILE }",
    "$node = $env:NEXUS_NODE_BIN",
    `if (-not $node -or -not (Test-Path -LiteralPath $node)) { $node = "${nodePath}" }`,
    "if (-not (Test-Path -LiteralPath $node)) { $node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source }",
    "if (-not $node) {",
    '  Write-Error "nexus: Node.js was not found. Install Node.js 22 or later and run the Nexus CLI installer again."',
    "  exit 1",
    "}",
    `& $node --disable-warning=ExperimentalWarning "${cliEntry}" @args`,
    "exit $LASTEXITCODE",
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * Write one launcher atomically: temp file in the launcher dir, then rename,
 * so a failure leaves the old launcher in place. Existing files must either
 * match byte-for-byte (idempotent) or belong to this CLI (OWNED_LAUNCHER).
 * @param {string} file
 * @param {string} content
 */
async function writeWindowsLauncherFile(file, content) {
  let existing = null;
  try {
    existing = await readFile(file, "utf8");
  } catch {
    existing = null;
  }
  if (existing === content) {
    return;
  }
  if (existing !== null && !OWNED_LAUNCHER.test(existing)) {
    throw new Error(`${file} exists and is not a Nexus launcher; refusing to overwrite.`);
  }
  const temp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    await writeFile(temp, content, "utf8");
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
  try {
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/**
 * The only Windows writer of nexus.cmd and nexus.ps1. Writes both launchers
 * into the launcher dir (default %LOCALAPPDATA%\nexus\bin, absolute only).
 * On non-win32 it is a no-op: it returns `{ skipped: true, reason:
 * "windows-only" }` without touching the filesystem or environment.
 *
 * @param {string} home
 * @param {{launcherDir?: string, cliPath?: string, nodePath?: string}} [options]
 * @returns {Promise<{launcherDir: string, cliEntry: string, nodePath: string, files: string[]} | {skipped: true, reason: string}>}
 */
export async function writeWindowsLaunchers(home, options = {}) {
  if (process.platform !== "win32") {
    return { skipped: true, reason: "windows-only" };
  }
  const launcherDir = resolveWindowsLauncherDir(options);
  const cliEntry = options.cliPath ?? windowsCliEntry();
  if (!path.isAbsolute(cliEntry)) {
    throw new Error("cliPath must be an absolute path");
  }
  const nodePath = options.nodePath ?? DEFAULT_WINDOWS_NODE;
  if (options.nodePath && !path.isAbsolute(nodePath)) {
    throw new Error("nodePath must be an absolute path");
  }
  await mkdir(launcherDir, { recursive: true });
  const target = { cliEntry, nodePath };
  const scripts = [
    ["nexus.cmd", windowsCmdScript(target)],
    ["nexus.ps1", windowsPs1Script(target)],
  ];
  const files = [];
  for (const [name, content] of scripts) {
    const file = path.join(launcherDir, name);
    await writeWindowsLauncherFile(file, content);
    files.push(file);
  }
  return { launcherDir, cliEntry, nodePath, files };
}

/**
 * Write the Windows launchers, add the launcher dir to the user Path, and
 * record the install in <home>/<data dir>/windows-install.json. On non-win32
 * it is a no-op: it returns `{ skipped: true, reason: "windows-only" }` and
 * performs no filesystem, Path, registry, or record writes.
 *
 * With `options.skipPathEntry` set, the user Path entry is never touched:
 * the launchers and the record are still written, and the record reports
 * `pathEntryAdded: false`. This is the installer's `--no-path` contract.
 * When `options.skipPathEntry` is not provided, the recorded choice is
 * inherited: an existing record with `pathEntryAdded === false` means the
 * user declined the Path entry, so the entry is never added and the record
 * keeps its `pathEntry`/`pathEntryScope` with `pathEntryAdded: false`.
 *
 * @param {string} home
 * @param {{launcherDir?: string, cliPath?: string, nodePath?: string, installRoot?: string, skipPathEntry?: boolean}} [options]
 * @returns {Promise<{launcherDir: string, pathEntry: string, pathEntryScope: string, pathEntryAdded: boolean, launchers: string[], record: object} | {skipped: true, reason: string}>}
 */
export async function ensureLauncher(home, options = {}) {
  if (process.platform !== "win32") {
    return { skipped: true, reason: "windows-only" };
  }
  const result = await writeWindowsLaunchers(home, options);
  // `--no-path` (installer) still records the install, but never touches Path.
  // With no stated choice, inherit the recorded one: a record with
  // pathEntryAdded === false means the user declined the Path entry, so a
  // later finalize or update must not re-add it.
  let prior = null;
  let skipPathEntry = options.skipPathEntry === true;
  if (options.skipPathEntry === undefined) {
    try {
      prior = await readWindowsInstallRecord(home);
    } catch {
      prior = null;
    }
    skipPathEntry = prior !== null && prior.pathEntryAdded === false;
  }
  const pathResult = skipPathEntry
    ? { changed: false, value: "" }
    : await addUserPathEntry(result.launcherDir);
  const record = {
    schemaVersion: 1,
    version: windowsCliVersion(),
    platform: "win32",
    installRoot: options.installRoot ?? windowsInstallRoot(),
    launcherDir: result.launcherDir,
    launchers: [...WINDOWS_LAUNCHERS],
    pathEntry: skipPathEntry ? (prior?.pathEntry ?? result.launcherDir) : result.launcherDir,
    pathEntryScope: skipPathEntry ? (prior?.pathEntryScope ?? "user") : "user",
    pathEntryAdded: pathResult.changed,
  };
  await writeWindowsInstallRecord(home, record);
  return {
    launcherDir: result.launcherDir,
    pathEntry: record.pathEntry,
    pathEntryScope: record.pathEntryScope,
    pathEntryAdded: pathResult.changed,
    launchers: [...WINDOWS_LAUNCHERS],
    record,
  };
}
