import { spawn } from "node:child_process";
import { accessSync, constants, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import process from "node:process";
import { HARNESS } from "./id.mjs";
import { isWindowsUncPath } from "../io/safe-read.mjs";
import { appUserDataDir } from "../io/user-data-dir.mjs";
import { desktopDataDir } from "../harnesses/claude-desktop/lineup.mjs";
import { vscodeInstallCandidates } from "../harnesses/vscode/install.mjs";
import { CURSOR_APP_BUNDLES, cursorAppImagePattern } from "../harnesses/cursor/app-label.mjs";
import { hasFootprint } from "../io/footprint.mjs";
import { stableNodeExec } from "../system/node-exec.mjs";
import { isAbsoluteWindowsPath, windowsPathEntries } from "../system/win-command.mjs";
import { windowsProgramFilesRoots, withDefaultWindowsProgramFilesRoots } from "../system/windows-install-roots.mjs";

/**
 * @typedef {{ env?: NodeJS.ProcessEnv, platform?: string, root?: string, loginPath?: string }} DetectOptions
 * `root` prefixes the machine-wide install locations (/Applications, /opt,
 * /usr, /snap, /var/lib/flatpak) so specs never see the host's own installs.
 * `loginPath` is an extra `PATH` to search for commands, such as the one a
 * login shell sets up (see `detectInstalledHarnessesAsync`).
 *
 * @typedef {{
 *   hint: string,
 *   commands: string[],
 *   paths: string[],
 *   entries: { dir: string, pattern: RegExp, file?: boolean }[],
 *   commandDirs: string[],
 * }} InstallSpec
 *
 * @typedef {"installed" | "missing" | "unknown"} InstallState
 */

const NODE_MODULES_BIN_RE = /(?:^|\/)node_modules\/\.bin(?:\/|$)/i;
const CHECKOUT_MARKERS = [".git", ".hg", ".svn", ".jj"];

function isWithin(parent, file) {
  if (!parent || !file) return false;
  const relative = path.relative(parent, file);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function isWithinForPlatform(parent, file, platform) {
  if (!parent || !file) return false;
  const pathMod = platform === "win32" ? path.win32 : path;
  const relative = pathMod.relative(parent, file);
  return relative !== ".." && !relative.startsWith(`..${pathMod.sep}`) && !pathMod.isAbsolute(relative);
}

function sameCanonicalDir(a, b, platform) {
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function canonicalPath(filePath) {
  if (!filePath) return "";
  try {
    return realpathSync(filePath);
  } catch {
    return "";
  }
}

/**
 * Whether `bin` is an absolute, non-UNC path for `platform`.
 * @param {unknown} bin
 * @param {string} [platform]
 */
export function isAbsoluteHarnessCommand(bin, platform = process.platform) {
  if (typeof bin !== "string" || !bin) return false;
  if (isWindowsUncPath(bin, platform) || isWindowsUncPath(bin, process.platform)) return false;
  return platform === "win32" ? isAbsoluteWindowsPath(bin) : path.isAbsolute(bin);
}

function isAbsoluteFallbackPath(value, platform = process.platform) {
  if (typeof value !== "string" || !value) return false;
  if (isWindowsUncPath(value, platform) || isWindowsUncPath(value, process.platform)) return false;
  if (platform === "win32") {
    return isAbsoluteWindowsPath(value) || (path.sep !== "\\" && path.posix.isAbsolute(value));
  }
  return path.isAbsolute(value);
}

function isInsideCheckout(dir, realHome = "", platform = process.platform, { ignoreRealHomeMarker = false } = {}) {
  if (!dir) return false;
  let current = dir;
  for (;;) {
    // Do not treat a dotfiles repo at the login home as a checkout covering
    // trusted bins in realHome (when allowed) or standalone dirs below it,
    // while still checking strict ancestors above realHome.
    const canonicalCurrent = realHome ? (canonicalPath(current) || current) : current;
    const skipThisDir = Boolean(
      realHome
      && sameCanonicalDir(canonicalCurrent, realHome, platform)
      && (ignoreRealHomeMarker || current !== dir),
    );
    if (!skipThisDir) {
      for (const marker of CHECKOUT_MARKERS) {
        try {
          lstatSync(path.join(current, marker));
          return true;
        } catch {
          // marker not present at this ancestor
        }
      }
    }
    const next = path.dirname(current);
    if (next === current) return false;
    current = next;
  }
}

function isPathThroughDir(filePath, canonicalRoot, platform) {
  if (!filePath || !canonicalRoot) return false;
  let current = filePath;
  for (;;) {
    const canonicalCurrent = canonicalPath(current);
    if (canonicalCurrent && sameCanonicalDir(canonicalCurrent, canonicalRoot, platform)) return true;
    const next = path.dirname(current);
    if (next === current) return false;
    current = next;
  }
}

function isAllowedRealHomePathDir(dir, canonicalDir, realHome, platform) {
  if (!realHome || !canonicalDir) return false;
  if (isWithin(realHome, canonicalDir) && isInsideCheckout(canonicalDir, realHome, platform, { ignoreRealHomeMarker: true })) {
    return false;
  }
  const resolvedDir = path.resolve(dir);
  const parentDir = path.dirname(resolvedDir);
  if (
    isPathThroughDir(parentDir, realHome, platform)
    && isInsideCheckout(parentDir, realHome, platform, { ignoreRealHomeMarker: true })
  ) {
    return false;
  }
  return true;
}

function standaloneHomeFallbackAllowance(home, workspaceCwd, { env = process.env, platform = process.platform } = {}) {
  if (!isAbsoluteFallbackPath(home, platform) || !workspaceCwd) return null;
  const canonicalAltHome = canonicalPath(home);
  if (!canonicalAltHome || !sameCanonicalDir(canonicalAltHome, workspaceCwd, platform)) return null;
  let realHome = "";
  try {
    const rawRealHome = os.homedir();
    realHome = isAbsoluteFallbackPath(rawRealHome, platform) ? canonicalPath(rawRealHome) : "";
  } catch {
    realHome = "";
  }
  const isRealLoginHome = Boolean(realHome && sameCanonicalDir(canonicalAltHome, realHome, platform));
  if (isInsideCheckout(canonicalAltHome, realHome, platform, { ignoreRealHomeMarker: isRealLoginHome })) return null;
  if (isRealLoginHome) {
    return { realHome, allowRealHomeDirs: true, binDirs: [], targetRoots: [] };
  }
  const binDirs = platform === "win32"
    ? commandFallbackDirs(canonicalAltHome, { env, platform }).map((dir) => canonicalPath(dir) || path.resolve(dir))
    : [
      path.join(canonicalAltHome, ".local", "bin"),
      path.join(canonicalAltHome, ".npm-global", "bin"),
      path.join(canonicalAltHome, ".volta", "bin"),
      path.join(canonicalAltHome, ".bun", "bin"),
    ];
  const targetRoots = platform === "win32"
    ? [
      ...binDirs,
      path.join(canonicalAltHome, ".local"),
      path.join(canonicalAltHome, ".claude", "local"),
    ]
    : [
      path.join(canonicalAltHome, ".local"),
      path.join(canonicalAltHome, ".npm-global"),
      path.join(canonicalAltHome, ".volta"),
      path.join(canonicalAltHome, ".bun"),
      path.join(canonicalAltHome, ".claude", "local"),
    ];
  return { realHome: "", allowRealHomeDirs: false, binDirs, targetRoots };
}

function resolveWorkspaceCwd({ home, env = process.env, platform = process.platform, root = "/" } = {}) {
  let rawCwd = "";
  try {
    rawCwd = process.cwd();
  } catch {
    return "";
  }
  const cwd = canonicalPath(rawCwd);
  if (!cwd || path.dirname(cwd) === cwd) return "";
  // Never disable workspace filtering inside a VCS checkout, even if HOME sits inside it.
  if (isInsideCheckout(cwd, "", platform)) return cwd;
  let realHome = "";
  try {
    realHome = os.homedir();
  } catch {
    realHome = "";
  }
  const canonicalRealHome = isAbsoluteFallbackPath(realHome, platform) ? canonicalPath(realHome) : "";
  const canonicalCallerHome = home === undefined
    ? canonicalRealHome
    : (isAbsoluteFallbackPath(home, platform) ? canonicalPath(home) : "");
  const sameHome = Boolean(canonicalRealHome && canonicalCallerHome
    && sameCanonicalDir(canonicalRealHome, canonicalCallerHome, platform));
  // Exempt cwd as a home directory only when the process home and caller --home
  // match and sit at/under cwd, so neither --home nor HOME inside a workspace
  // disables filtering.
  if (sameHome && isWithin(cwd, canonicalRealHome)) {
    return "";
  }
  const sysFallbackDirs = platform === "win32"
    ? []
    : commandFallbackDirs("", { env, platform, root });
  const userFallbackDirs = sameHome && isWithin(canonicalRealHome, cwd)
    ? commandFallbackDirs(realHome, { env, platform, root })
    : [];
  for (const fallback of [...sysFallbackDirs, ...userFallbackDirs]) {
    if (!isAbsoluteFallbackPath(fallback, platform)) continue;
    const canonicalFallback = canonicalPath(fallback);
    if (canonicalFallback && isWithin(cwd, canonicalFallback)) return "";
  }
  return cwd;
}

/** One line on stderr with NEXUS_DEBUG=1, as elsewhere in Nexus; silent otherwise. Never throws. */
function debug(message, env) {
  try {
    if ((env?.NEXUS_DEBUG ?? process.env.NEXUS_DEBUG) === "1") {
      process.stderr.write(`[nexus] ${message}\n`);
    }
  } catch {
    // Diagnostics must never break harness detection.
  }
}

function untrustedExecutableAncestryReason(parentDir, trustedUid, uid) {
  if (!parentDir) return "untrusted parent directory (empty)";
  const parentInfo = lstatSync(parentDir);
  if (!parentInfo.isDirectory()) return `untrusted parent directory (${parentDir} is not a directory)`;
  if (!trustedUid(parentInfo.uid)) {
    return `untrusted parent directory ownership (${parentDir} owned by uid ${parentInfo.uid}, expected 0 or ${uid})`;
  }
  if ((parentInfo.mode & 0o002) !== 0) {
    return `world-writable parent directory (${parentDir})`;
  }
  let current = path.dirname(parentDir);
  for (;;) {
    const info = lstatSync(current);
    if (!info.isDirectory()) return `untrusted ancestor directory (${current} is not a directory)`;
    if ((info.mode & 0o002) !== 0 && (info.mode & 0o1000) === 0) {
      return `world-writable ancestor directory without sticky bit (${current})`;
    }
    const next = path.dirname(current);
    if (next === current) break;
    current = next;
  }
  return "";
}

function harnessExecutableRejectReason(candidate, dir, { platform, workspaceCwd, workspaceAllowance }) {
  if (isWindowsUncPath(dir, platform) || isWindowsUncPath(candidate, platform)) {
    return "Windows UNC path";
  }
  const resolved = path.resolve(candidate);
  const realBin = canonicalPath(resolved);
  if (!realBin) {
    return "could not resolve canonical path";
  }
  if (isWindowsUncPath(realBin, platform)) {
    return "resolved target is a Windows UNC path";
  }
  if (
    NODE_MODULES_BIN_RE.test(dir.replaceAll("\\", "/"))
    || NODE_MODULES_BIN_RE.test(path.dirname(realBin).replaceAll("\\", "/"))
  ) {
    return "node_modules/.bin shim";
  }
  if (workspaceCwd) {
    const sameHostStyle = (platform === "win32") === (process.platform === "win32");
    const crossPlatformWinDrive = !sameHostStyle && platform === "win32" && isAbsoluteWindowsPath(dir);
    const resolvedDir = crossPlatformWinDrive ? path.win32.resolve(dir) : path.resolve(dir);
    const canonicalDir = crossPlatformWinDrive ? resolvedDir : (canonicalPath(resolvedDir) || resolvedDir);
    const checkWithin = crossPlatformWinDrive
      ? (parent, target) => isWithinForPlatform(parent, target, platform)
      : isWithin;
    const dirInWorkspace = checkWithin(workspaceCwd, canonicalDir)
      || (sameHostStyle && isPathThroughDir(path.dirname(resolvedDir), workspaceCwd, platform));
    const binInWorkspace = checkWithin(workspaceCwd, realBin);
    if (dirInWorkspace || binInWorkspace) {
      const allowedDir = !dirInWorkspace
        || (workspaceAllowance?.allowRealHomeDirs
          ? isAllowedRealHomePathDir(resolvedDir, canonicalDir, workspaceAllowance.realHome, platform)
          : Boolean(workspaceAllowance?.binDirs.some((allowed) => sameCanonicalDir(allowed, canonicalDir, platform))));
      const allowedBin = !binInWorkspace
        || (workspaceAllowance?.allowRealHomeDirs
          ? (isWithin(workspaceAllowance.realHome, realBin)
            && !isInsideCheckout(path.dirname(realBin), workspaceAllowance.realHome, platform, { ignoreRealHomeMarker: true }))
          : Boolean(workspaceAllowance?.targetRoots.some((rootDir) => isWithin(rootDir, realBin))));
      if (!allowedDir || !allowedBin) {
        return `inside workspace cwd (${workspaceCwd})`;
      }
    }
  }
  if (platform !== "win32" && process.platform !== "win32") {
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    const trustedUid = (owner) => uid === null || owner === 0 || owner === uid;
    const linkInfo = lstatSync(resolved);
    if (!trustedUid(linkInfo.uid)) {
      return `untrusted ownership (uid ${linkInfo.uid}, expected 0 or ${uid})`;
    }
    const realInfo = statSync(realBin);
    if (!realInfo.isFile()) return "resolved target is not a regular file";
    if (!trustedUid(realInfo.uid)) {
      return `untrusted target ownership (${realBin} owned by uid ${realInfo.uid}, expected 0 or ${uid})`;
    }
    if ((realInfo.mode & 0o002) !== 0) {
      return "world-writable executable";
    }
    const candidateParent = canonicalPath(path.dirname(resolved));
    const parentReason = untrustedExecutableAncestryReason(candidateParent, trustedUid, uid);
    if (parentReason) return parentReason;
    const realParent = path.dirname(realBin);
    if (realParent !== candidateParent) {
      const realParentReason = untrustedExecutableAncestryReason(realParent, trustedUid, uid);
      if (realParentReason) return realParentReason;
    }
  }
  return "";
}

/**
 * The first executable named `name` in `dirs` (trying each `PATHEXT`
 * extension on Windows), or "".
 *
 * @param {string[]} dirs
 * @param {string} name
 * @param {DetectOptions & { accept?: (candidate: string, dir: string) => boolean | string }} [options]
 */
function findCommandIn(dirs, name, { env = process.env, platform = process.platform, accept } = {}) {
  const exts = platform === "win32"
    ? String(env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
    : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        if (!statSync(candidate).isFile()) continue;
        if (platform !== "win32") accessSync(candidate, constants.X_OK);
        if (accept) {
          const verdict = accept(candidate, dir);
          if (verdict !== true) {
            if (typeof verdict === "string" && verdict) {
              debug(`skipped harness executable ${candidate}: ${verdict}`, env);
            }
            continue;
          }
        }
        return candidate;
      } catch {
        // not here; keep looking
      }
    }
  }
  return "";
}

/** Split a `PATH` value the way `platform` does. */
function splitPath(value, platform) {
  return String(value ?? "").split(platform === "win32" ? ";" : ":").filter(Boolean);
}

/**
 * Whether `name` resolves to an executable on `PATH` (with `PATHEXT` on
 * Windows), the way a shell would find it.
 *
 * @param {string} name
 * @param {DetectOptions} [options]
 */
export function findCommand(name, options = {}) {
  const { env = process.env, platform = process.platform } = options;
  return findCommandIn(splitPath(env.PATH ?? env.Path, platform), name, { env, platform });
}

/** Resolve a directly executable harness command without starting a shell. Never throws. */
export function resolveHarnessCommand(name, home = os.homedir(), options = {}) {
  try {
    const { env = process.env, platform = process.platform } = options;
    const executableEnv = platform === "win32"
      ? { ...env, PATHEXT: String(env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter((ext) => !/^\.(cmd|bat)$/i.test(ext)).join(";") || ".EXE" }
      : env;
    const baseSearch = { ...options, env: executableEnv, platform };
    const fallbackDirs = commandFallbackDirs(home, baseSearch).filter((dir) => {
      if (isWindowsUncPath(dir, platform)) {
        debug(`skipped harness fallback dir ${dir}: Windows UNC path`, executableEnv);
        return false;
      }
      return isAbsoluteFallbackPath(dir, platform);
    });
    const workspaceCwd = resolveWorkspaceCwd({ home, env: executableEnv, platform, root: options.root });
    const workspaceAllowance = standaloneHomeFallbackAllowance(home, workspaceCwd, { env: executableEnv, platform });
    const search = {
      ...baseSearch,
      accept: (candidate, dir) => harnessExecutableRejectReason(candidate, dir, { platform, workspaceCwd, workspaceAllowance }) || true,
    };
    // Callers run what this returns; never select an executable relative to the checkout.
    const dirs = platform === "win32"
      ? windowsPathEntries(env).filter((dir) => {
          if (isWindowsUncPath(dir, platform)) {
            debug(`skipped harness PATH entry ${dir}: Windows UNC path`, executableEnv);
            return false;
          }
          return isAbsoluteWindowsPath(dir);
        })
      : splitPath(env.PATH ?? env.Path, platform).filter(path.isAbsolute);
    const bin = findCommandIn(dirs, name, search)
      || findCommandIn(fallbackDirs, name, search);
    return bin ? path.resolve(bin) : "";
  } catch {
    return "";
  }
}

let loginShellPathPromise;

/** Clear the process-local login-shell PATH cache. Tests only. */
export function resetHarnessCommandPathForTests() {
  loginShellPathPromise = undefined;
}

/** Also search the bounded login-shell PATH when the process environment cannot resolve the command. */
export async function resolveHarnessCommandAsync(name, home = os.homedir(), options = {}) {
  try {
    const bin = resolveHarnessCommand(name, home, options);
    if (bin) return bin;
    let processHome = "";
    try {
      processHome = os.homedir();
    } catch {
      processHome = "";
    }
    const useCache = options.env === undefined && options.shell === undefined
      && options.platform === undefined && options.timeoutMs === undefined
      && home === processHome;
    const loginPath = await (useCache
      ? (loginShellPathPromise ??= readLoginShellPath({ home }))
      : readLoginShellPath({ ...options, home }));
    if (!loginPath) return "";
    return resolveHarnessCommand(name, home, { ...options, env: { ...(options.env || process.env), PATH: loginPath } });
  } catch {
    return "";
  }
}

function harnessPathDirRejectReason(dir, { platform, workspaceCwd, realHomePathRoot = "" }) {
  if (!dir) return "empty PATH entry";
  if (isWindowsUncPath(dir, platform)) return "Windows UNC path";
  if (!(platform === "win32" ? isAbsoluteWindowsPath(dir) : path.isAbsolute(dir))) {
    return "relative PATH entry";
  }
  if (NODE_MODULES_BIN_RE.test(dir.replaceAll("\\", "/"))) {
    return "node_modules/.bin directory";
  }
  const pathMod = platform === "win32" ? path.win32 : path;
  const resolved = pathMod.resolve(dir);
  const sameHostStyle = (platform === "win32") === (process.platform === "win32");
  const realDir = sameHostStyle ? canonicalPath(resolved) : "";
  if (realDir) {
    if (isWindowsUncPath(realDir, platform)) {
      return "resolved target is a Windows UNC path";
    }
    if (NODE_MODULES_BIN_RE.test(realDir.replaceAll("\\", "/"))) {
      return "resolved target is node_modules/.bin";
    }
  }
  if (workspaceCwd) {
    const resolvedInWorkspace = isWithinForPlatform(workspaceCwd, resolved, platform);
    const realInWorkspace = Boolean(realDir && isWithinForPlatform(workspaceCwd, realDir, platform));
    const pathThroughWorkspace = sameHostStyle && isPathThroughDir(path.dirname(resolved), workspaceCwd, platform);
    if (resolvedInWorkspace || realInWorkspace || pathThroughWorkspace) {
      if (!isAllowedRealHomePathDir(resolved, realDir, realHomePathRoot, platform)) {
        return `inside workspace cwd (${workspaceCwd})`;
      }
    }
  }
  if (realDir && platform !== "win32" && process.platform !== "win32") {
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    const trustedUid = (owner) => uid === null || owner === 0 || owner === uid;
    const linkInfo = lstatSync(resolved);
    if (!trustedUid(linkInfo.uid)) {
      return `untrusted ownership (uid ${linkInfo.uid}, expected 0 or ${uid})`;
    }
    const dirReason = untrustedExecutableAncestryReason(realDir, trustedUid, uid);
    if (dirReason) return dirReason;
  }
  return "";
}

/** Give resolved scripts access to their sibling executables and this Node runtime. */
export function harnessCommandEnv(bin, env = process.env, platform = process.platform, { home, root = "/" } = {}) {
  if (!isAbsoluteHarnessCommand(bin, platform)) return env;
  let resolvedHome = home;
  if (resolvedHome === undefined) {
    resolvedHome = env.HOME;
    if (!resolvedHome) {
      try {
        resolvedHome = os.homedir();
      } catch {
        resolvedHome = "";
      }
    }
  }
  const key = platform === "win32" ? Object.keys(env).find((name) => name.toLowerCase() === "path") || "PATH" : "PATH";
  const delimiter = platform === "win32" ? ";" : ":";
  const workspaceCwd = resolveWorkspaceCwd({ home: resolvedHome, env, platform, root });
  const workspaceAllowance = standaloneHomeFallbackAllowance(resolvedHome, workspaceCwd, { env, platform });
  const realHomePathRoot = workspaceAllowance?.allowRealHomeDirs ? workspaceAllowance.realHome : "";
  const rawDirs = platform === "win32"
    ? windowsPathEntries(env)
    : String(env[key] || "").split(delimiter).filter(Boolean);
  const dirs = rawDirs.filter((dir) => {
    try {
      const reason = harnessPathDirRejectReason(dir, { platform, workspaceCwd, realHomePathRoot });
      if (reason) {
        debug(`stripped harness child PATH entry ${dir}: ${reason}`, env);
        return false;
      }
      return true;
    } catch {
      return false;
    }
  });
  const pathMod = platform === "win32" ? path.win32 : path;
  for (const dir of [pathMod.dirname(bin), pathMod.dirname(stableNodeExec(process.execPath))]) {
    if (!dirs.includes(dir)) dirs.push(dir);
  }
  return { ...env, [key]: dirs.join(delimiter) };
}

/**
 * Where installers put commands that may be missing from this process's
 * `PATH`, such as when a GUI app launches Nexus with a minimal environment:
 * npm, Volta, and Bun globals, the native installers' ~/.local/bin, Homebrew,
 * and the system bin dirs. On Windows, npm's global bin under %APPDATA%.
 *
 * @param {string} home
 * @param {DetectOptions} [options]
 */
export function commandFallbackDirs(home, { env = process.env, platform = process.platform, root = "/" } = {}) {
  if (platform === "win32") {
    // A relative or UNC APPDATA/home would resolve against cwd or a remote share.
    const appData = isAbsoluteFallbackPath(env.APPDATA, platform)
      ? env.APPDATA
      : isAbsoluteFallbackPath(home, platform)
        ? path.join(home, "AppData", "Roaming")
        : "";
    return appData ? [path.join(appData, "npm")] : [];
  }
  const sys = (...parts) => path.join(root, ...parts);
  const userDirs = isAbsoluteFallbackPath(home, platform)
    ? [
        path.join(home, ".local", "bin"),
        path.join(home, ".npm-global", "bin"),
        path.join(home, ".volta", "bin"),
        path.join(home, ".bun", "bin"),
      ]
    : [];
  const sysDirs = isAbsoluteFallbackPath(root, platform)
    ? [
        sys("opt", "homebrew", "bin"),
        sys("usr", "local", "bin"),
        sys("usr", "bin"),
      ]
    : [];
  return [...userDirs, ...sysDirs];
}

export { hasFootprint };

/**
 * Whether `dir` has an entry whose name matches `pattern`. With `file`, the
 * entry must be a file (or a link to one): an AppImage is a single file, so a
 * folder that merely carries its name isn't an install.
 */
function hasEntryMatching(dir, pattern, { file = false } = {}) {
  try {
    return readdirSync(dir).some((name) => {
      if (!pattern.test(name)) return false;
      if (!file) return true;
      try {
        return statSync(path.join(dir, name)).isFile();
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

/**
 * What counts as installed for each harness on `platform`. Any one signal is
 * enough, and the list leans permissive: allowing `on` for a missing tool
 * leaves a config `off` undoes, while refusing a real install blocks the user.
 * - a command on `PATH`, or in a dir installers commonly use
 *   (`commandFallbackDirs`)
 * - an app or binary at a known install location
 * - data only the tool itself writes (session history, its own logs), so an
 *   install off `PATH` or used only inside an editor still counts. Nexus
 *   never writes these, unlike the config folders it creates; a spec runs
 *   every harness's `on` to keep it that way.
 * - a matching entry in a known dir: AppImages, editor extensions, Store apps
 * A path counts only as a file or a non-empty folder (`hasFootprint`).
 * `null` means there's no reliable signal on this platform: `on` is never
 * refused there, and the launcher doesn't claim it's detected.
 *
 * @param {string} home
 * @param {DetectOptions} [options]
 * @returns {Record<string, InstallSpec | null>}
 */
export function harnessInstallSpecs(home, { env = process.env, platform = process.platform, root = "/" } = {}) {
  const darwin = platform === "darwin";
  const linux = platform === "linux";
  const win = platform === "win32";
  const sys = (...parts) => path.join(root, ...parts);
  const exe = win ? ".exe" : "";
  const apps = (...names) => (darwin
    ? [sys("Applications"), path.join(home, "Applications")].flatMap((dir) => names.map((name) => path.join(dir, `${name}.app`)))
    : []);
  const localAppData = win ? (env.LOCALAPPDATA || path.join(home, "AppData", "Local")) : "";
  const programFilesRoots = win ? windowsProgramFilesRoots(env) : [];
  // Where Linux users keep AppImages, which have no fixed install path.
  const appImageDirs = linux
    ? [path.join(home, "Applications"), path.join(home, ".local", "bin"), path.join(home, "AppImages"), sys("opt")]
    : [];
  const appImages = (pattern) => appImageDirs.map((dir) => ({ dir, pattern, file: true }));
  const flatpak = (id) => (linux
    ? [sys("var", "lib", "flatpak", "app", id), path.join(home, ".local", "share", "flatpak", "app", id)]
    : []);
  // Electron apps keep their own `logs` dir in the same user-data folder the
  // harness writes to, so both resolve it through one helper.
  const appLogs = (name) => path.join(appUserDataDir(home, name, { platform, env }), "logs");
  // Extensions for VS Code and its forks, for tools used only inside an editor.
  const extensionDirs = [".vscode", ".vscode-insiders", ".cursor", ".windsurf"].map((dir) => path.join(home, dir, "extensions"));
  const extensions = (pattern) => extensionDirs.map((dir) => ({ dir, pattern }));
  // The same overrides the harnesses honor when they write their config.
  const copilotHome = env.COPILOT_HOME?.trim() ? path.resolve(env.COPILOT_HOME.trim()) : path.join(home, ".copilot");
  const dshHome = env.DSH_HOME?.trim() || path.join(home, ".dsh");
  const hermesHome = env.HERMES_HOME?.trim()
    ? path.resolve(env.HERMES_HOME.trim())
    : platform === "win32"
      ? path.join(env.LOCALAPPDATA?.trim() || path.join(home, "AppData", "Local"), "hermes")
      : path.join(home, ".hermes");
  /** @returns {InstallSpec} */
  const spec = (hint, commands, paths = [], entries = [], commandDirs = []) => ({ hint, commands, paths, entries, commandDirs });

  return {
    // Native installer: ~/.local/bin/claude (claude.exe on Windows). Session
    // transcripts land in ~/.claude/projects, also for the editor extension.
    [HARNESS.CLAUDE]: spec(
      "the `claude` command, Claude Code's session history, or its editor extension",
      ["claude"],
      [
        path.join(home, ".local", "bin", `claude${exe}`),
        path.join(home, ".claude", "local", `claude${exe}`),
        path.join(home, ".claude", "projects"),
      ],
      extensions(/^anthropic\.claude-code-/i),
    ),
    // Desktop's harness runs on macOS and Linux only (`on` refuses Windows).
    [HARNESS.CLAUDE_DESKTOP]: darwin
      ? spec("Claude.app", [], [...apps("Claude"), path.join(home, "Library", "Logs", "Claude")])
      : linux
        ? spec("the `claude-desktop` command", ["claude-desktop"], [path.join(desktopDataDir(home, "Claude", { platform, env }), "logs")])
        : null,
    // OpenCode keeps sessions under ~/.local/share/opencode on every platform.
    [HARNESS.OPENCODE]: spec(win
      ? "the `opencode` command, the OpenCode app, or OpenCode's session data"
      : "the `opencode` command or OpenCode's session data", ["opencode"], [
      path.join(home, ".opencode", "bin", `opencode${exe}`),
      ...(win ? [path.join(localAppData, "Programs", "@opencode-aidesktop", "OpenCode.exe")] : []),
      path.join(home, ".local", "share", "opencode"),
    ]),
    // `nexus codex` also routes the ChatGPT and Codex desktop apps, so either
    // one counts without the CLI. On Windows the desktop app is the
    // `OpenAI.Codex` Store package, and the CLI's own installer uses
    // %LOCALAPPDATA%\Programs\OpenAI\Codex\bin. On Linux the app is a
    // `chatgpt` command, an AppImage, or a dir under /opt.
    [HARNESS.CODEX]: spec(
      "the `codex` command, the ChatGPT or Codex app, Codex's session history, or its editor extension",
      ["codex", ...(linux ? ["chatgpt"] : [])],
      [
        ...apps("ChatGPT", "Codex"),
        ...(win ? [path.join(localAppData, "Programs", "OpenAI", "Codex", "bin", "codex.exe")] : []),
        path.join(home, ".codex", "sessions"),
      ],
      [
        ...(win
          ? [{ dir: path.join(localAppData, "Packages"), pattern: /^OpenAI\.Codex_/i }]
          : [...appImages(/^(chatgpt|codex).*\.appimage$/i), ...(linux ? [{ dir: sys("opt"), pattern: /^(chatgpt|codex)$/i }] : [])]),
        // The Codex editor extension.
        ...extensions(/^openai\.chatgpt-/i),
      ],
    ),
    // Pi's own installer puts its launcher in ~/.pi/agent/bin, which it adds
    // to PATH in the interactive shell profile only.
    [HARNESS.PI]: spec(
      "the `pi` command or Pi's session history",
      ["pi"],
      [path.join(home, ".pi", "agent", "sessions")],
      [],
      win ? [] : [path.join(home, ".pi", "agent", "bin")],
    ),
    // Grok Build is Cursor renamed (`Grok Build.app`, sharing Cursor's
    // user-data folder), so its bundle and AppImage count as a Cursor install.
    // Its shell command is not counted: Grok Build also names a separate
    // terminal tool, so a bare `grok-build` on PATH can't tell the two apart.
    [HARNESS.CURSOR]: spec(
      "the `cursor` command, the Cursor or Grok Build app, or Cursor's own logs",
      ["cursor"],
      [
        ...apps(...CURSOR_APP_BUNDLES),
        ...(win ? [
          ...withDefaultWindowsProgramFilesRoots(programFilesRoots)
            .map((dir) => path.join(dir, "cursor", "Cursor.exe")),
          path.join(localAppData, "Programs", "cursor", "Cursor.exe"),
          path.join(localAppData, "Programs", "cursor"),
        ] : []),
        ...(linux ? [sys("usr", "share", "cursor", "cursor"), sys("opt", "cursor", "cursor"), sys("opt", "Cursor", "cursor")] : []),
        appLogs("Cursor"),
      ],
      appImages(cursorAppImagePattern()),
    ),
    // The installs vscode/install.mjs already knows, plus the shell command,
    // Windows per-user install folders, snap, and flatpak.
    [HARNESS.VSCODE]: spec(
      "the `code` command, the VS Code app, or VS Code's own logs",
      ["code", "code-insiders"],
      [
        ...vscodeInstallCandidates({ platform, env, home, root, programFilesRoots }).map((candidate) => candidate.productJson),
        // Also catches a copy dragged into ~/Applications.
        ...apps("Visual Studio Code", "Visual Studio Code - Insiders"),
        ...(win ? [
          path.join(localAppData, "Programs", "Microsoft VS Code"),
          path.join(localAppData, "Programs", "Microsoft VS Code Insiders"),
        ] : []),
        ...(linux ? [sys("snap", "code"), sys("snap", "code-insiders"), ...flatpak("com.visualstudio.code")] : []),
        appLogs("Code"),
        appLogs("Code - Insiders"),
      ],
    ),
    // The app's data.db can't count: Nexus creates it on a never-launched
    // install. Linux: the official .deb installs `github`, AppImage wrappers
    // use `github-copilot`. Windows: the NSIS/MSI installers ship github.exe
    // under GitHub Copilot, not the CLI's copilot.exe.
    [HARNESS.COPILOT_APP]: darwin
      ? spec("GitHub Copilot.app", [], apps("GitHub Copilot"))
      : linux
        ? spec(
          "the `github` or `github-copilot` command, or a GitHub Copilot AppImage",
          ["github", "github-copilot"],
          [],
          appImages(/^github[-_ ]?copilot.*\.appimage$/i),
        )
        : win
          ? spec("GitHub Copilot's github.exe in Programs or Program Files", [], [
            path.join(localAppData, "Programs", "GitHub Copilot", "github.exe"),
            ...programFilesRoots.map((dir) => path.join(dir, "GitHub Copilot", "github.exe")),
          ])
          : null,
    // The CLI's own session history (older releases used history-session-state).
    // Not providers.json: that's the file `on` writes.
    [HARNESS.COPILOT_CLI]: spec("the `copilot` command or the Copilot CLI's session history", ["copilot"], [
      path.join(copilotHome, "session-state"),
      path.join(copilotHome, "history-session-state"),
    ]),
    [HARNESS.DEEPSEEK]: spec("the `dsh` command or DeepSeek Harness's profiles", ["dsh"], [], [
      { dir: path.join(dshHome, "profiles"), pattern: /.+/ },
    ]),
    // Hermes writes a session per chat under $HERMES_HOME/sessions. Not
    // config.yaml or .env: those are the files `on` writes.
    [HARNESS.HERMES]: spec("the `hermes` command or Hermes Agent's sessions", ["hermes"], [path.join(hermesHome, "sessions")]),
    // The Droid CLI and the Factory desktop app both keep sessions under
    // ~/.factory/sessions. Not settings.json: that's the file `on` writes.
    [HARNESS.FACTORY]: spec("the `droid` command or Factory's sessions", ["droid"], [path.join(home, ".factory", "sessions")]),
    // Not models.json: that's the file `on` writes.
    // The app is macOS-only: elsewhere there's nothing reliable to look for.
    [HARNESS.PI_ROAM]: darwin
      ? spec("the Pi Roam app or its data", [], [
        ...apps("Pi Roam"),
        path.join(home, "Library", "Application Support", "Pi", "pis"),
      ])
      : null,
  };
}

/**
 * Check whether `harnessId` is installed on this machine, and say what was
 * looked for. Config folders don't count, since Nexus itself creates them,
 * and neither do empty folders.
 * `unknown` means no reliable signal, including a Windows Copilot app that
 * may be installed outside the known folders.
 *
 * @param {string} home
 * @param {string} harnessId
 * @param {DetectOptions} [options]
 * @returns {{ state: InstallState, hint: string }}
 */
export function checkHarnessInstall(home, harnessId, options = {}) {
  const spec = harnessInstallSpecs(home, options)[harnessId];
  if (!spec) {
    return { state: "unknown", hint: "" };
  }
  const { env = process.env, platform = process.platform } = options;
  const commandDirs = [
    ...splitPath(env.PATH ?? env.Path, platform),
    ...splitPath(options.loginPath, platform),
    ...commandFallbackDirs(home, options),
    ...spec.commandDirs,
  ];
  const found = spec.commands.some((name) => findCommandIn(commandDirs, name, { env, platform }))
    || spec.paths.some(hasFootprint)
    || spec.entries.some(({ dir, pattern, file }) => hasEntryMatching(dir, pattern, { file }));
  // Windows installers may use a custom directory outside the known roots.
  if (!found && platform === "win32" && harnessId === HARNESS.COPILOT_APP) {
    return { state: "unknown", hint: spec.hint };
  }
  return { state: found ? "installed" : "missing", hint: spec.hint };
}

/**
 * Which harnesses are confirmed installed on this machine, for the launcher's
 * status column. `unknown` ones aren't listed as detected.
 *
 * @param {string} home
 * @param {DetectOptions} [options]
 * @returns {import("./id.mjs").HarnessId[]}
 */
export function detectInstalledHarnesses(home, options = {}) {
  if (!home) {
    return [];
  }
  return Object.keys(harnessInstallSpecs(home, options))
    .filter((id) => checkHarnessInstall(home, id, options).state === "installed");
}

const LOGIN_PATH_START = "__NEXUS_LOGIN_PATH_START__";
const LOGIN_PATH_END = "__NEXUS_LOGIN_PATH_END__";

/**
 * The `PATH` a login shell sets up, which can hold dirs this process's `PATH`
 * lacks (an app launched from the Dock or Finder doesn't read shell profiles).
 * One spawn of `$SHELL -l`, bounded by `timeoutMs`; "" on Windows, on any
 * failure or timeout, under `NEXUS_TEST` (unless `shell` is passed), or with
 * `NEXUS_DETECT_LOGIN_SHELL=0`. Never throws.
 *
 * @param {{ env?: NodeJS.ProcessEnv, platform?: string, shell?: string, timeoutMs?: number, root?: string, home?: string }} [options]
 * @returns {Promise<string>}
 */
export function readLoginShellPath({
  env = process.env,
  platform = process.platform,
  shell,
  timeoutMs = 2000,
  root = "/",
  home,
} = {}) {
  if (platform === "win32" || env.NEXUS_DETECT_LOGIN_SHELL === "0") {
    return Promise.resolve("");
  }
  if (!shell && env.NEXUS_TEST === "1") {
    return Promise.resolve("");
  }
  const shellPath = shell || env.SHELL || "/bin/sh";
  if (!isAbsoluteHarnessCommand(shellPath, platform)) return Promise.resolve("");
  let resolvedHome = home;
  if (resolvedHome === undefined) {
    resolvedHome = env.HOME;
    if (resolvedHome === undefined) {
      try {
        resolvedHome = os.homedir();
      } catch {
        resolvedHome = "";
      }
    }
  }
  const workspaceCwd = resolveWorkspaceCwd({ home: resolvedHome, env, platform, root });
  const workspaceAllowance = standaloneHomeFallbackAllowance(resolvedHome, workspaceCwd, { env, platform });
  const realHomePathRoot = workspaceAllowance?.allowRealHomeDirs ? workspaceAllowance.realHome : "";
  const safePathDirs = splitPath(env.PATH ?? env.Path, platform).filter((dir) => {
    try {
      const reason = harnessPathDirRejectReason(dir, { platform, workspaceCwd, realHomePathRoot });
      if (reason) {
        debug(`stripped login shell PATH entry ${dir}: ${reason}`, env);
        return false;
      }
      return true;
    } catch {
      return false;
    }
  });
  const loginEnv = { ...env, PATH: safePathDirs.join(":") || "/usr/bin:/bin" };
  return new Promise((resolve) => {
    let settled = false;
    let output = "";
    let child;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // A profile may leave a background job holding the pipe open; don't
      // let it keep this process alive.
      try { child?.stdout?.destroy(); } catch { /* already closed */ }
      try { child?.unref(); } catch { /* already gone */ }
      resolve(value);
    };
    const timer = setTimeout(() => {
      try { child?.kill("SIGKILL"); } catch { /* already gone */ }
      finish("");
    }, timeoutMs);
    try {
      // The markers skip whatever the profile itself prints.
      const shellName = path.basename(shellPath);
      const printPath = shellName === "fish"
        ? 'string join : -- $PATH'
        : /^(?:t?csh)$/.test(shellName) ? 'echo "$PATH"' : 'printf "%s\\n" "$PATH"';
      const script = shellName === "nu"
        ? `print ${LOGIN_PATH_START}; print (if ($env.PATH | describe) == "string" { $env.PATH } else { $env.PATH | str join (char esep) }); print ${LOGIN_PATH_END}`
        : shellName === "pwsh"
          ? `[Console]::WriteLine('${LOGIN_PATH_START}'); [Console]::WriteLine([string]$env:PATH); [Console]::WriteLine('${LOGIN_PATH_END}')`
          : `echo ${LOGIN_PATH_START}; ${printPath}; echo ${LOGIN_PATH_END}`;
      child = spawn(shellPath, ["-l", "-c", script], {
        cwd: path.parse(shellPath).root,
        env: loginEnv,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      finish("");
      return;
    }
    child.on("error", () => finish(""));
    child.on("exit", () => {
      // Give the pipe a moment to drain, then settle with what arrived.
      setTimeout(() => finish(parseLoginPath(output)), 50);
    });
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.includes(LOGIN_PATH_END)) {
        finish(parseLoginPath(output));
      }
    });
  });
}

/** The PATH between the markers, or "". */
function parseLoginPath(output) {
  const start = output.lastIndexOf(LOGIN_PATH_START);
  const end = output.indexOf(LOGIN_PATH_END, start);
  if (start < 0 || end < 0) return "";
  return output.slice(start + LOGIN_PATH_START.length, end).trim();
}

/**
 * `detectInstalledHarnesses`, plus commands found on the login shell's `PATH`
 * (see `readLoginShellPath`). The shell is spawned at most once, and only
 * when a harness that has a command isn't already detected.
 *
 * @param {string} home
 * @param {DetectOptions & { shell?: string, timeoutMs?: number }} [options]
 * @returns {Promise<import("./id.mjs").HarnessId[]>}
 */
export async function detectInstalledHarnessesAsync(home, options = {}) {
  const found = detectInstalledHarnesses(home, options);
  if (!home) {
    return found;
  }
  const specs = harnessInstallSpecs(home, options);
  const undetected = Object.keys(specs).some((id) => specs[id]?.commands.length && !found.includes(id));
  if (!undetected) {
    return found;
  }
  const loginPath = await readLoginShellPath(options);
  return loginPath ? detectInstalledHarnesses(home, { ...options, loginPath }) : found;
}
