/**
 * The models stock Codex lists in its picker, as Codex's own catalog rows.
 *
 * `codex debug models` prints the catalog Codex would load, in the same format
 * as `model_catalog_json`. Nexus's `model_catalog_json` replaces that
 * list and stops Codex refreshing it, so the command runs in a throwaway
 * CODEX_HOME whose `auth.json` is a symlink or hard link to the user's.
 * In-place token refreshes update the real file. If neither link is available,
 * the probe runs signed out; credentials are never copied. It runs the newer
 * of the `codex` command and the ChatGPT app's own Codex (macOS and Windows),
 * since an older Codex is sent a list without the newest models.
 * Signed in, Codex lists what the account can use; signed out, or with
 * keyring-stored auth (keyed by CODEX_HOME), it lists the models bundled with
 * that Codex release, and `--bundled` is the fallback when the refresh fails.
 * Visible rows are cached on disk so `--model` checks and catalog pruning
 * read them synchronously.
 */
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { writeFileAtomicSync } from "../../io/atomic-write.mjs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { ensureCacheParent, scopedCacheFilePath } from "../../fireworks/serverless-catalog-cache.mjs";
import { findCommand, harnessCommandEnv, resolveHarnessCommandAsync } from "../../harness/detect.mjs";
import { compareVersions } from "../../system/release-notes.mjs";
import { isAbsoluteWindowsPath, safeCommand, windowsPathEntries } from "../../system/win-command.mjs";

const RUN_TIMEOUT_MS = 10_000;
// However many codex candidates there are, the signed-in pass and the bundled
// pass each get one budget, shared across their attempts.
const SIGNED_IN_BUDGET_MS = 20_000;
const BUNDLED_BUDGET_MS = 10_000;
// The newest app copy plus one leftover is enough to stand in for a broken one.
const APP_COPIES_TRIED = 2;

/** @typedef {{ slug: string, display_name?: string, input_modalities?: string[], [field: string]: unknown }} CodexCatalogRow */

/** @type {CodexCatalogRow[] | null | undefined} undefined until first read */
let snapshot;

function cachePath() {
  return scopedCacheFilePath("codex-stock-models.json");
}

/**
 * The rows Codex's picker shows, in catalog order. Hidden rows are Codex
 * internals, not picker entries.
 * @param {unknown} doc a `codex debug models` document (or its `models` array)
 * @returns {CodexCatalogRow[]}
 */
export function parseCodexCatalogModels(doc) {
  const rows = Array.isArray(doc) ? doc : doc?.models;
  if (!Array.isArray(rows)) {
    return [];
  }
  return rows.filter((row) => row && typeof row.slug === "string" && row.slug && row.visibility !== "hide");
}

function removeDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // A leftover temp dir holds only a link, never a credential copy.
  }
}

/**
 * The `codex` the ChatGPT app ships, or "". The app puts no `codex` on PATH,
 * so without this a machine with only the app never reads the account's own
 * list, and the picker falls back to a fixed one (one model per GPT family,
 * no account-only models, no Codex effort tiers).
 * @param {string} home
 * @param {{ platform?: string, root?: string, env?: NodeJS.ProcessEnv }} [options] `root` prefixes /Applications, as in detect.mjs
 */
export function chatgptAppCodexCommand(home, options = {}) {
  return chatgptAppCodexCommands(home, options)[0] ?? "";
}

/**
 * Every runnable `codex` the ChatGPT app has, preferred first: on macOS the
 * one in its bundle; on Windows each extracted copy, newest first, so an
 * older copy can stand in when the newest won't run.
 * @param {string} home
 * @param {{ platform?: string, root?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {string[]}
 */
export function chatgptAppCodexCommands(home, { platform = process.platform, root = "/", env = process.env } = {}) {
  if (platform === "win32") return windowsAppCodexCommands(home, env);
  if (platform !== "darwin") return [];
  for (const apps of [path.join(root, "Applications"), path.join(home, "Applications")]) {
    const candidate = path.join(apps, "ChatGPT.app", "Contents", "Resources", "codex-cli", "bin", "codex");
    try {
      if (statSync(candidate).isFile()) {
        accessSync(candidate, constants.X_OK);
        return [candidate];
      }
    } catch {
      // Not installed here; try the next location.
    }
  }
  return [];
}

// A finished extraction dir is named by a hex hash; `.staging-*` dirs are
// copies still in progress.
const WINDOWS_APP_CODEX_DIR_RE = /^[0-9a-f]+$/i;

/**
 * The Windows app's runnable `codex.exe` copies, most recently written first.
 * The app is the `OpenAI.Codex` Store package, and nothing outside the package
 * may run the `codex.exe` in its WindowsApps folder. So on launch the app
 * extracts a copy to %LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe and
 * runs that one. An update extracts a new <hash> dir and prunes the old one,
 * which can survive holding just an older codex.exe: the current build comes
 * first, and the older ones back it up.
 *
 * Ordered by each copy's last-write time on purpose, not by `--version`
 * (which would start every copy): Windows' CopyFile keeps the source file's
 * time, so this is build order. After a rollback a leftover newer build sorts
 * first, which is also what the version rule would pick.
 * @param {string} home
 * @param {NodeJS.ProcessEnv} env
 * @returns {string[]}
 */
function windowsAppCodexCommands(home, env) {
  try {
    // A relative LOCALAPPDATA would resolve against the current directory.
    const local = env.LOCALAPPDATA?.trim();
    const localAppData = local && isAbsoluteWindowsPath(local) ? local : path.join(home, "AppData", "Local");
    const binDir = path.join(localAppData, "OpenAI", "Codex", "bin");
    const copies = [];
    const entries = readdirSync(binDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !WINDOWS_APP_CODEX_DIR_RE.test(entry.name)) continue;
      const file = path.join(binDir, entry.name, "codex.exe");
      try {
        const info = statSync(file);
        if (info.isFile()) copies.push({ file, mtimeMs: info.mtimeMs });
      } catch {
        // A pruned or half-written dir; try the others.
      }
    }
    if (!copies.length) {
      // Tell "installed, but no copy we recognize" apart from "not installed".
      debug(`codex model probe: ChatGPT app bin dir has ${entries.length} entries, none usable`);
    }
    // Ties keep a fixed order (by folder name) so runs agree.
    return copies
      .toSorted((a, b) => b.mtimeMs - a.mtimeMs || (a.file < b.file ? 1 : a.file > b.file ? -1 : 0))
      .map((copy) => copy.file);
  } catch {
    // The app isn't installed, or hasn't been launched since it was.
    return [];
  }
}

/**
 * The other desktop apps that read Codex's config.toml: the bundled `codex`
 * of each, or "" for one installed whose binary isn't known (its version
 * then can't be checked). macOS: the standalone Codex app and every ChatGPT
 * app copy (/Applications and ~/Applications). Windows: the OpenAI Store
 * packages and Codex's own installer path. Linux: the `chatgpt` command and
 * ChatGPT or Codex AppImages and /opt installs. Mirrors the Codex install
 * rules in detect.mjs. Never throws.
 * @param {string} home
 * @param {{ platform?: string, root?: string, env?: NodeJS.ProcessEnv }} [options] `root` prefixes system folders, as in detect.mjs
 * @returns {string[]}
 */
export function otherCodexDesktopApps(home, { platform = process.platform, root = "/", env = process.env } = {}) {
  const found = [];
  const entries = (dir) => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  };
  if (platform === "darwin") {
    for (const [apps, name] of [path.join(root, "Applications"), path.join(home, "Applications")]
      .flatMap((dir) => ["Codex.app", "ChatGPT.app"].map((app) => [dir, app]))) {
      const app = path.join(apps, name);
      if (!existsSync(app)) continue;
      const bin = ["codex-cli/bin/codex", "codex", "bin/codex"]
        .map((rel) => path.join(app, "Contents", "Resources", ...rel.split("/")))
        .find((candidate) => {
          try {
            accessSync(candidate, constants.X_OK);
            return statSync(candidate).isFile();
          } catch {
            return false;
          }
        });
      found.push(bin ?? "");
    }
  } else if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    for (const name of entries(path.join(localAppData, "Packages"))) {
      if (/^OpenAI\.(Codex|ChatGPT)/i.test(name)) found.push("");
    }
    const installed = path.join(localAppData, "Programs", "OpenAI", "Codex", "bin", "codex.exe");
    if (existsSync(installed)) found.push(installed);
  } else if (platform === "linux") {
    // A desktop launcher, not codex: never run it for a version, count it as unreadable.
    if (findCommand("chatgpt", { env, platform })) found.push("");
    for (const dir of [path.join(home, "Applications"), path.join(home, ".local", "bin"), path.join(home, "AppImages"), path.join(root, "opt")]) {
      for (const name of entries(dir)) {
        if (/^(chatgpt|codex).*\.appimage$/i.test(name)) found.push("");
      }
    }
    for (const name of entries(path.join(root, "opt"))) {
      if (/^(chatgpt|codex)$/i.test(name)) found.push("");
    }
  }
  return found;
}

const VERSION_TIMEOUT_MS = 3_000;

/**
 * The `x.y.z` in `codex --version` output (`codex-cli 0.169.0-alpha.11.1`
 * reads as `0.169.0`), or "" when there is none. Compared with the shared
 * `compareVersions` (mirrored in the CLI's internal formal models), so
 * prerelease builds of one version tie.
 * @param {unknown} text
 */
export function codexVersionCore(text) {
  return /(\d+\.\d+\.\d+)/.exec(String(text ?? ""))?.[1] ?? "";
}

/** `bin --version`, or "" when it fails or takes too long. Never rejects. */
function readCodexVersion(bin) {
  return new Promise((resolve) => {
    try {
      const env = harnessCommandEnv(bin);
      const command = codexStockCommand(["--version"], { bin, env });
      if (!command) {
        resolve("");
        return;
      }
      execFile(command[0], command[1], { env, timeout: VERSION_TIMEOUT_MS }, (error, stdout) => {
        resolve(error ? "" : String(stdout));
      });
    } catch {
      resolve("");
    }
  });
}

/**
 * The version core of the codex at `bin` (e.g. the ChatGPT app's), or "" when
 * it can't be read in time. Never rejects.
 * @param {string} bin
 * @param {{ version?: (bin: string) => Promise<string> }} [options]
 */
export async function codexBinaryVersion(bin, { version = readCodexVersion } = {}) {
  if (!bin) return "";
  try {
    return codexVersionCore(await version(bin));
  } catch {
    return "";
  }
}

/**
 * The installed `codex` command's version core ("0.171.0"), or "" when there
 * is none or it can't be read in time. Never rejects. Under NEXUS_TEST=1 it
 * reads NEXUS_TEST_CODEX_VERSION instead of running anything.
 * @param {{ env?: NodeJS.ProcessEnv, home?: string, resolverOptions?: object, version?: (bin: string) => Promise<string> }} [options]
 */
export async function installedCodexVersion({ env = process.env, home = os.homedir(), resolverOptions, version = readCodexVersion } = {}) {
  if (env.NEXUS_TEST === "1") return codexVersionCore(env.NEXUS_TEST_CODEX_VERSION);
  try {
    const cli = await resolveHarnessCommandAsync("codex", home, resolverOptions);
    return cli ? codexVersionCore(await version(cli)) : "";
  } catch {
    return "";
  }
}

/**
 * Which codex to read the model list with: the newer of the `codex` command
 * and the ChatGPT app's own. OpenAI leaves its newest models out of the list
 * it sends an older Codex, so the older binary would hide them. A tie, or a
 * version that can't be read, keeps the command.
 * @param {string} cli the resolved `codex` command, or ""
 * @param {string} app the ChatGPT app's codex, or ""
 * @param {{ version?: (bin: string) => Promise<string>, log?: (line: string) => void }} [options]
 *   `log` gets one line naming the choice and both versions, never a path
 *   (default: stderr with NEXUS_DEBUG=1)
 * @returns {Promise<string>} "" when neither exists
 */
export async function pickCodexProbeCommand(cli, app, { version = readCodexVersion, log = debug } = {}) {
  // The log only observes the pick; a logger that throws must not change it.
  const note = (line) => {
    try {
      log(line);
    } catch {
      // Ignored: diagnostics never break `codex on`.
    }
  };
  // Name what actually runs: the npm install's shim, or a codex executable.
  const cliName = cli === CODEX_NPM_SHIM ? "npm codex" : "codex command";
  if (!cli || !app) {
    note(cli || app
      ? `codex model probe: ${cli ? cliName : "ChatGPT app codex"} (only one installed)`
      : "codex model probe: no codex found");
    return cli || app;
  }
  const [cliVersion, appVersion] = (await Promise.all([version(cli), version(app)])).map(codexVersionCore);
  // Only a readable, strictly newer app wins; if the command's version can't
  // be read, keep it (a failed probe still falls back to the app).
  const useApp = Boolean(cliVersion && appVersion) && compareVersions(appVersion, cliVersion) > 0;
  note(`codex model probe: ${useApp ? "ChatGPT app codex" : cliName} `
    + `(command ${cliVersion || "version unreadable"}, app ${appVersion || "version unreadable"})`);
  return useApp ? app : cli;
}

/** One line on stderr with NEXUS_DEBUG=1, as elsewhere in Nexus; silent otherwise. Never throws. */
function debug(message) {
  try {
    if (process.env.NEXUS_DEBUG === "1") {
      process.stderr.write(`[nexus] ${message}\n`);
    }
  } catch {
    // Diagnostics must never break `codex on`.
  }
}

/**
 * The probe's name for an npm install's `codex.cmd` shim on Windows. The
 * resolver only finds executables, and a `codex.exe` anywhere on PATH would
 * win over the shim, so codexStockCommand looks for the shim alone under
 * this name.
 */
export const CODEX_NPM_SHIM = "npm:codex";

/**
 * How to run `bin` with `args` without a shell: `[file, args]`, or null on
 * Windows when no runnable codex is found. On Windows a drive-letter or UNC
 * `.exe` (the one the probe picked) runs as is; otherwise it resolves `codex`
 * from PATH's drive-letter and UNC entries, running an npm `codex.cmd` shim's
 * JavaScript entry with this Node. CODEX_NPM_SHIM looks for the shim only.
 * @param {string[]} args
 */
export function codexStockCommand(args, {
  bin = "codex",
  platform = process.platform,
  env = process.env,
  execPath = process.execPath,
  isFile,
  find = findCommand,
  exists = existsSync,
} = {}) {
  if (platform !== "win32") return [bin, args];
  if (isAbsoluteWindowsPath(bin) && /\.(exe|com)$/i.test(bin)) return [bin, args];
  if (bin !== CODEX_NPM_SHIM) {
    const native = safeCommand("codex", { platform, env, isFile });
    if (native) return [native, args];
  }
  // Relative and root-relative entries resolve against wherever Nexus runs, so
  // the shim search skips them, as safeCommand does, and looks for `.cmd` only.
  const searchEnv = { ...env, PATH: windowsPathEntries(env).filter(isAbsoluteWindowsPath).join(";"), PATHEXT: ".CMD" };
  for (const name of Object.keys(searchEnv)) {
    if ((name !== "PATH" && name.toUpperCase() === "PATH") || (name !== "PATHEXT" && name.toUpperCase() === "PATHEXT")) {
      delete searchEnv[name];
    }
  }
  const launcher = find("codex", { platform, env: searchEnv });
  if (!launcher || !isAbsoluteWindowsPath(launcher) || !/\.cmd$/i.test(launcher)) return null;
  const script = path.win32.join(path.win32.dirname(launcher), "node_modules", "@openai", "codex", "bin", "codex.js");
  return exists(script) ? [execPath, [script, ...args]] : null;
}

/**
 * @param {string[]} args
 * @param {string} codexHome
 * @param {string} bin
 * @param {typeof codexStockCommand} [stockCommand]
 * @param {number} [timeoutMs]
 * @returns {Promise<CodexCatalogRow[]>} empty when Codex is missing, fails, or times out
 */
function runDebugModels(args, codexHome, bin = "codex", stockCommand = codexStockCommand, timeoutMs = RUN_TIMEOUT_MS) {
  const env = harnessCommandEnv(bin, { ...process.env, CODEX_HOME: codexHome });
  const modelArgs = ["debug", "models", ...args];
  const command = stockCommand(modelArgs, { bin, env });
  if (!command) return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile(
      command[0],
      command[1],
      {
        env,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        cwd: codexHome,
      },
      (error, stdout) => {
        if (error) {
          resolve([]);
          return;
        }
        try {
          resolve(parseCodexCatalogModels(JSON.parse(stdout)));
        } catch {
          resolve([]);
        }
      },
    );
  });
}

/**
 * Stock Codex's catalog for the user's sign-in, else the bundled one.
 * @param {string} codexHome the user's CODEX_HOME
 * @returns {Promise<CodexCatalogRow[]>}
 */
export async function readStockCatalog(codexHome, {
  symlink = symlinkSync,
  link = linkSync,
  run = runDebugModels,
  version = readCodexVersion,
  stockCommand = codexStockCommand,
  now = Date.now,
  home = os.homedir(),
  resolverOptions,
} = {}) {
  let probeHome;
  try {
    const resolved = await resolveHarnessCommandAsync("codex", home, resolverOptions);
    // The resolver skips `.cmd` files, so on Windows an npm install is its own
    // candidate (CODEX_NPM_SHIM), counted only when its shim is there.
    const platform = resolverOptions?.platform ?? process.platform;
    const shim = platform === "win32"
      && stockCommand([], { bin: CODEX_NPM_SHIM, platform, env: resolverOptions?.env ?? process.env })
      ? CODEX_NPM_SHIM
      : "";
    // Each binary's --version runs at most once, however many picks read it.
    const versions = new Map();
    const versionOnce = (bin) => {
      if (!versions.has(bin)) versions.set(bin, version(bin));
      return versions.get(bin);
    };
    // With both a codex.exe and an npm install, the newer is the command.
    const cli = resolved && shim
      ? await pickCodexProbeCommand(resolved, shim, { version: versionOnce, log: () => {} })
      : resolved || shim;
    const apps = chatgptAppCodexCommands(home, resolverOptions).slice(0, APP_COPIES_TRIED);
    const app = apps[0] ?? "";
    const first = await pickCodexProbeCommand(cli, app, { version: versionOnce }) || "codex";
    // The others are fallbacks: a failed probe of the newer one must not leave
    // the picker on the fixed list while a working codex is installed. Older
    // app copies follow the newest, and the shim comes last, behind a
    // resolved codex.exe that may be broken.
    const bins = [...new Set([first, cli, ...apps, resolved, shim].filter(Boolean))];
    probeHome = mkdtempSync(path.join(os.tmpdir(), "fireconnect-codex-models-"));
    const auth = path.join(codexHome, "auth.json");
    if (existsSync(auth)) {
      const probeAuth = path.join(probeHome, "auth.json");
      try {
        symlink(auth, probeAuth);
      } catch {
        try {
          link(auth, probeAuth);
        } catch {
          // Neither link is available: probe without the user's credentials.
        }
      }
    }
    // The account's own list from any binary beats a bundled one. Each pass
    // stops trying further binaries once its budget is spent.
    // A binary that ran out its time once goes to the back of the next pass,
    // so it can't spend that pass's budget before the others are tried.
    const hung = new Set();
    for (const [args, budget] of [[[], SIGNED_IN_BUDGET_MS], [["--bundled"], BUNDLED_BUDGET_MS]]) {
      const deadline = now() + budget;
      for (const bin of [...bins.filter((bin) => !hung.has(bin)), ...bins.filter((bin) => hung.has(bin))]) {
        const left = deadline - now();
        if (left <= 0) break;
        const timeoutMs = Math.min(RUN_TIMEOUT_MS, left);
        const started = now();
        const rows = await run(args, probeHome, bin, stockCommand, timeoutMs);
        if (rows.length) {
          return rows;
        }
        if (now() - started >= timeoutMs) hung.add(bin);
      }
    }
    return [];
  } catch {
    return [];
  } finally {
    if (probeHome) {
      removeDir(probeHome);
    }
  }
}

/**
 * Stock Codex's visible catalog rows from the last successful read, or null.
 * Synchronous: reads the disk cache once per process.
 * @returns {CodexCatalogRow[] | null}
 */
export function cachedCodexStockModels() {
  if (snapshot === undefined) {
    try {
      const rows = parseCodexCatalogModels(JSON.parse(readFileSync(cachePath(), "utf8")));
      snapshot = rows.length ? rows : null;
    } catch {
      snapshot = null;
    }
  }
  return snapshot;
}

/**
 * Re-read stock Codex's catalog and cache it. Best-effort and bounded: a
 * missing Codex, a failed run, or a timeout keeps the previous rows, and so
 * does NEXUS_CODEX_MODEL_PROBE=0, which skips the probe. Never runs Codex
 * under NEXUS_TEST; specs describe the catalog in NEXUS_TEST_CODEX_MODELS (a
 * `codex debug models` document) instead.
 * @param {{ codexHome: string, home?: string, resolverOptions?: import("../../harness/detect.mjs").DetectOptions }} opts
 * @returns {Promise<boolean>} true when fresh rows were cached
 */
export async function refreshCodexStockModels({ codexHome, home = os.homedir(), resolverOptions }) {
  // Kill switch: keep the cached (or fixed) list without running any codex.
  if (process.env.NEXUS_CODEX_MODEL_PROBE === "0") {
    return false;
  }
  let rows = [];
  try {
    rows = process.env.NEXUS_TEST === "1"
      ? parseCodexCatalogModels(JSON.parse(process.env.NEXUS_TEST_CODEX_MODELS || "null"))
      : await readStockCatalog(codexHome, { home, resolverOptions });
  } catch {
    return false;
  }
  if (!rows.length) {
    return false;
  }
  try {
    const file = cachePath();
    ensureCacheParent(file);
    writeFileAtomicSync(file, `${JSON.stringify({ cachedAt: Date.now(), models: rows })}\n`, { mode: 0o600 });
  } catch {
    // The in-memory rows still serve this process.
  }
  snapshot = rows;
  return true;
}

/** Set (or with null, clear) the in-memory rows without touching disk. Tests only. */
export function setCodexStockModelsForTests(rows) {
  snapshot = rows;
}
