import os from "node:os";
import path from "node:path";

/**
 * The single resolver for the user home directory (spec section 6.2).
 *
 * `--home` wins, then `HOME`, then — on win32 only — `USERPROFILE` and
 * `os.homedir()`. A value that is not absolute is rejected before any write,
 * keychain call, harness probe, or directory creation. Nothing here touches
 * the filesystem or the XDG variables.
 */

const HOME_NOT_SET_MESSAGE = "HOME is not set; pass --home or set HOME";

/**
 * Path operations for the platform under test, not the running process.
 * Unit tests pass "win32" on a POSIX host (and vice versa).
 * @param {NodeJS.Platform | string} platform
 */
function pathApi(platform) {
  return platform === "win32" ? path.win32 : path.posix;
}

/** @param {unknown} value */
function nonEmpty(value) {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Convert an MSYS `/c/x` or Cygwin `/cygdrive/c/x` path to `C:\x`.
 * Only win32 callers use this.
 * @param {string} value
 */
function toWindowsDrivePath(value) {
  const cygdrive = /^\/cygdrive\/([A-Za-z])(?=\/|$)([\s\S]*)$/.exec(value);
  const match = cygdrive ?? /^\/([A-Za-z])(?=\/|$)([\s\S]*)$/.exec(value);
  if (!match) {
    return value;
  }
  const drive = match[1].toUpperCase();
  const rest = match[2].replace(/\//g, "\\");
  return `${drive}:${rest || "\\"}`;
}

/**
 * Normalize a home path without touching the filesystem.
 *
 * Converts MSYS and Cygwin drive paths on win32, expands a leading `~`,
 * `~/`, or `~\` to `home` for the current user only (never `~otheruser`),
 * and normalizes separators. Relative paths are returned unchanged; the
 * caller checks absolute-ness.
 *
 * @param {string} value
 * @param {NodeJS.Platform | string} platform
 * @param {string} [home] resolved home used for `~` expansion
 * @returns {string}
 */
export function normalizeHomePath(value, platform, home = "") {
  let normalized = nonEmpty(value);
  if (!normalized) {
    return "";
  }
  if (platform === "win32") {
    normalized = toWindowsDrivePath(normalized);
  }
  const resolvedHome = nonEmpty(home);
  if (resolvedHome) {
    normalized = normalized.replace(/^~(?=$|[\\/])/, resolvedHome);
  }
  if (platform === "win32") {
    normalized = normalized.replace(/\//g, "\\");
  }
  return normalized;
}

/**
 * @param {string} value
 * @param {NodeJS.Platform | string} platform
 */
function invalidHomeMessage(value, platform) {
  const sources = platform === "win32" ? "HOME or USERPROFILE" : "HOME";
  return `Invalid home directory "${value}": it must be an absolute path. `
    + `Pass an absolute --home value, or set ${sources} to an absolute path.`;
}

/**
 * Resolve the home directory once.
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {{ home?: string }} [context] parsed CLI context (`--home`)
 * @param {NodeJS.Platform | string} [platform]
 * @returns {string} an absolute, resolved home path
 */
export function resolveHomeDir(env = {}, context = {}, platform = process.platform) {
  const environment = env ?? {};
  const win32 = platform === "win32";

  const explicit = nonEmpty(context?.home);
  const envHome = nonEmpty(environment.HOME);

  /** @type {string[]} */
  const candidates = [];
  if (explicit) {
    candidates.push(explicit);
  }
  if (envHome) {
    candidates.push(envHome);
  }

  let fallbackHome = envHome;
  if (win32) {
    const userProfile = nonEmpty(environment.USERPROFILE);
    if (userProfile) {
      candidates.push(userProfile);
      fallbackHome ||= userProfile;
    }
    const systemHome = nonEmpty(os.homedir());
    if (systemHome) {
      candidates.push(systemHome);
      fallbackHome ||= systemHome;
    }
  }

  const selected = candidates[0] ?? "";
  if (!selected) {
    throw new Error(HOME_NOT_SET_MESSAGE);
  }

  // The base for `~` expansion must itself be normalized (a win32 HOME can
  // arrive as `/c/Users/me` from Git Bash). Do not recurse on `~`.
  const baseHome = fallbackHome ? normalizeHomePath(fallbackHome, platform, "") : "";
  const normalized = normalizeHomePath(selected, platform, baseHome);
  const p = pathApi(platform);
  if (!normalized || !p.isAbsolute(normalized)) {
    throw new Error(invalidHomeMessage(selected, platform));
  }
  return p.resolve(normalized);
}

/**
 * Resolve the home without throwing. Callers that must keep their existing
 * POSIX "HOME is not set" error (per-command checks) use this to fill a
 * default; the error still fires at the command.
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {NodeJS.Platform | string} [platform]
 * @returns {string}
 */
export function resolveHomeDirOrEmpty(env = process.env, platform = process.platform) {
  try {
    return resolveHomeDir(env, {}, platform);
  } catch {
    return "";
  }
}