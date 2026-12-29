/**
 * Claude Code mods Nexus ships, loaded through `CLAUDE_CODE_PLUGIN_DIRS`.
 *
 * Claude Code reads that variable at startup as a list of plugin folders to
 * load, joined like PATH. `nexus claude on` adds the Ultra-fast banner mod's
 * folder to it in the settings `env` it already manages, and `off` removes
 * only that entry, dropping the key when nothing else is left. A user's own
 * entries are kept in place, and nothing is copied into Claude Code's plugin
 * cache, so an upgrade or reinstall of Nexus updates the mod by itself once
 * `on` re-points the path.
 *
 * Mods need Claude Code 2.1.287 or newer; older releases ignore the
 * variable, so `on` doesn't add it there and no banner plays.
 */

import { Buffer } from "node:buffer";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { isWindowsUncPath } from "../../io/safe-read.mjs";
import { compareVersions } from "../../system/release-notes.mjs";
import { preferDataDirPath } from "../../system/data-dir.mjs";

export const CLAUDE_PLUGIN_DIRS_ENV = "CLAUDE_CODE_PLUGIN_DIRS";
/** First Claude Code release that loads mods (plugins with a hooks module). */
export const CLAUDE_CODE_MODS_MIN_VERSION = "2.1.287";

const ULTRAFAST_MOD_DIRNAME = "ultrafast-fireworks";
/** The `name` in the mod's `.claude-plugin/plugin.json`. */
const ULTRAFAST_MOD_PLUGIN_NAME = "nexus-ultrafast";
/** Path suffix of the mod's folder in any Nexus install. */
const MOD_MARKER = `mods/${ULTRAFAST_MOD_DIRNAME}`;
// Folders a Nexus install keeps the mod under, for an entry whose folder is
// gone (an earlier install location): the package folder in a git checkout
// or an npm install, or Nexus's data directory.
const INSTALL_SIGNS = [/\/setup-cli\/mods\/[^/]+$/, /\/@nexus\/cli\/mods\/[^/]+$/, /\/\.nexus\//, /\/\.fireconnect\//];

/** The installed Ultra-fast banner mod's folder. */
export function ultrafastModDir() {
  return preferDataDirPath(fileURLToPath(new URL(`../../../mods/${ULTRAFAST_MOD_DIRNAME}`, import.meta.url)));
}

/**
 * Whether `on` should install mods: Claude Code is new enough (an unknown
 * version counts as no, since an old release would only carry a dead key),
 * and `NEXUS_CLAUDE_MODS=0` is not set.
 * @param {string} version
 * @param {NodeJS.ProcessEnv} [env]
 */
export function claudeModsEnabled(version, env = process.env) {
  if (env.NEXUS_CLAUDE_MODS === "0") return false;
  return Boolean(version) && compareVersions(version, CLAUDE_CODE_MODS_MIN_VERSION) >= 0;
}

function normalizeEntry(entry) {
  return String(entry ?? "").trim().replaceAll("\\", "/").replace(/\/+$/, "");
}

const MAX_PLUGIN_MANIFEST_BYTES = 64 * 1024;

function isMissingPathError(error) {
  return error?.code === "ENOENT" || error?.code === "ENOTDIR";
}

/**
 * Inspect an entry's `.claude-plugin/plugin.json`, distinguishing genuinely
 * missing paths from existing-but-symlinked, non-regular, oversized, or
 * unreadable entries.
 */
function pluginNameAt(entry) {
  if (!entry || isWindowsUncPath(entry)) return { status: "unsafe", name: "" };
  const pluginDir = path.join(entry, ".claude-plugin");
  const manifestPath = path.join(pluginDir, "plugin.json");
  let fd;
  try {
    const entryInfo = lstatSync(entry);
    if (entryInfo.isSymbolicLink() || !entryInfo.isDirectory()) {
      return { status: "unsafe", name: "" };
    }
    const pluginDirInfo = lstatSync(pluginDir);
    if (pluginDirInfo.isSymbolicLink() || !pluginDirInfo.isDirectory()) {
      return { status: "unsafe", name: "" };
    }
    if (!fsConstants.O_NOFOLLOW) {
      const linkInfo = lstatSync(manifestPath);
      if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) {
        return { status: "unsafe", name: "" };
      }
    }
    fd = openSync(
      manifestPath,
      fsConstants.O_RDONLY
        | (fsConstants.O_NONBLOCK ?? 0)
        | (fsConstants.O_NOFOLLOW ?? 0),
    );
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_PLUGIN_MANIFEST_BYTES) {
      return { status: "unsafe", name: "" };
    }
    const buf = Buffer.allocUnsafe(MAX_PLUGIN_MANIFEST_BYTES + 1);
    let total = 0;
    while (total <= MAX_PLUGIN_MANIFEST_BYTES) {
      const bytesRead = readSync(fd, buf, total, MAX_PLUGIN_MANIFEST_BYTES + 1 - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > MAX_PLUGIN_MANIFEST_BYTES) {
      return { status: "unsafe", name: "" };
    }
    const manifest = JSON.parse(buf.subarray(0, total).toString("utf8"));
    return { status: "found", name: typeof manifest?.name === "string" ? manifest.name : "" };
  } catch (error) {
    if (fd === undefined && isMissingPathError(error)) {
      return { status: "missing", name: "" };
    }
    return { status: "unsafe", name: "" };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort close.
      }
    }
  }
}

/**
 * True when `entry` is a folder Nexus added, from this install or an earlier
 * one: it ends in the mod's folder name and either holds the Nexus mod, or is
 * gone and sits where a Nexus install keeps it. A user's own plugin folder
 * with the same name is never claimed.
 */
export function isNexusModEntry(entry) {
  const normalized = normalizeEntry(entry);
  if (!normalized.endsWith(`/${MOD_MARKER}`)) return false;
  const manifest = pluginNameAt(normalized);
  if (manifest.status === "found") return manifest.name === ULTRAFAST_MOD_PLUGIN_NAME;
  if (manifest.status === "missing") return INSTALL_SIGNS.some((sign) => sign.test(normalized));
  return false;
}

function splitDirs(value, delimiter) {
  return typeof value === "string" ? value.split(delimiter) : [];
}

/**
 * Settings with the Nexus mod entry set (`enabled`) or removed, replacing a
 * stale Nexus path from an earlier install. Returns the same object when
 * nothing changes, so callers can skip the write.
 * @param {Record<string, unknown>} settings
 * @param {{ enabled: boolean, modDir?: string, delimiter?: string }} options
 */
export function withClaudeMods(settings, { enabled: wanted, modDir = ultrafastModDir(), delimiter = path.delimiter }) {
  // An install path holding the list separator would split into several
  // entries, so the mod is not installed from there (its entry is removed).
  const enabled = wanted && !modDir.includes(delimiter);
  const env = settings?.env && typeof settings.env === "object" ? settings.env : {};
  const current = env[CLAUDE_PLUGIN_DIRS_ENV];
  if (current !== undefined && typeof current !== "string") {
    // Not a path list we understand: leave it exactly as the user wrote it.
    return settings;
  }
  // A Nexus entry already in the list is re-pointed where it stands; a new one
  // goes last. Duplicates of it are dropped.
  const entries = [];
  let placed = false;
  for (const entry of splitDirs(current, delimiter)) {
    if (!isNexusModEntry(entry)) {
      entries.push(entry);
    } else if (enabled && !placed) {
      entries.push(modDir);
      placed = true;
    }
  }
  if (enabled && !placed) entries.push(modDir);
  const value = entries.join(delimiter);
  if (value === (current ?? "") && (current !== undefined || !enabled)) {
    return settings;
  }
  const nextEnv = { ...env };
  if (entries.some((entry) => entry.trim())) {
    nextEnv[CLAUDE_PLUGIN_DIRS_ENV] = value;
  } else {
    delete nextEnv[CLAUDE_PLUGIN_DIRS_ENV];
  }
  return { ...settings, env: nextEnv };
}

/**
 * Remove the Nexus mod entry, like the sibling strip helpers in core.mjs.
 * @param {Record<string, unknown>} settings
 * @returns {{ settings: Record<string, unknown>, changed: boolean }}
 */
export function stripClaudeMods(settings, options = {}) {
  const next = withClaudeMods(settings, { ...options, enabled: false });
  return { settings: next, changed: next !== settings };
}
