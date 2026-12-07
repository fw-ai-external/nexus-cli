import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { resolveHomeDirOrEmpty } from "./home-dir.mjs";
import { readLocalVersion } from "./version.mjs";
import { shouldPreferFileBackendOnLinux, remoteSecretStorageDetail } from "../config/secret-storage-policy.mjs";

/**
 * Detect the host environment (OS, distro/WSL, Node, shell, secret-storage
 * backend) in a cross-platform way. Used by `nexus status` for live
 * machine diagnostics. Every probe is best-effort and never throws, so a weird
 * host degrades to partial info instead of failing.
 */

export const ENVIRONMENT_SCHEMA_VERSION = 1;

/**
 * @param {string} [home]
 * @returns {string}
 */
function resolveHome(home = "") {
  return home || resolveHomeDirOrEmpty(process.env, process.platform);
}

/**
 * Windows launchers `nexus install` writes into %LOCALAPPDATA%\nexus\bin.
 */
const WINDOWS_LAUNCHER_NAMES = ["nexus.cmd", "nexus.ps1"];

/**
 * Protection states `nexus status` may report for the Nexus data folder.
 * win32 produces owner-only | inherited | failed | unknown; "posix-mode" is
 * part of the shared vocabulary and never appears in win32 output.
 * @typedef {"owner-only" | "inherited" | "failed" | "posix-mode" | "unknown"} ProtectionState
 */
const PROTECTION_STATES = ["owner-only", "inherited", "failed", "posix-mode", "unknown"];

/**
 * @param {unknown} value
 * @returns {string} the trimmed string, or "" when it is not non-empty text
 */
function nonEmptyText(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : "";
}

/**
 * Which source supplied the reported home, in the order the CLI resolves it.
 *
 * The CLI fills its context home from the environment, so a home that equals
 * what the environment alone resolves to is reported as that candidate. Only a
 * home that differs came from the `--home` flag.
 *
 * @param {string} home the home this detection was given ("" when there is none)
 * @param {"darwin"|"win32"|"linux"|string} platform
 * @param {NodeJS.ProcessEnv} env
 * @returns {"flag"|"HOME"|"USERPROFILE"|"os.homedir"|"none"}
 */
function detectHomeSource(home, platform, env) {
  const explicit = nonEmptyText(home);
  const fromEnvironment = resolveHomeDirOrEmpty(env, platform);
  if (explicit && explicit !== fromEnvironment) return "flag";
  if (nonEmptyText(env.HOME)) return "HOME";
  if (platform === "win32" && nonEmptyText(env.USERPROFILE)) return "USERPROFILE";
  if (nonEmptyText(safe(() => os.homedir(), ""))) return "os.homedir";
  return "none";
}

/**
 * Absolute paths of the Windows launchers on this machine, in `nexus.cmd`,
 * `nexus.ps1` order. Only files that exist are listed, so the report never
 * names a launcher that was never installed.
 * @param {NodeJS.ProcessEnv} env
 * @param {(file: string) => boolean} [exists]
 * @returns {string[]}
 */
function windowsLauncherPaths(env, exists = existsSync) {
  const localAppData = nonEmptyText(env.LOCALAPPDATA);
  if (!localAppData) return [];
  const dir = path.join(localAppData, "nexus", "bin");
  return WINDOWS_LAUNCHER_NAMES
    .map((name) => path.join(dir, name))
    .filter((file) => safe(() => exists(file), false));
}

/**
 * Compare Path entries the way Windows does: `%VAR%` expanded from the current
 * environment, no trailing separator, case-insensitive.
 * @param {string} value
 * @param {NodeJS.ProcessEnv} env
 * @returns {string} "" for an empty entry
 */
function normalizePathEntry(value, env) {
  let text = nonEmptyText(value);
  if (!text) return "";
  text = text.replace(/%([^%]+)%/g, (match, name) => {
    const replacement = env[name] ?? env[String(name).toUpperCase()];
    return nonEmptyText(replacement) || match;
  });
  text = text.replace(/[\\/]+$/, "");
  return process.platform === "win32" ? text.toLowerCase() : text;
}

/**
 * @param {string} raw a raw user Path value
 * @returns {string[]} the non-empty entries
 */
function splitPathEntries(raw) {
  return String(raw ?? "")
    .split(";")
    .map((entry) => nonEmptyText(entry))
    .filter((entry) => entry !== "");
}

/**
 * Read <home>/<data dir>/windows-install.json without throwing.
 * @param {string} home
 * @returns {Promise<object | null>}
 */
async function defaultReadInstallRecord(home) {
  const { readWindowsInstallRecord } = await import("./windows-path-env.mjs");
  return readWindowsInstallRecord(home);
}

/**
 * The raw user Path value without throwing.
 * @returns {Promise<string>}
 */
async function defaultReadUserPath() {
  const { readUserPath } = await import("./windows-path-env.mjs");
  return readUserPath();
}

/**
 * The Path entry recorded by `nexus install`, plus whether that entry is still
 * in the current user Path. Never guesses: an unreadable record or an
 * unreadable user Path reports `probed: false` with `inUserPath: false`.
 * @param {string} home
 * @param {{ readRecord?: (home: string) => Promise<object | null>, readUserPath?: () => Promise<string>, env?: NodeJS.ProcessEnv }} [deps]
 * @returns {Promise<{ pathEntry: string | null, inUserPath: boolean, probed: boolean }>}
 */
async function detectRecordedPathEntry(home, deps = {}) {
  const env = deps.env ?? process.env;
  const readRecord = deps.readRecord ?? defaultReadInstallRecord;
  const readPath = deps.readUserPath ?? defaultReadUserPath;
  const record = await Promise.resolve()
    .then(() => readRecord(home))
    .catch(() => null);
  const recorded = nonEmptyText(record?.pathEntry);
  if (!recorded) {
    return { pathEntry: null, inUserPath: false, probed: false };
  }
  let raw = "";
  let probed = true;
  try {
    raw = await readPath();
  } catch {
    probed = false;
  }
  const wanted = normalizePathEntry(recorded, env);
  const inUserPath = probed
    && splitPathEntries(raw).some((entry) => normalizePathEntry(entry, env) === wanted);
  return { pathEntry: recorded, inUserPath, probed };
}

/**
 * Effective ACL state of the Nexus data folder, the folder that holds the CLI
 * config and any file-stored key. A folder that does not exist is "unknown";
 * a failed probe stays "failed". `readEffectiveAcl` never returns owner-only
 * without proof, so this never overstates protection.
 * @param {string} dir
 * @param {(target: string) => ProtectionState | Promise<ProtectionState>} [probe]
 * @returns {Promise<ProtectionState>}
 */
async function detectEffectiveProtection(dir, probe) {
  if (!safe(() => existsSync(dir), false)) return "unknown";
  try {
    const state = await (probe
      ? probe(dir)
      : (async () => {
        const { readEffectiveAcl } = await import("../keys/win-acl.mjs");
        return readEffectiveAcl(dir);
      })());
    return PROTECTION_STATES.includes(state) ? state : "unknown";
  } catch {
    return "failed";
  }
}

/**
 * Probed secret backend id, mapped onto SECRET_BACKEND_IDS. A failed probe
 * reports "unavailable" rather than a backend the host may not have.
 * @param {string} home
 * @param {(home: string) => string | Promise<string>} [probe]
 * @returns {Promise<string>}
 */
async function detectSecretBackendId(home, probe) {
  try {
    const id = await (probe
      ? probe(home)
      : (async () => {
        const { detectSecretBackend, canonicalSecretBackendId } = await import("../keys/secret-store.mjs");
        return canonicalSecretBackendId(await detectSecretBackend(home));
      })());
    return nonEmptyText(id) || "unavailable";
  } catch {
    return "unavailable";
  }
}

/**
 * Run `fn`, returning `fallback` on any throw. Keeps detection total.
 * @template T @param {() => T} fn @param {T} fallback @returns {T}
 */
function safe(fn, fallback) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/**
 * @param {string} cmd @param {string[]} args
 * @returns {boolean} whether the binary exists (spawn didn't ENOENT).
 */
function binaryAvailable(cmd, args) {
  return safe(() => !spawnSync(cmd, args, { stdio: "ignore" }).error, false);
}

/**
 * Parse Linux distro identity from `/etc/os-release` (freedesktop standard).
 * @returns {{ id: string, versionId: string, prettyName: string } | null}
 */
function readLinuxDistro() {
  for (const file of ["/etc/os-release", "/usr/lib/os-release"]) {
    const parsed = safe(() => {
      if (!existsSync(file)) {
        return null;
      }
      /** @type {Record<string, string>} */
      const map = {};
      for (const line of readFileSync(file, "utf8").split("\n")) {
        const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
        if (match) {
          map[match[1]] = match[2].replace(/^"(.*)"$/, "$1");
        }
      }
      return map;
    }, null);
    if (parsed) {
      return {
        id: parsed.ID ?? "",
        versionId: parsed.VERSION_ID ?? "",
        prettyName: parsed.PRETTY_NAME ?? "",
      };
    }
  }
  return null;
}

/** @returns {boolean} whether we're running under WSL (Windows Subsystem for Linux). */
export function isWsl() {
  if (process.platform !== "linux") {
    return false;
  }
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) {
    return true;
  }
  return safe(() => {
    const version = readFileSync("/proc/version", "utf8").toLowerCase();
    return version.includes("microsoft") || version.includes("wsl");
  }, false);
}

/**
 * Which secret-storage backend Nexus will use here, and whether it's the
 * strong tier. `NEXUS_KEY_STORAGE=file` forces the encrypted-file backend;
 * macOS/Windows always have a native store; Linux needs a Secret Service
 * (probed via `secret-tool`), else it falls back to the encrypted file.
 *
 * NOTE: this is a static, unprobed platform hint. It is NOT authoritative and
 * `nexus status` must not report it. Status reports the probed result of
 * `detectSecretBackend()` mapped through `canonicalSecretBackendId()`, which is
 * always one of SECRET_BACKEND_IDS.
 * @returns {{ backend: string, strong: boolean, detail?: string }}
 */
export function detectSecretStorage() {
  if (process.env.NEXUS_KEY_STORAGE === "file") {
    return { backend: "file", strong: true, detail: "forced via NEXUS_KEY_STORAGE=file" };
  }
  const platform = process.platform;
  if (platform === "darwin") {
    return { backend: "macos-keychain", strong: true };
  }
  if (platform === "win32") {
    return { backend: "windows-credential-manager", strong: true };
  }
  if (shouldPreferFileBackendOnLinux()) {
    return {
      backend: "file",
      strong: true,
      detail: remoteSecretStorageDetail(),
    };
  }
  if (binaryAvailable("secret-tool", ["--version"])) {
    return { backend: "secret-service", strong: true };
  }
  return {
    backend: "file",
    strong: true,
    detail: "no Secret Service (libsecret) detected; using the encrypted-file fallback",
  };
}

/**
 * @param {"darwin"|"win32"|"linux"|string} platform
 * @param {boolean} wsl
 * @returns {"macos"|"windows"|"wsl"|"linux"|"unknown"}
 */
function environmentKind(platform, wsl) {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  if (wsl) return "wsl";
  if (platform === "linux") return "linux";
  return "unknown";
}

/**
 * Detect the current environment. Pure (no writes); safe on any platform.
 *
 * On win32 the result carries six extra install fields (`platform`,
 * `homeSource`, `launcherPaths`, `secretBackend`, `effectiveProtection`,
 * `recordedPathEntry`). darwin and linux return exactly the previous shape, so
 * their output stays byte-identical.
 *
 * @param {{ home?: string, platform?: "darwin"|"win32"|"linux"|string, probes?: {
 *   exists?: (file: string) => boolean,
 *   detectSecretBackend?: (home: string) => string | Promise<string>,
 *   readEffectiveAcl?: (target: string) => ProtectionState | Promise<ProtectionState>,
 *   readWindowsInstallRecord?: (home: string) => Promise<object | null>,
 *   readUserPath?: () => Promise<string>,
 * } }} [opts]
 * @returns {Promise<object>}
 */
export async function detectEnvironment({ home = "", platform = process.platform, probes = {} } = {}) {
  const resolvedHome = resolveHome(home);
  const win32 = platform === "win32";
  const wsl = isWsl();
  const installDir = path.join(resolvedHome, ".nexus", "cli");

  const environment = {
    schemaVersion: ENVIRONMENT_SCHEMA_VERSION,
    detectedAt: new Date().toISOString(),
    cliVersion: safe(() => readLocalVersion(), "") || "",
    kind: environmentKind(process.platform, wsl),
    os: {
      platform: process.platform,
      arch: process.arch,
      type: safe(() => os.type(), ""),
      release: safe(() => os.release(), ""),
      version: safe(() => (typeof os.version === "function" ? os.version() : ""), ""),
      wsl,
      distro: process.platform === "linux" ? readLinuxDistro() : null,
    },
    node: {
      version: process.versions.node,
      execPath: process.execPath,
    },
    shell: process.env.SHELL || process.env.ComSpec || "",
    secretStorage: detectSecretStorage(),
    fireconnect: {
      home: resolvedHome,
      dir: path.join(resolvedHome, ".nexus"),
      installDir: existsSync(installDir) ? installDir : null,
      isGitInstall: existsSync(path.join(installDir, ".git")),
    },
  };

  if (!win32) return environment;

  return {
    ...environment,
    platform,
    homeSource: detectHomeSource(home, platform, process.env),
    launcherPaths: windowsLauncherPaths(process.env, probes.exists),
    secretBackend: await detectSecretBackendId(resolvedHome, probes.detectSecretBackend),
    effectiveProtection: await detectEffectiveProtection(
      path.join(resolvedHome, ".nexus"),
      probes.readEffectiveAcl,
    ),
    recordedPathEntry: await detectRecordedPathEntry(resolvedHome, {
      env: process.env,
      readRecord: probes.readWindowsInstallRecord,
      readUserPath: probes.readUserPath,
    }),
  };
}
