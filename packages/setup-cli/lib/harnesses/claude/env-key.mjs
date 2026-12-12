/**
 * Dependency-light Claude Code environment key & helper ownership checks.
 * Shared by `core.mjs`, `statusline.mjs`, and `credit-standing.mjs` so the
 * status-line hot path stays free of heavy harness/config imports while using
 * the exact same precedence rules.
 */

import { fireworksKeyFromCustomHeaders } from "../../firerouter/custom-headers.mjs";
import { fireworksKeyOrEmpty, isFireworksShapedKey } from "../../keys/key-type.mjs";
import { parseNodeFinderArgv, withoutWindowsNodeEnvClear } from "../../system/node-finder.mjs";
import { shellWords, windowsHelperWords } from "../../system/shell-words.mjs";

/**
 * Extract the active Fireworks key from Claude Code's settings environment:
 * the `X-Fireworks-Api-Key` line inside `ANTHROPIC_CUSTOM_HEADERS` first
 * (matching the gateway header precedence in `firerouter/core.mjs` and
 * `resolveClaudeAuthState`), then `ANTHROPIC_API_KEY`, then `ANTHROPIC_AUTH_TOKEN`.
 * @param {{ env?: NodeJS.ProcessEnv | Record<string, string | undefined> }} [options]
 * @returns {string}
 */
export function claudeFireworksKeyFrom({ env = {} } = {}) {
  // X-Fireworks-Api-Key wins on the gateway over any x-api-key / Authorization
  // injected from ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN.
  return fireworksKeyOrEmpty(fireworksKeyFromCustomHeaders(env.ANTHROPIC_CUSTOM_HEADERS))
    || fireworksKeyOrEmpty(env.ANTHROPIC_API_KEY)
    || fireworksKeyOrEmpty(env.ANTHROPIC_AUTH_TOKEN);
}

/**
 * Whether `value` is an Anthropic credential of the user's own in Claude
 * Code's settings env, not a Fireworks key or the `fireconnect` sentinel an
 * earlier Nexus wrote. Older releases also wrote Fire Pass (fpk_) keys; never
 * one of those either. Shared by `on` and the upgrade re-`on` check.
 * @param {unknown} value
 */
export function isNativeClaudeCredential(value) {
  const key = typeof value === "string" ? value.trim() : "";
  return Boolean(key) && key !== "fireconnect" && !isFireworksShapedKey(key) && !key.startsWith("fpk_");
}

/**
 * Whether `helper` is Nexus's own apiKeyHelper — the one recorded at `on`, a
 * `nexus`/`fireconnect` `key export` command, or Node running the lean
 * `nexus-key-export.mjs` for `key export` — rather than the user's.
 * @param {unknown} helper
 * @param {{ managedApiKeyHelper?: string }} [state]
 * @returns {boolean}
 */
export function isNexusApiKeyHelper(helper, state = {}) {
  if (typeof helper !== "string" || !helper) {
    return false;
  }
  if (state.managedApiKeyHelper && helper === state.managedApiKeyHelper) {
    return true;
  }
  if (!/(?:^|\s)key\s+export(?:\s|$)/.test(helper)) {
    return false;
  }
  return /(?:^|[/\\])(?:fireconnect|nexus)(?:\.mjs|\.cmd)?['"]?(?:\s|$)/.test(helper)
    || runsLeanExporter(helper);
}

/**
 * Whether `args` is the exporter's own argument shape,
 * `[--home <dir>] key export --stored-only` (bin/nexus-key-export.mjs
 * rejects anything else).
 * @param {string[]} args
 */
export function isLeanExporterTail(args) {
  const rest = args[0] === "--home" && args[1] ? args.slice(2) : args;
  return rest.join(" ") === "key export --stored-only" && rest.length === 3;
}

/**
 * Whether `helper` runs the lean `nexus-key-export.mjs` as Node's script:
 * Node first (or the node finder, `/bin/sh -c <script> <node> …`), then the
 * exporter with exactly its argument shape, and nothing else for the shell
 * to do (no pipeline or redirect). Only naming it in an argument of some
 * other program, or wrapping it, doesn't count.
 * @param {string} helper
 */
const WINDOWS_ABSOLUTE = /^[A-Za-z]:\\/u;

function runsLeanExporter(helper) {
  const text = helper.trim();
  // On Windows: WINDOWS_NODE_ENV_CLEAR, then Node directly.
  const windows = withoutWindowsNodeEnvClear(text);
  const words = windows === null ? shellWords(text) : windowsHelperWords(windows);
  if (!words?.length) return false;
  const finder = windows === null ? parseNodeFinderArgv(words[0], words.slice(1)) : null;
  const node = finder ? finder.node : words[0];
  const [script = "", ...tail] = finder ? finder.args : words.slice(1);
  const isNode = finder !== null || /^node(?:\.exe)?$/iu.test(node.split(/[\\/]/u).pop() ?? "");
  // The Windows form runs from the project folder: Node and the script it
  // names must be absolute (a drive path), as `on` writes them.
  if (windows !== null && !(WINDOWS_ABSOLUTE.test(node) && WINDOWS_ABSOLUTE.test(script))) return false;
  return isNode && /(?:^|[\\/])nexus-key-export\.mjs$/u.test(script) && isLeanExporterTail(tail);
}

/**
 * The Fireworks hostname `baseUrl` points at (fireworks.ai or a subdomain),
 * or "" for anything else. Shared by ownership checks in core.mjs and
 * key-helper.mjs so a routing-host rule lands in one place.
 * @param {unknown} baseUrl
 * @returns {string}
 */
export function fireworksHostnameFromBaseUrl(baseUrl) {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) {
    return "";
  }
  try {
    const hostname = new URL(baseUrl).hostname.toLowerCase();
    return hostname === "fireworks.ai" || hostname.endsWith(".fireworks.ai")
      ? hostname
      : "";
  } catch {
    return "";
  }
}
