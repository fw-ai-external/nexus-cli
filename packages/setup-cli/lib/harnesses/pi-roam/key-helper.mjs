/**
 * The key Pi Roam's Nexus provider sends: `"apiKey": "!<command>"` in
 * models.json, which Roam runs through `/bin/sh -c` from the home folder for
 * every request (with the app server's environment, at most 10 s) and never
 * stores. The command is the lean `bin/nexus-key-export.mjs` Claude Code's
 * and Droid's helpers run, so models.json holds no Fireworks key and a
 * rotated key is picked up without rewriting it.
 *
 * Used where it is known to work, today's literal key otherwise:
 * - the key store returns the key `on` is configuring;
 * - the command, run the way Roam runs it (without this shell's key store
 *   settings), prints that key.
 * NEXUS_PI_ROAM_KEY_HELPER=0 keeps the key in models.json. Not on Windows:
 * Node starts there without clearing NODE_OPTIONS (see claude/key-helper.mjs).
 */
import path from "node:path";
import process from "node:process";
import { keyExportArgv } from "../../cli/path.mjs";
import { exportFireworksApiKey } from "../../keys/export-key.mjs";
import { withoutShellKeyStoreEnv } from "../../keys/shell-key-store-env.mjs";
import { storedKeyNeedsShellEnv } from "../../keys/shell-env-probe.mjs";
import { runsLeanExporter } from "../claude/env-key.mjs";
import {
  claudeKeyHelperCommand,
  claudeKeyHelperParts,
  claudeKeyHelperProblem,
  runClaudeKeyHelper,
} from "../claude/key-helper.mjs";

export const PI_ROAM_KEY_HELPER_ENV = "NEXUS_PI_ROAM_KEY_HELPER";

export const PI_ROAM_KEY_COMMAND_NO_STORED_KEY =
  "Nexus's key store holds no Fireworks key, so Pi Roam can't get one. Run `nexus login`.";

export const PI_ROAM_KEY_COMMAND_MOVED_NOTE =
  "Pointed Pi Roam's Fireworks key lookup at the updated Nexus.";

export const PI_ROAM_KEY_COMMAND_FAILURE =
  "Couldn't update Pi Roam's Fireworks key lookup. Run nexus pi-roam on.";

const COMMAND_PREFIX = "!";

/**
 * @typedef {"" | "disabled" | "platform" | "unstored" | "shellenv" | "command" | "unverified"} PiRoamKeyHelperBlocker
 * @typedef {{ command: string, blocker: PiRoamKeyHelperBlocker }} PiRoamKeyHelperPlan
 */

/**
 * The shell command for `home`: the lean export through the strict node
 * finder, quoted for sh, on one line. "" when it can't be built.
 * @param {string} home
 * @param {{ platform?: NodeJS.Platform }} [options]
 */
export function nexusPiRoamKeyCommand(home, { platform = process.platform } = {}) {
  const argv = (target, options) => keyExportArgv(target, { ...options, strict: true, oneLine: true });
  const command = claudeKeyHelperCommand(home, { argv, platform });
  return /[\0\r\n]/u.test(command) ? "" : command;
}

export function piRoamApiKeyFromCommand(command) {
  return `${COMMAND_PREFIX}${command}`;
}

export function piRoamKeyCommand(apiKey) {
  return typeof apiKey === "string" && apiKey.startsWith(COMMAND_PREFIX) ? apiKey.slice(1).trim() : "";
}

export function isNexusPiRoamKeyCommand(command) {
  return typeof command === "string" && runsLeanExporter(command);
}

export function piRoamKeyCommandTargetHome(command) {
  if (!isNexusPiRoamKeyCommand(command)) return "";
  const entry = claudeKeyHelperParts(command)?.entry ?? [];
  return entry[1] === "--home" && entry[2] ? path.resolve(entry[2]) : "";
}

/**
 * Why Roam can't run Nexus's key `command` on this machine, or "". File
 * checks only. For status.
 * @param {string} command
 */
export function piRoamKeyCommandProblem(command, { repairText = "" } = {}) {
  return claudeKeyHelperProblem(command, { harness: "Pi Roam", repair: "nexus pi-roam on", repairText });
}

/**
 * Whether Nexus's key `command` fetches the key `home`'s Nexus stores and
 * can run here: its `--home` is `home` and its Node and script are still
 * there. File checks only.
 * @param {unknown} command
 * @param {string} home
 * @param {{ problem?: typeof piRoamKeyCommandProblem }} [deps]
 */
export function piRoamKeyCommandReadsHome(command, home, { problem = piRoamKeyCommandProblem } = {}) {
  if (!home) return false;
  const targetHome = piRoamKeyCommandTargetHome(command);
  if (!targetHome || targetHome !== path.resolve(home)) return false;
  return !problem(String(command));
}

/**
 * Plan the Fireworks key for `pi-roam on`: the command, or why the key stays
 * in models.json. Never rejects.
 * @param {{
 *   home: string,
 *   effectiveKey: string,
 *   env?: NodeJS.ProcessEnv,
 *   platform?: NodeJS.Platform,
 *   exportKey?: typeof exportFireworksApiKey,
 *   command?: typeof nexusPiRoamKeyCommand,
 *   runCommand?: typeof runClaudeKeyHelper,
 *   readStoredWith?: import("../../keys/shell-env-probe.mjs").readStoredKeyInChild,
 * }} options
 * @returns {Promise<PiRoamKeyHelperPlan>}
 */
export async function planPiRoamKeyCommand({
  home,
  effectiveKey,
  env = process.env,
  platform = process.platform,
  exportKey = exportFireworksApiKey,
  command = nexusPiRoamKeyCommand,
  runCommand = runClaudeKeyHelper,
  readStoredWith = undefined,
}) {
  const none = (blocker) => ({ command: "", blocker });
  try {
    if (env[PI_ROAM_KEY_HELPER_ENV] === "0") return none("disabled");
    if (platform === "win32") return none("platform");
    let stored = "";
    try {
      stored = (await exportKey(home, { storedOnly: true }))?.trim() ?? "";
    } catch {
      stored = "";
    }
    if (!home || !stored || stored !== effectiveKey?.trim()) return none("unstored");
    const helper = command(home, { platform });
    if (!helper) return none("command");
    // As Roam's server, started by the app, runs it: without the key store
    // settings only this shell has.
    if (await runCommand(helper, { env: withoutShellKeyStoreEnv(env) }) === stored) {
      return { command: helper, blocker: "" };
    }
    const shellOnly = await storedKeyNeedsShellEnv({ home, expected: stored, env, readWith: readStoredWith });
    return none(shellOnly ? "shellenv" : "unverified");
  } catch {
    return none("command");
  }
}

/**
 * The line `on` prints when the key stays in models.json, or "" for none.
 * @param {PiRoamKeyHelperBlocker} blocker
 */
export function piRoamKeyCommandNote(blocker) {
  const kept = "Saved the Fireworks key in Pi Roam's models.json (owner-only)";
  switch (blocker) {
    case "disabled":
      return `${kept}: ${PI_ROAM_KEY_HELPER_ENV}=0 is set.`;
    case "unstored":
      return `${kept}: Nexus's key store doesn't hold this key. Run \`nexus login\`, then \`nexus pi-roam on\`.`;
    case "shellenv":
      return `${kept}: Nexus's key store only opens with key store settings from this shell's environment, `
        + "which Pi Roam's server wouldn't have.";
    case "platform":
      return `${kept}: Nexus's key lookup isn't available on Windows yet.`;
    case "unverified":
      return `${kept}: \`nexus key export\` couldn't print it the way Pi Roam would run it.`;
    case "command":
      return `${kept}: Nexus couldn't set up the command Pi Roam would run to fetch it.`;
    default:
      return "";
  }
}
