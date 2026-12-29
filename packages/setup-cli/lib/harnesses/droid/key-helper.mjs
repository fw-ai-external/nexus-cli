/**
 * Droid's `apiKeyHelper` for `nexus factory on`: each Nexus row in
 * ~/.factory/settings.json names a command instead of carrying the key, and
 * Droid runs it (through the shell, from the home folder) to get the key,
 * again every 5 minutes and after a 401. The command is the same lean
 * `bin/nexus-key-export.mjs` (`key export --stored-only`) Claude Code's helper
 * runs (its node finder on one line: Droid refuses a command with a line
 * break), so settings.json holds no Fireworks key and a rotated key is picked
 * up without rewriting it. Droid honors the field only in user and
 * org-managed settings, never a project's.
 *
 * On by default where it is known to work, today's literal key otherwise:
 * - every Droid found (the `droid` command, and Factory.app's bundled one) is
 *   at least DROID_KEY_HELPER_MIN_VERSION, the release whose custom models
 *   start with a helper and no static key; none found or an unreadable
 *   version keeps the key;
 * - the key store returns the key `on` is configuring;
 * - the command, run the way Droid runs it, prints that key.
 * NEXUS_FACTORY_KEY_HELPER=0 keeps the key in settings.json. Not on Windows:
 * Node starts there without clearing NODE_OPTIONS (see claude/key-helper.mjs).
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { keyExportArgv } from "../../cli/path.mjs";
import { exportFireworksApiKey } from "../../keys/export-key.mjs";
import { withoutShellKeyStoreEnv } from "../../keys/shell-key-store-env.mjs";
import { storedKeyNeedsShellEnv } from "../../keys/shell-env-probe.mjs";
import { resolveHarnessCommand } from "../../harness/detect.mjs";
import { compareVersions } from "../../system/release-notes.mjs";
import { runsLeanExporter } from "../claude/env-key.mjs";
import {
  claudeKeyHelperCommand,
  claudeKeyHelperParts,
  claudeKeyHelperProblem,
  runClaudeKeyHelper,
} from "../claude/key-helper.mjs";

export const DROID_KEY_HELPER_ENV = "NEXUS_FACTORY_KEY_HELPER";

export const DROID_KEY_HELPER_NO_STORED_KEY =
  "Nexus's key store holds no Fireworks key, so Factory Droid can't get one. Run `nexus login`.";

export const DROID_KEY_HELPER_MOVED_NOTE =
  "Pointed Factory Droid's Fireworks key lookup at the updated Nexus. Restart Droid to pick it up.";

export const DROID_KEY_HELPER_FAILURE =
  "Couldn't update Factory Droid's Fireworks key lookup. Run nexus factory on.";

/** The first Droid whose custom models start with an apiKeyHelper and no static apiKey. */
export const DROID_KEY_HELPER_MIN_VERSION = "0.189.0";

const VERSION_TIMEOUT_MS = 5_000;

/**
 * @typedef {"" | "disabled" | "platform" | "unknown" | "old" | "unstored" | "shellenv" | "command" | "unverified"} DroidKeyHelperBlocker
 * @typedef {{ command: string, blocker: DroidKeyHelperBlocker }} DroidKeyHelperPlan
 */

/** The `x.y.z` in `droid --version`'s output, or "". */
export function droidVersionCore(text) {
  return /(\d+\.\d+\.\d+)/u.exec(String(text ?? ""))?.[1] ?? "";
}

/**
 * The Droid binaries Nexus can find: the `droid` command, and on macOS the
 * one Factory.app bundles (the app runs it even when no `droid` is on PATH).
 * @param {{ home?: string, env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, exists?: (file: string) => boolean, resolve?: typeof resolveHarnessCommand }} [options]
 * @returns {string[]}
 */
export function installedDroidBinaries({
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
  exists = existsSync,
  resolve = resolveHarnessCommand,
} = {}) {
  const found = new Set();
  const cli = resolve("droid", home, { env, platform });
  if (cli) found.add(cli);
  if (platform === "darwin") {
    for (const apps of ["/Applications", path.join(home, "Applications")]) {
      const bundled = path.join(apps, "Factory.app", "Contents", "Resources", "bin", "droid");
      if (exists(bundled)) found.add(bundled);
    }
  }
  return [...found];
}

/** `bin --version`, or "" when it fails or takes too long. Never rejects. */
function readDroidVersion(bin, home) {
  return new Promise((resolve) => {
    try {
      execFile(bin, ["--version"], {
        cwd: home && existsSync(home) ? home : undefined,
        timeout: VERSION_TIMEOUT_MS,
        killSignal: "SIGKILL",
        windowsHide: true,
      }, (error, stdout) => resolve(error ? "" : droidVersionCore(stdout)));
    } catch {
      resolve("");
    }
  });
}

/**
 * The version of every Droid found ("" for one that can't be read). Under
 * NEXUS_TEST=1 it runs nothing: NEXUS_TEST_DROID_VERSION, when set, is the
 * one Droid installed. Never rejects.
 * @param {{ home?: string, env?: NodeJS.ProcessEnv, binaries?: typeof installedDroidBinaries, version?: typeof readDroidVersion }} [options]
 * @returns {Promise<string[]>}
 */
export async function installedDroidVersions({
  home = os.homedir(),
  env = process.env,
  binaries = installedDroidBinaries,
  version = readDroidVersion,
} = {}) {
  if (env.NEXUS_TEST === "1") {
    const pinned = env.NEXUS_TEST_DROID_VERSION;
    return typeof pinned === "string" ? [droidVersionCore(pinned)] : [];
  }
  try {
    return await Promise.all(binaries({ home, env }).map((bin) => version(bin, home).catch(() => "")));
  } catch {
    return [];
  }
}

/**
 * Why the helper can't be used whatever the key store holds, or "".
 * @param {{ versions: string[], env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform }} options
 * @returns {DroidKeyHelperBlocker}
 */
export function droidKeyHelperBlocker({ versions, env = process.env, platform = process.platform }) {
  if (env[DROID_KEY_HELPER_ENV] === "0") return "disabled";
  if (platform === "win32") return "platform";
  if (!versions.length) return "unknown";
  // A known old one wins over an unreadable one, so a downgrade is never masked.
  if (versions.some((version) => version && compareVersions(version, DROID_KEY_HELPER_MIN_VERSION) < 0)) return "old";
  return versions.some((version) => !version) ? "unknown" : "";
}

/**
 * The apiKeyHelper command for `home`: Claude Code's (the lean export through
 * the strict node finder, quoted for the shell) with the finder on one line,
 * since Droid refuses a command with a line break. "" when it can't be built.
 * @param {string} home
 * @param {{ platform?: NodeJS.Platform }} [options]
 */
export function nexusDroidKeyHelperCommand(home, { platform = process.platform } = {}) {
  const argv = (target, options) => keyExportArgv(target, { ...options, strict: true, oneLine: true });
  const command = claudeKeyHelperCommand(home, { argv, platform });
  return /[\0\r\n]/u.test(command) ? "" : command;
}

/**
 * Plan the Fireworks key for `factory on`: the helper command, or why the
 * key stays in settings.json. Never rejects.
 * @param {{
 *   home: string,
 *   effectiveKey: string,
 *   env?: NodeJS.ProcessEnv,
 *   platform?: NodeJS.Platform,
 *   versions?: typeof installedDroidVersions,
 *   exportKey?: typeof exportFireworksApiKey,
 *   command?: typeof nexusDroidKeyHelperCommand,
 *   runHelper?: typeof runClaudeKeyHelper,
 *   readStoredWith?: import("../../keys/shell-env-probe.mjs").readStoredKeyInChild,
 * }} options
 * @returns {Promise<DroidKeyHelperPlan>}
 */
export async function planDroidKeyHelper({
  home,
  effectiveKey,
  env = process.env,
  platform = process.platform,
  versions = installedDroidVersions,
  exportKey = exportFireworksApiKey,
  command = nexusDroidKeyHelperCommand,
  runHelper = runClaudeKeyHelper,
  readStoredWith = undefined,
}) {
  const none = (blocker) => ({ command: "", blocker });
  try {
    if (env[DROID_KEY_HELPER_ENV] === "0") return none("disabled");
    if (platform === "win32") return none("platform");
    const blocker = droidKeyHelperBlocker({ versions: await versions({ home, env }), env, platform });
    if (blocker) return none(blocker);
    let stored = "";
    try {
      stored = (await exportKey(home, { storedOnly: true }))?.trim() ?? "";
    } catch {
      stored = "";
    }
    if (!home || !stored || stored !== effectiveKey?.trim()) return none("unstored");
    const helper = command(home, { platform });
    if (!helper) return none("command");
    // As Droid started from Factory.app or a desktop launcher runs it:
    // without the key store settings only this shell has.
    if (await runHelper(helper, { env: withoutShellKeyStoreEnv(env) }) === stored) {
      return { command: helper, blocker: "" };
    }
    // The export drops the shell-only settings itself, so a second run with
    // them can't tell: read the key directly, with and without them.
    const shellOnly = await storedKeyNeedsShellEnv({ home, expected: stored, env, readWith: readStoredWith });
    return none(shellOnly ? "shellenv" : "unverified");
  } catch {
    return none("command");
  }
}

const LEAN_EXPORTER_SCRIPT_RE = /(?:^|[\s'"/\\])nexus-key-export\.mjs(?:[\s'"]|$)/u;

/** Whether `command` invokes Nexus's lean key exporter (directly or wrapped). */
export function isNexusDroidKeyHelper(command) {
  if (typeof command !== "string" || !command.trim()) return false;
  if (runsLeanExporter(command)) return true;
  const parts = claudeKeyHelperParts(command);
  if (parts?.entry.some((arg) => /(?:^|[\\/])nexus-key-export\.mjs$/u.test(arg))) {
    return true;
  }
  return LEAN_EXPORTER_SCRIPT_RE.test(command) && /(?:^|\s)key\s+export(?:\s|$)/u.test(command);
}

export function droidKeyHelperTargetHome(command) {
  if (typeof command !== "string" || !runsLeanExporter(command)) return "";
  const entry = claudeKeyHelperParts(command)?.entry ?? [];
  return entry[1] === "--home" && entry[2] ? path.resolve(entry[2]) : "";
}

/**
 * Whether Nexus's helper `command` fetches the key `home`'s Nexus stores
 * and can run here: its `--home` is `home` (a settings.json copied from
 * another home reads that home's key store) and its Node and script are
 * still there. File checks only.
 * @param {unknown} command
 * @param {string} home
 * @param {{ problem?: typeof droidKeyHelperProblem }} [deps]
 */
export function droidKeyHelperReadsHome(command, home, { problem = droidKeyHelperProblem } = {}) {
  if (!home) return false;
  const targetHome = droidKeyHelperTargetHome(command);
  if (!targetHome || targetHome !== path.resolve(home)) return false;
  return !problem(String(command));
}

/**
 * Why Droid can't run Nexus's helper `command` on this machine, or "". File
 * checks only. For status.
 * @param {string} command
 */
export function droidKeyHelperProblem(command, { repairText = "" } = {}) {
  return claudeKeyHelperProblem(command, { harness: "Factory Droid", repair: "nexus factory on", repairText });
}

/**
 * The line `on` prints when the key stays in settings.json, or "" for none.
 * @param {DroidKeyHelperBlocker} blocker
 */
export function droidKeyHelperNote(blocker) {
  const kept = "Kept the Fireworks key in Droid's settings.json";
  switch (blocker) {
    case "old":
      return `${kept}: your Droid is older than ${DROID_KEY_HELPER_MIN_VERSION}. Update Droid, then run `
        + "`nexus factory on` again to keep the key only in Nexus's key store.";
    case "unknown":
      return `${kept}: couldn't read your Droid version. With Droid ${DROID_KEY_HELPER_MIN_VERSION} or newer `
        + "installed, run `nexus factory on` again to keep the key only in Nexus's key store.";
    case "unstored":
      return `${kept}: Nexus's key store doesn't hold this key. Run \`nexus login\`, then \`nexus factory on\`.`;
    case "shellenv":
      return `${kept}: Nexus's key store only opens with key store settings from this shell's environment, `
        + "which Droid started from Factory.app wouldn't have.";
    case "platform":
      return `${kept}: Nexus's key lookup isn't available on Windows yet.`;
    case "unverified":
      return `${kept}: \`nexus key export\` couldn't print it the way Droid would run it.`;
    case "command":
      return `${kept}: Nexus couldn't set up the command Droid would run to fetch it.`;
    default:
      return "";
  }
}
