/**
 * Dependency-light: shared by `core.mjs`, `statusline.mjs`, and
 * `credit-standing.mjs` so the status-line hot path stays free of heavy
 * harness/config imports while using the exact same precedence rules.
 */

import { fireworksKeyFromCustomHeaders } from "../../firerouter/custom-headers.mjs";
import { fireworksKeyOrEmpty, isFireworksShapedKey } from "../../keys/key-type.mjs";
import { isNodeBinary, parseNodeFinderArgv, withoutWindowsNodeEnvClear } from "../../system/node-finder.mjs";
import { shellWords, windowsHelperWords } from "../../system/shell-words.mjs";

/**
 * `X-Fireworks-Api-Key` wins on the gateway over any x-api-key /
 * Authorization injected from `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`
 * (same precedence as `resolveClaudeAuthState`).
 * @param {{ env?: NodeJS.ProcessEnv | Record<string, string | undefined> }} [options]
 * @returns {string}
 */
export function claudeFireworksKeyFrom({ env = {} } = {}) {
  return fireworksKeyOrEmpty(fireworksKeyFromCustomHeaders(env.ANTHROPIC_CUSTOM_HEADERS))
    || fireworksKeyOrEmpty(env.ANTHROPIC_API_KEY)
    || fireworksKeyOrEmpty(env.ANTHROPIC_AUTH_TOKEN);
}

/**
 * `fireconnect` is the sentinel an earlier Nexus wrote; older releases also
 * wrote Fire Pass (fpk_) keys.
 * @param {unknown} value
 */
export function isNativeClaudeCredential(value) {
  const key = typeof value === "string" ? value.trim() : "";
  return Boolean(key) && key !== "fireconnect" && !isFireworksShapedKey(key) && !key.startsWith("fpk_");
}

/**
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
 * `[--home <dir>] key export --stored-only`: bin/nexus-key-export.mjs
 * rejects anything else.
 * @param {string[]} args
 */
export function isLeanExporterTail(args) {
  const rest = args[0] === "--home" && args[1] ? args.slice(2) : args;
  return rest.join(" ") === "key export --stored-only" && rest.length === 3;
}

const WINDOWS_ABSOLUTE = /^[A-Za-z]:\\/u;

/**
 * Naming the exporter in an argument of some other program, or wrapping it
 * (pipeline, redirect), doesn't count.
 * @param {unknown} helper
 */
export function runsLeanExporter(helper) {
  if (typeof helper !== "string") return false;
  const text = helper.trim();
  // On Windows: WINDOWS_NODE_ENV_CLEAR, then Node directly.
  const windows = withoutWindowsNodeEnvClear(text);
  const words = windows === null ? shellWords(text) : windowsHelperWords(windows);
  if (!words?.length) return false;
  const finder = windows === null ? parseNodeFinderArgv(words[0], words.slice(1)) : null;
  const node = finder ? finder.node : words[0];
  const [script = "", ...tail] = finder ? finder.args : words.slice(1);
  // The Windows form runs from the project folder: Node and the script it
  // names must be absolute (a drive path), as `on` writes them.
  if (windows !== null && !(WINDOWS_ABSOLUTE.test(node) && WINDOWS_ABSOLUTE.test(script))) return false;
  return isNodeBinary(node) && /(?:^|[\\/])nexus-key-export\.mjs$/u.test(script) && isLeanExporterTail(tail);
}

/**
 * Shared by ownership checks in core.mjs and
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
