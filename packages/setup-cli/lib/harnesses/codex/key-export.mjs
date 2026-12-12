/**
 * Keyless Codex auth: instead of writing the Fireworks key into config.toml,
 * `codex on` points Codex at `nexus key export --stored-only` through the
 * gateway provider's `gateway_oauth.credential_export`. Codex runs that
 * command (no shell) when it first needs the key, keeps the result in memory,
 * and runs it again after a 401, so a rotated key is picked up without
 * rewriting the config. The key itself stays in Nexus's key store.
 *
 * Codex sends the exported token as `<scheme> <token>` in the delivery header
 * (a scheme is mandatory), so `on` uses it only after checking that the
 * gateway accepts `Bearer <key>` in x-fireworks-api-key (key-export-plan.mjs).
 *
 * Pure leaf: no imports from core.mjs, so core, index, upgrade-reon and the
 * Ultra-fast server can all use it.
 */
import { accessSync, constants, existsSync } from "node:fs";
import process from "node:process";
import { nodeFinderHasNode, parseNodeFinderArgv } from "../../system/node-finder.mjs";
import { compareVersions } from "../../system/release-notes.mjs";

/** First Codex release with `gateway_oauth.credential_export` (openai/codex rust-v0.169.0). */
export const CODEX_KEY_EXPORT_MIN_VERSION = "0.169.0";
/** Set to `0` to keep writing the key into config.toml (the pre-keychain behavior). */
export const CODEX_KEY_EXPORT_ENV = "NEXUS_CODEX_KEY_EXPORT";
/** The header Codex sends the exported key in; the same one the literal mode uses. */
export const CODEX_KEY_EXPORT_HEADER = "x-fireworks-api-key";
const KEY_EXPORT_SCHEME = "Bearer";
// Long enough for a keychain unlock prompt; Codex's own default is 30s.
export const CODEX_KEY_EXPORT_TIMEOUT_MS = 20_000;
const KEY_EXPORT_TAIL = Object.freeze(["key", "export", "--stored-only"]);
/** The lean entry point `keyExportArgv` runs (bin/nexus-key-export.mjs). */
const KEY_EXPORT_SCRIPT = "nexus-key-export.mjs";

/** The last segment of a path written on any platform. */
const baseName = (file) => file.split(/[\\/]/).pop() ?? "";

const NODE_BINARY_RE = /^node(?:js)?(?:[-._@]?v?\d+(?:\.\d+)*)?(?:\.exe)?$/;

const isNodeBinary = (command) => NODE_BINARY_RE.test(baseName(command).toLowerCase());

/**
 * Whether `args` is exactly what `keyExportArgv` writes: the entry point, an
 * optional `--home <dir>`, then `key export --stored-only`. A user's own
 * helper that merely ends in the same words is not Nexus's.
 * @param {string[]} args
 */
function isNexusKeyExportArgs(args) {
  if (!args.length || baseName(args[0]) !== KEY_EXPORT_SCRIPT) return false;
  const rest = args.slice(1);
  const middle = rest.slice(0, rest.length - KEY_EXPORT_TAIL.length);
  const tail = rest.slice(-KEY_EXPORT_TAIL.length);
  if (tail.length !== KEY_EXPORT_TAIL.length || tail.some((arg, i) => arg !== KEY_EXPORT_TAIL[i])) return false;
  return middle.length === 0 || (middle.length === 2 && middle[0] === "--home" && Boolean(middle[1]));
}

/**
 * @typedef {{ command: string, args: string[] }} CodexKeyExport
 */

/**
 * The export's own argv (entry point first): `args` itself when `command` is
 * Node, or what follows the recorded Node when `command` is the node finder
 * (`/bin/sh -c <script> <node> …`, see node-finder.mjs).
 * @param {string} command
 * @param {string[]} args
 */
export function keyExportEntryArgs(command, args) {
  return parseNodeFinderArgv(command, args)?.args ?? args;
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function isNexusCodexKeyExportArgv(keyExport) {
  if (!isRecord(keyExport)) return false;
  const { command, args } = keyExport;
  if (typeof command !== "string" || !command.trim()) return false;
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string")) return false;
  const finder = parseNodeFinderArgv(command, args);
  if (finder ? !isNodeBinary(finder.node) : !isNodeBinary(command)) return false;
  return isNexusKeyExportArgs(finder ? finder.args : args);
}

/**
 * Nexus's own `key export --stored-only` command in a gateway provider table,
 * or null when the table has none (no `gateway_oauth`, a user's own gateway
 * command, or a delivery other than the Fireworks key header). Any install
 * path of the entry point counts, so an upgrade can re-point a moved one.
 * @param {Record<string, unknown> | undefined} table
 * @returns {CodexKeyExport | null}
 */
export function codexNexusKeyExport(table) {
  const gateway = isRecord(table) ? table.gateway_oauth : null;
  if (!isRecord(gateway)) return null;
  const exportConfig = gateway.credential_export;
  const delivery = gateway.delivery;
  if (!isRecord(delivery) || !isNexusCodexKeyExportArgv(exportConfig)) return null;
  if (delivery.kind !== "header" || String(delivery.name ?? "").toLowerCase() !== CODEX_KEY_EXPORT_HEADER) return null;
  return { command: exportConfig.command, args: [...exportConfig.args] };
}

/**
 * Whether a ChatGPT-login provider table fetches its Fireworks key with Nexus's
 * own `key export` instead of holding it.
 * @param {Record<string, unknown> | undefined} table
 */
export function codexUsesKeyExport(table) {
  return Boolean(table && table.requires_openai_auth === true && codexNexusKeyExport(table));
}

/**
 * The `--home <dir>` target configured in a gateway provider table's Nexus key
 * export command, or "" when no `--home` flag is present (or the table does
 * not use Nexus's key export).
 * @param {Record<string, unknown> | undefined} table
 * @returns {string}
 */
export function codexKeyExportHome(table) {
  const keyExport = codexNexusKeyExport(table);
  if (!keyExport) return "";
  const entryArgs = keyExportEntryArgs(keyExport.command, keyExport.args);
  return entryArgs[1] === "--home" && typeof entryArgs[2] === "string"
    ? entryArgs[2]
    : "";
}

/** Whether two export commands are the same argv. */
export function sameCodexKeyExport(a, b) {
  return Boolean(a && b)
    && a.command === b.command
    && a.args.length === b.args.length
    && a.args.every((arg, i) => arg === b.args[i]);
}

/**
 * The `gateway_oauth` inline-table line for the provider table.
 * @param {CodexKeyExport} keyExport
 * @param {(value: string) => string} tomlString
 */
export function codexKeyExportLine(keyExport, tomlString) {
  const args = `[${keyExport.args.map((arg) => tomlString(arg)).join(", ")}]`;
  return "gateway_oauth = { "
    + `credential_export = { command = ${tomlString(keyExport.command)}, args = ${args}, timeout_ms = ${CODEX_KEY_EXPORT_TIMEOUT_MS} }, `
    + `delivery = { kind = "header", name = ${tomlString(CODEX_KEY_EXPORT_HEADER)}, scheme = ${tomlString(KEY_EXPORT_SCHEME)} } }`;
}

/** @param {string} file */
function isExecutableFile(file) {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Why Codex can't run Nexus's key export now (so every session would fail to
 * get the key), as a status note, or "" when it can. File checks only, no
 * process is started: the command, the entry point, and a Node to run it
 * (the recorded one, or any the node finder would fall back to).
 * @param {CodexKeyExport | null} keyExport
 * @param {{ env?: NodeJS.ProcessEnv, isExecutable?: (file: string) => boolean, exists?: (file: string) => boolean, hasNode?: typeof nodeFinderHasNode }} [options]
 */
export function codexKeyExportProblem(keyExport, {
  env = process.env,
  isExecutable = isExecutableFile,
  exists = existsSync,
  hasNode = nodeFinderHasNode,
} = {}) {
  if (!keyExport) return "";
  const finder = parseNodeFinderArgv(keyExport.command, keyExport.args);
  const entry = finder ? finder.args[0] : keyExport.args[0];
  let reason = "";
  if (!isExecutable(keyExport.command)) {
    reason = finder ? `${keyExport.command} is missing` : `the Node it runs (${keyExport.command}) is gone`;
  } else if (!entry || !exists(entry)) {
    reason = `the Nexus script it runs (${entry}) is gone`;
  } else if (finder && !hasNode(finder.node, { env, isExecutable })) {
    reason = "no Node.js is installed to run it";
  }
  return reason
    ? `Codex can't fetch your Fireworks key from Nexus: ${reason}. Run \`nexus codex on\` to repair it.`
    : "";
}

/**
 * Why this machine's Codex can't fetch the key itself, or "" when it can.
 * Every installed Codex that reads config.toml (the `codex` command, the
 * ChatGPT app's bundled one, and any other desktop app) must be new enough: an older one would not send
 * the key at all. An unreadable version counts as too old, and with no Codex
 * found the key stays in the config, as before.
 * @param {{ cli?: string, cliInstalled?: boolean, cliVersions?: string[], app?: string, appInstalled?: boolean, otherApps?: string[], env?: NodeJS.ProcessEnv }} versions
 *   `cliInstalled` defaults to whether `cli` has a version; `otherApps` lists
 *   the other installed desktop apps' versions ("" when unreadable).
 * @returns {"" | "disabled" | "unknown" | "old"}
 */
export function codexKeyExportBlocker({ cli = "", cliInstalled = Boolean(cli), cliVersions = cliInstalled ? [cli] : [], app = "", appInstalled = false, otherApps = [], env = process.env } = {}) {
  if (env[CODEX_KEY_EXPORT_ENV] === "0") return "disabled";
  const found = [...cliVersions, ...(appInstalled ? [app] : []), ...otherApps];
  if (!found.length) return "unknown";
  // A known old one wins over an unreadable one, so a downgrade is never masked.
  if (found.some((version) => version && compareVersions(version, CODEX_KEY_EXPORT_MIN_VERSION) < 0)) return "old";
  return found.some((version) => !version) ? "unknown" : "";
}

/**
 * The note `on` prints when the key had to stay in config.toml, or "". A
 * gateway that doesn't accept an exported key ("gateway") gets none: the
 * config is what it always was, and a later `on` or upgrade moves the key.
 * @param {"" | "disabled" | "custom" | "unknown" | "old" | "unstored" | "shellenv" | "gateway" | "unsupported"} blocker
 */
export function codexKeyInConfigNote(blocker) {
  switch (blocker) {
    case "old":
      return `Your Codex is older than ${CODEX_KEY_EXPORT_MIN_VERSION}, so your Fireworks key is saved in `
        + "Codex's config.toml. Update Codex, then run `nexus codex on` again to keep the key only in "
        + "Nexus's key store.";
    case "unknown":
      return "Couldn't read your Codex version, so your Fireworks key is saved in Codex's config.toml. "
        + `With Codex ${CODEX_KEY_EXPORT_MIN_VERSION} or newer installed, run \`nexus codex on\` again `
        + "to keep the key only in Nexus's key store.";
    case "shellenv":
      return "Your Fireworks key store needs settings from this shell (NEXUS_KEY_STORAGE or "
        + "KEYRING_FILE_MASTER_KEY) that Codex may not have when it starts outside it, so your "
        + "Fireworks key is saved in Codex's config.toml.";
    case "unstored":
      return "Your Fireworks key isn't in Nexus's key store, so it is saved in Codex's config.toml. "
        + "Run `nexus login`, then `nexus codex on` to keep it only in Nexus's key store.";
    default:
      return "";
  }
}

/**
 * The note `on` prints when a config that fetched the key with the export
 * goes back to holding it, so the change is never silent. Uses
 * codexKeyInConfigNote's reason when it has one.
 * @param {"" | "disabled" | "custom" | "unknown" | "old" | "unstored" | "shellenv" | "gateway" | "unsupported"} blocker
 */
export function codexKeyBackInConfigNote(blocker) {
  const reason = codexKeyInConfigNote(blocker);
  if (reason) return reason;
  const why = {
    disabled: "NEXUS_CODEX_KEY_EXPORT=0 is set",
    custom: "this is a custom Codex config path",
    gateway: "the Fireworks gateway doesn't accept the key the way Codex fetches it",
  }[blocker] ?? "Codex couldn't be set up to fetch it";
  return `Saved your Fireworks key in Codex's config.toml again: ${why}.`;
}
