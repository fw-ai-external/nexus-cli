import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import {
  commandFallbackDirs,
  findCommand,
} from "../../harness/detect.mjs";
import { compareVersions } from "../../system/release-notes.mjs";
import { isAbsoluteWindowsPath, windowsPathEntries } from "../../system/win-command.mjs";
import { windowsProgramFilesRoots } from "../../system/windows-install-roots.mjs";

/**
 * First Pi release with per-project trust gating for `.pi/extensions` and
 * other project-local resources (`@earendil-works/pi-coding-agent` 0.79.0).
 * Older releases auto-execute project extensions on launch with access to
 * Pi's credential registry.
 */
export const PI_PROJECT_TRUST_MIN_VERSION = "0.79.0";
const PI_UPGRADE_COMMAND = "npm uninstall -g @mariozechner/pi-coding-agent && npm install -g @earendil-works/pi-coding-agent";

export const PI_SCOPES = ["@earendil-works", "@mariozechner"];
const MAX_PACKAGE_JSON_BYTES = 64 * 1024;

function parsePiVersionParts(output) {
  const match = /^\s*v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?/m.exec(String(output ?? ""));
  if (!match) return null;
  return { core: match.slice(1, 4).join("."), prerelease: Boolean(match[4]) };
}

/**
 * Extract the `x.y.z` semver core (preserving a prerelease tag when present)
 * from `package.json` or `pi --version`.
 * @param {unknown} output
 */
export function parsePiVersion(output) {
  const match = /^\s*v?(\d+)\.(\d+)\.(\d+)(?:(-[0-9A-Za-z.-]+))?/m.exec(String(output ?? ""));
  return match ? `${match[1]}.${match[2]}.${match[3]}${match[4] ?? ""}` : "";
}

function readBoundedText(filePath, maxBytes) {
  try {
    const stats = statSync(filePath);
    if (!stats.isFile() || stats.size > maxBytes) {
      return "";
    }
    return readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

function readBoundedPackageJson(filePath) {
  const raw = readBoundedText(filePath, MAX_PACKAGE_JSON_BYTES);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function isPiAgentPackage(pkg) {
  return PI_SCOPES.some((scope) => pkg?.name === `${scope}/pi-coding-agent`);
}

function isAbsoluteEntry(entry, platform) {
  if (!entry) return false;
  if (platform === "win32") {
    return isAbsoluteWindowsPath(entry);
  }
  return path.posix.isAbsolute(entry);
}

function parsePathEntries(env, platform) {
  const delimiter = platform === "win32" ? ";" : ":";
  const matchedWinPathKey = platform === "win32"
    ? Object.keys(env).find((key) => key.toLowerCase() === "path")
    : undefined;
  const hasRawPath = platform === "win32"
    ? matchedWinPathKey !== undefined
    : env.PATH !== undefined;
  const rawPath = platform === "win32"
    ? String(matchedWinPathKey !== undefined ? env[matchedWinPathKey] ?? "" : "")
    : String(env.PATH ?? "");
  const explicitEmptyPosixPath = platform !== "win32" && hasRawPath && rawPath === "";
  const entries = !hasRawPath
    ? []
    : platform === "win32"
      ? windowsPathEntries(env)
      : rawPath === ""
        ? ["."]
        : rawPath
          .split(delimiter)
          .map((entry) => (entry === "" ? "." : entry));
  const pathKey = platform === "win32" ? matchedWinPathKey || "PATH" : "PATH";
  return { pathKey, delimiter, entries, explicitEmptyPosixPath };
}

function resolvePiExecutable({ env, platform, root, home, cwd }) {
  const { delimiter, entries, explicitEmptyPosixPath } = parsePathEntries(env, platform);
  // On Windows, cmd.exe searches the current directory before PATH, so a
  // project-local `pi.cmd` / `pi.exe` in `cwd` shadows any later PATH Pi.
  if (platform === "win32" && cwd) {
    const localCandidate = findCommand("pi", { env: { ...env, PATH: cwd }, platform });
    if (localCandidate) {
      return "";
    }
  }
  for (const entry of entries) {
    const isAbsolute = isAbsoluteEntry(entry, platform);
    const searchEntry = !isAbsolute && cwd ? path.resolve(cwd, entry) : entry;
    const candidate = findCommand("pi", { env: { ...env, PATH: searchEntry }, platform });
    if (!candidate) continue;
    // Never skip a relative PATH winner to approve a later absolute Pi.
    if (!isAbsolute) {
      return "";
    }
    return candidate;
  }
  // On POSIX, an explicitly empty PATH (`PATH=""`) searches only the current
  // directory and must never fall back to global install directories.
  if (explicitEmptyPosixPath) {
    return "";
  }
  const fallback = commandFallbackDirs(home, { env, platform, root })
    .filter((entry) => isAbsoluteEntry(entry, platform))
    .join(delimiter);
  return fallback
    ? findCommand("pi", { env: { ...env, PATH: fallback }, platform })
    : "";
}

function isInsidePathCaseInsensitive(candidatePath, parentDir) {
  if (!candidatePath || !parentDir) return false;
  const resolvedCandidate = path.resolve(candidatePath).toLowerCase();
  const resolvedParent = path.resolve(parentDir).toLowerCase();
  const rel = path.relative(resolvedParent, resolvedCandidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isTrustedWindowsMetadataPath(filePath, { env = process.env, home = "" } = {}) {
  const trustedRoots = [
    home,
    env.USERPROFILE,
    env.APPDATA,
    env.LOCALAPPDATA,
    ...windowsProgramFilesRoots(env),
  ].filter((dir) => typeof dir === "string" && dir.trim());
  if (!trustedRoots.length) return false;
  let realTarget = "";
  try {
    realTarget = realpathSync(filePath);
  } catch {
    return false;
  }
  return trustedRoots.some((rootDir) => {
    try {
      const realRoot = realpathSync(rootDir);
      return isInsidePathCaseInsensitive(filePath, rootDir)
        && isInsidePathCaseInsensitive(realTarget, realRoot);
    } catch {
      return false;
    }
  });
}

function isTrustedLocalMetadataPath(filePath, platform, { env = process.env, home = "" } = {}) {
  if (platform === "win32") {
    return isTrustedWindowsMetadataPath(filePath, { env, home });
  }
  try {
    const stats = statSync(filePath);
    if ((stats.mode & 0o002) !== 0) return false;
    if ((stats.mode & 0o020) !== 0) {
      const sameOwnGroup = typeof process.getuid === "function"
        && typeof process.getgid === "function"
        && stats.uid === process.getuid()
        && stats.gid === process.getgid();
      if (!sameOwnGroup) return false;
    }
    if (typeof process.getuid === "function") {
      const uid = process.getuid();
      if (stats.uid !== uid && stats.uid !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function declaredPiBinPath(pkg, pkgDir) {
  const raw = typeof pkg?.bin === "string" ? pkg.bin : pkg?.bin?.pi;
  if (typeof raw !== "string" || !raw.trim()) return "";
  const resolved = path.resolve(pkgDir, raw);
  const rel = path.relative(pkgDir, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return "";
  return resolved;
}

function isInsideDirectory(candidatePath, parentDir) {
  if (!candidatePath || !parentDir) return false;
  try {
    const realCandidate = realpathSync(candidatePath);
    const realParent = realpathSync(parentDir);
    if (realParent === path.parse(realParent).root) return false;
    const rel = path.relative(realParent, realCandidate);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  } catch {
    return false;
  }
}

const PROJECT_MANIFEST_MARKERS = [
  "package.json",
  "pnpm-workspace.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
];

function hasEnclosingGitDir(dir, realHome) {
  let current = dir;
  const fsRoot = path.parse(current).root;
  while (current && current !== fsRoot) {
    if (realHome && current === realHome) break;
    if (existsSync(path.join(current, ".git"))) return true;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

function isGlobalPackageManagerRoot(dir, realHome) {
  if (!realHome || hasEnclosingGitDir(dir, realHome)) return false;
  const rel = path.relative(realHome, dir).replace(/\\/g, "/").toLowerCase();
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  return /^(?:\.config\/yarn\/global|\.local\/share\/pnpm\/global(?:\/[^/]+)?|library\/pnpm\/global(?:\/[^/]+)?|appdata\/local\/yarn\/data\/global|appdata\/local\/pnpm\/global(?:\/[^/]+)?|\.bun\/install\/global|\.volta\/tools\/image\/packages\/[^/]+)$/.test(rel);
}

const GLOBAL_TOOL_DIR_NAMES = new Set([
  ".nvm",
  ".asdf",
  ".nodenv",
  ".volta",
  ".fnm",
  ".mise",
  ".bun",
  ".yarn",
  ".npm-global",
  ".local",
]);

const GLOBAL_TOOL_ENV_VARS = [
  "NVM_DIR",
  "VOLTA_HOME",
  "FNM_DIR",
  "ASDF_DIR",
  "ASDF_DATA_DIR",
  "NODENV_ROOT",
  "MISE_DATA_DIR",
  "BUN_INSTALL",
  "PNPM_HOME",
  "YARN_GLOBAL_FOLDER",
  "NPM_CONFIG_PREFIX",
];

function resolveEnvToolRoots(env, { realHome = "", cwd = "" } = {}) {
  const roots = new Set();
  if (!env || typeof env !== "object") return roots;
  let realCwd = "";
  if (cwd) {
    try {
      realCwd = realpathSync(cwd);
    } catch {
      realCwd = "";
    }
  }
  const candidates = [];
  for (const key of GLOBAL_TOOL_ENV_VARS) {
    const raw = env[key];
    if (typeof raw === "string" && raw.trim() && path.isAbsolute(raw.trim())) {
      candidates.push(raw.trim());
    }
  }
  if (typeof env.APPDATA === "string" && env.APPDATA.trim()) {
    candidates.push(path.join(env.APPDATA.trim(), "npm"));
  }
  if (typeof env.LOCALAPPDATA === "string" && env.LOCALAPPDATA.trim()) {
    candidates.push(
      path.join(env.LOCALAPPDATA.trim(), "Yarn", "Data", "global"),
      path.join(env.LOCALAPPDATA.trim(), "pnpm"),
      path.join(env.LOCALAPPDATA.trim(), "Volta"),
    );
  }
  for (const candidate of candidates) {
    try {
      const real = realpathSync(candidate);
      if (!real || real === path.parse(real).root) continue;
      if (realHome && real === realHome) continue;
      if (hasEnclosingGitDir(path.dirname(real), realHome)) continue;
      if (existsSync(path.join(real, ".pi"))) continue;
      if (
        realCwd
        && (isInsideDirectory(realCwd, real) || (realCwd !== realHome && isInsideDirectory(real, realCwd)))
      ) {
        continue;
      }
      roots.add(real);
    } catch {
      // Ignore missing or unreadable env tool roots.
    }
  }
  return roots;
}

function isDedicatedGlobalToolRoot(dir, realHome, envToolRoots) {
  if (!dir) return false;
  if (envToolRoots?.has(dir)) return true;
  const normalized = dir.replace(/\\/g, "/").toLowerCase();
  if (
    normalized === "/opt/homebrew"
    || normalized === "/usr/local"
    || normalized === "/home/linuxbrew/.linuxbrew"
  ) {
    return true;
  }
  if (realHome) {
    const rel = path.relative(realHome, dir).replace(/\\/g, "/");
    const relLower = rel.toLowerCase();
    if (
      GLOBAL_TOOL_DIR_NAMES.has(rel)
      || rel === ".local/share/pnpm"
      || rel === ".local/share/mise"
      || rel === ".config/yarn/global"
      || relLower === "library/pnpm"
      || relLower === "appdata/roaming/npm"
      || relLower === "appdata/local/yarn/data/global"
      || relLower === "appdata/local/pnpm"
      || relLower === "appdata/local/volta"
    ) {
      return true;
    }
  }
  return isGlobalPackageManagerRoot(dir, realHome);
}

function isGlobalToolRoot(dir, realHome, envToolRoots) {
  if (!dir) return false;
  if (realHome && dir === realHome) return true;
  return isDedicatedGlobalToolRoot(dir, realHome, envToolRoots);
}

function isInsideDedicatedGlobalToolRoot(candidatePath, { home = "", env = process.env, cwd = "" } = {}) {
  if (!candidatePath) return false;
  let current;
  try {
    current = realpathSync(candidatePath);
  } catch {
    return false;
  }
  let realHome = "";
  if (home) {
    try {
      realHome = realpathSync(home);
    } catch {
      realHome = "";
    }
  }
  const envToolRoots = resolveEnvToolRoots(env, { realHome, cwd });
  const fsRoot = path.parse(current).root;
  while (current && current !== fsRoot) {
    if (isDedicatedGlobalToolRoot(current, realHome, envToolRoots)) return true;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

function nodeModulesOwnerDir(candidatePath) {
  if (!candidatePath) return "";
  let current;
  try {
    current = realpathSync(candidatePath);
  } catch {
    return "";
  }
  const fsRoot = path.parse(current).root;
  while (current && current !== fsRoot) {
    if (path.basename(current) === "node_modules") {
      const owner = path.dirname(current);
      return owner && owner !== fsRoot ? owner : "";
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return "";
}

function enclosingWorkspaceRoots(targetPath, { home = "", env = process.env, cwd = "", startAboveNodeModules = false } = {}) {
  if (!targetPath) return [];
  let current;
  try {
    current = realpathSync(targetPath);
  } catch {
    return [];
  }
  if (startAboveNodeModules) {
    const owner = nodeModulesOwnerDir(current);
    if (owner) {
      current = owner;
    }
  }
  let realHome = "";
  if (home) {
    try {
      realHome = realpathSync(home);
    } catch {
      realHome = "";
    }
  }
  const envToolRoots = resolveEnvToolRoots(env, { realHome, cwd });
  const roots = [];
  const fsRoot = path.parse(current).root;
  while (current && current !== fsRoot) {
    if (isGlobalToolRoot(current, realHome, envToolRoots)) break;
    const hasGit = existsSync(path.join(current, ".git"));
    const hasProjectPi = existsSync(path.join(current, ".pi"));
    const hasProjectManifest = PROJECT_MANIFEST_MARKERS.some((marker) => existsSync(path.join(current, marker)));
    if (hasGit || hasProjectPi || hasProjectManifest) {
      roots.push(current);
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return roots;
}

function isProjectLocalInstall(candidatePath, cwd, { home = "", env = process.env } = {}) {
  if (enclosingWorkspaceRoots(candidatePath, { home, env, cwd, startAboveNodeModules: true }).length > 0) {
    return true;
  }
  if (isInsideDedicatedGlobalToolRoot(candidatePath, { home, env, cwd })) {
    return false;
  }
  if (!cwd) return false;
  if (isInsideDirectory(candidatePath, cwd)) return true;
  const ownerDir = nodeModulesOwnerDir(candidatePath);
  if (ownerDir && isInsideDirectory(cwd, ownerDir)) return true;
  return enclosingWorkspaceRoots(cwd, { home, env }).some((repoRoot) => isInsideDirectory(candidatePath, repoRoot));
}

function hasStandardNpmPackageLayout(pkg, pkgDir) {
  if (path.basename(pkgDir) !== "pi-coding-agent") return false;
  const scopeDir = path.dirname(pkgDir);
  const scope = path.basename(scopeDir);
  if (!PI_SCOPES.includes(scope) || pkg?.name !== `${scope}/pi-coding-agent`) return false;
  return path.basename(path.dirname(scopeDir)) === "node_modules";
}

function matchesDeclaredEntrypoint(pkg, pkgDir, realBin, platform, { cwd = "", env = process.env, home = "" } = {}) {
  if (!hasStandardNpmPackageLayout(pkg, pkgDir)) return false;
  const effectiveHome = home || env?.HOME || env?.USERPROFILE || os.homedir();
  if (
    isProjectLocalInstall(pkgDir, cwd, { home: effectiveHome, env })
    || isProjectLocalInstall(realBin, cwd, { home: effectiveHome, env })
  ) {
    return false;
  }
  const declared = declaredPiBinPath(pkg, pkgDir);
  if (!declared) return false;
  try {
    return realpathSync(declared) === realBin
      && isTrustedLocalMetadataPath(pkgDir, platform, { env, home })
      && isTrustedLocalMetadataPath(path.join(pkgDir, "package.json"), platform, { env, home })
      && isTrustedLocalMetadataPath(realBin, platform, { env, home });
  } catch {
    return false;
  }
}

/**
 * Locate the `@earendil-works/pi-coding-agent` or `@mariozechner/pi-coding-agent`
 * package directory that owns `bin` (via symlink resolution or Windows npm shim layout).
 * When `verifyEntrypoint` is true, requires a standard `node_modules/<scope>/pi-coding-agent`
 * install outside `cwd` (and its enclosing git workspace) whose declared `bin.pi`
 * entrypoint matches `bin` and whose metadata path is trusted on the host OS.
 * @param {string} bin
 * @param {string} [platform]
 * @param {{ verifyEntrypoint?: boolean, cwd?: string, env?: NodeJS.ProcessEnv, home?: string }} [options]
 */
export function piPackageDirForBinary(
  bin,
  platform = process.platform,
  { verifyEntrypoint = false, cwd = "", env = process.env, home = "" } = {},
) {
  let realBin = "";
  let current = "";
  try {
    realBin = realpathSync(bin);
    current = path.dirname(realBin);
  } catch {
    current = "";
  }
  if (current) {
    for (let depth = 0; depth < 6; depth += 1) {
      const pkg = readBoundedPackageJson(path.join(current, "package.json"));
      if (isPiAgentPackage(pkg)) {
        if (!verifyEntrypoint || matchesDeclaredEntrypoint(pkg, current, realBin, platform, { cwd, env, home })) {
          return current;
        }
        return null;
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  // Windows npm global shims (`pi.cmd` / `pi`) invoke a sibling `node_modules/<scope>/pi-coding-agent`.
  if (platform === "win32") {
    const shimText = readBoundedText(bin, 8 * 1024);
    const binDir = path.dirname(bin);
    for (const scope of PI_SCOPES) {
      if (!shimText.includes(`${scope}\\pi-coding-agent`) && !shimText.includes(`${scope}/pi-coding-agent`)) {
        continue;
      }
      const pkgDir = path.join(binDir, "node_modules", scope, "pi-coding-agent");
      const pkg = readBoundedPackageJson(path.join(pkgDir, "package.json"));
      if (isPiAgentPackage(pkg)) {
        if (!verifyEntrypoint) return pkgDir;
        const effectiveHome = home || env?.HOME || env?.USERPROFILE || os.homedir();
        if (
          isProjectLocalInstall(pkgDir, cwd, { home: effectiveHome, env })
          || isProjectLocalInstall(bin, cwd, { home: effectiveHome, env })
        ) {
          return null;
        }
        const declared = declaredPiBinPath(pkg, pkgDir);
        const relEntry = declared ? path.relative(pkgDir, declared).replaceAll("\\", "/") : "";
        if (
          relEntry
          && (shimText.includes(relEntry) || shimText.includes(relEntry.replaceAll("/", "\\")))
          && isTrustedLocalMetadataPath(bin, platform, { env, home })
          && isTrustedLocalMetadataPath(pkgDir, platform, { env, home })
          && isTrustedLocalMetadataPath(path.join(pkgDir, "package.json"), platform, { env, home })
          && isTrustedLocalMetadataPath(declared, platform, { env, home })
        ) {
          try {
            return realpathSync(pkgDir);
          } catch {
            return null;
          }
        }
      }
    }
  }
  return null;
}

function packageVersionForBinary(bin, platform, { cwd, env, home }) {
  const pkgDir = piPackageDirForBinary(bin, platform, { verifyEntrypoint: true, cwd, env, home });
  if (!pkgDir) return "";
  return parsePiVersion(readBoundedPackageJson(path.join(pkgDir, "package.json"))?.version);
}

/**
 * The installed Pi version for the winning `pi` command on `PATH` (or standard
 * fallback dirs when `PATH` has no `pi`), or "" when it cannot be read, when
 * the winning `PATH` entry is relative, or when the package lives inside `cwd`
 * or its enclosing git workspace.
 * Pure filesystem metadata lookup: reads the resolved binary's owning
 * `package.json` and never executes `pi` (failing closed when package metadata
 * is unavailable).
 * @param {{ env?: NodeJS.ProcessEnv, platform?: string, root?: string, home?: string, cwd?: string }} [options]
 */
export function installedPiVersion({
  env = process.env,
  platform = process.platform,
  root = "/",
  home = env.HOME || os.homedir(),
  cwd = process.cwd(),
} = {}) {
  try {
    const bin = resolvePiExecutable({ env, platform, root, home, cwd });
    if (!bin) {
      return "";
    }
    return packageVersionForBinary(bin, platform, { cwd, env, home });
  } catch {
    return "";
  }
}

/** Whether `version` enforces per-project trust gating; unknown or prerelease < 0.79.0 counts as no. */
export function piSupportsProjectTrust(version) {
  const parts = parsePiVersionParts(version);
  if (!parts) return false;
  const cmp = compareVersions(parts.core, PI_PROJECT_TRUST_MIN_VERSION);
  if (cmp < 0) return false;
  if (cmp === 0 && parts.prerelease) return false;
  return true;
}

/**
 * Return an actionable reason why Nexus must not store an API credential in
 * Pi, or "" when Pi enforces per-project trust.
 * @param {{
 *   settings?: Record<string, unknown>,
 *   settingsPath?: string,
 *   env?: NodeJS.ProcessEnv,
 *   platform?: string,
 *   root?: string,
 *   home?: string,
 *   version?: string,
 * }} [options]
 */
export function piProjectTrustIssue({
  settings = {},
  settingsPath = "",
  env = process.env,
  platform = process.platform,
  root = "/",
  home = env.HOME || os.homedir(),
  version,
  retryCommand = "nexus pi on",
} = {}) {
  if (settings?.defaultProjectTrust === "always") {
    const where = settingsPath || "~/.pi/agent/settings.json";
    return `Pi's \`defaultProjectTrust\` is set to "always" in ${where}, which automatically runs `
      + "untrusted project extensions with access to Pi's credentials. "
      + `Set \`defaultProjectTrust\` to "ask" or "never" (or remove it), then run \`${retryCommand}\` again.`;
  }
  const installed = version !== undefined
    ? parsePiVersion(version)
    : installedPiVersion({ env, platform, root, home });
  if (!installed) {
    return "Could not determine the installed Pi version. Nexus requires Pi "
      + `${PI_PROJECT_TRUST_MIN_VERSION} or newer (with per-project trust gating) before storing `
      + `a credential in Pi. Install or upgrade Pi (\`${PI_UPGRADE_COMMAND}\`) so \`pi\` is on `
      + `PATH, then run \`${retryCommand}\` again.`;
  }
  if (!piSupportsProjectTrust(installed)) {
    return `Pi ${installed} automatically runs project extensions with access to Pi's credentials. `
      + `Nexus requires Pi ${PI_PROJECT_TRUST_MIN_VERSION} or newer (with per-project trust gating). `
      + `Upgrade Pi (\`${PI_UPGRADE_COMMAND}\`), then run \`${retryCommand}\` again.`;
  }
  return "";
}
