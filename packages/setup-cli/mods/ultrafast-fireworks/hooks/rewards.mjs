/**
 * The account's Ultra-fast boost, as the banner mod reads it from the
 * account's Ultra-fast status: whether a window is running now, and for a
 * window a reward started, the reward's optional reason text (e.g. "You sent
 * 5M tokens!"). Read-only: the mod never acknowledges rewards.
 *
 * Plain functions with no I/O of their own: the mod hands
 * {@link fetchBoostStatus} its `$.http.fetch`, and tests hand it a stub.
 *
 * The key is the one `nexus claude on` wrote into Claude Code's user
 * settings, or the one Nexus's apiKeyHelper there prints, and requests go
 * only to the Fireworks gateway. For local testing,
 * `NEXUS_ULTRAFAST_MOCK_URL` points them at a loopback mock, and then a
 * placeholder key is sent, never the user's.
 */

export const FIREWORKS_GATEWAY_URL = "https://api.fireworks.ai";
/** The window source a reward starts; its `sourceId` is the reward's ID. */
export const POWERUP_SOURCE = "POWERUP";
/** Sent to a loopback mock instead of the user's key. */
export const MOCK_API_KEY = "nexus-ultrafast-mock";
/** How long one request may take before the check gives up on it. */
export const REQUEST_TIMEOUT_MS = 10_000;
/** Largest response body parsed; anything bigger is treated as no answer. */
export const MAX_RESPONSE_CHARS = 256 * 1024;
const MAX_REASON_LENGTH = 200;
const FIREWORKS_KEY_HEADER = "x-fireworks-api-key";

/** @typedef {{ active: boolean, activationId: string, activatedAt: number | null, expiresAt: number | null, reason: string }} BoostStatus */

export const INACTIVE = Object.freeze({ active: false, activationId: "", activatedAt: null, expiresAt: null, reason: "" });

function parseTime(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** Field names arrive in camelCase or snake_case; accept either. */
function field(object, camel, snake) {
  return object?.[camel] ?? object?.[snake];
}

function fireworksKeyOrEmpty(value) {
  return typeof value === "string" && value.trim().startsWith("fw_") ? value.trim() : "";
}

/**
 * The Fireworks key in a Claude Code settings `env`, where `nexus claude on`
 * puts it: an `X-Fireworks-Api-Key` line in `ANTHROPIC_CUSTOM_HEADERS`, or a
 * Fireworks key as the Anthropic key or token. "" when there is none.
 * @param {unknown} env
 */
export function fireworksKeyFromEnv(env) {
  if (!env || typeof env !== "object") return "";
  const headers = typeof env.ANTHROPIC_CUSTOM_HEADERS === "string" ? env.ANTHROPIC_CUSTOM_HEADERS : "";
  for (const line of headers.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon > 0 && line.slice(0, colon).trim().toLowerCase() === FIREWORKS_KEY_HEADER) {
      const fromHeader = fireworksKeyOrEmpty(line.slice(colon + 1));
      if (fromHeader) return fromHeader;
    }
  }
  return fireworksKeyOrEmpty(env.ANTHROPIC_API_KEY) || fireworksKeyOrEmpty(env.ANTHROPIC_AUTH_TOKEN);
}

/** How long a key Nexus's apiKeyHelper printed is reused: Claude Code's own refresh interval for it. */
export const HELPER_KEY_MS = 5 * 60_000;
/** The helper loads only Nexus's key store; give a slow, scanned disk room. */
export const HELPER_TIMEOUT_MS = 15_000;

// The first line of the node finder script `nexus claude on` writes
// (lib/system/node-finder.mjs): `/bin/sh -c <script> <node> <args…>`.
const NODE_FINDER_MARKER = "# nexus: run with this Node";
// Characters a shell would act on in a bare word.
const SHELL_OPERATORS = /[;&|<>()$`*?{}[\]!#~\r\n\\]/u;
const isWindowsDrivePath = (word) => /^[A-Za-z]:\\/u.test(word);
const isPosixAbsolutePath = (word) => /^\//u.test(word) && !/^\/\//u.test(word);
const isAbsolutePath = (word) => isPosixAbsolutePath(word) || isWindowsDrivePath(word);
const hasDotPathSegment = (word) => word.split(/[\\/]/u).some((segment) => segment === "." || segment === "..");
const baseName = (word) => word.split(/[\\/]/u).pop() ?? "";

/**
 * The words of an apiKeyHelper string as Nexus quotes them (bare, '…' with
 * the '\'' escape, "…"), or null when a quote is open or a bare word holds
 * anything a shell would act on.
 * @param {string} text
 */
function helperWords(text) {
  const words = [];
  let word = null;
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (c === " " || c === "\t") {
      if (word !== null) words.push(word);
      word = null;
      i += 1;
      continue;
    }
    word ??= "";
    if (c === "'" || c === "\"") {
      const close = text.indexOf(c, i + 1);
      if (close === -1) return null;
      word += text.slice(i + 1, close);
      i = close + 1;
    } else if (c === "\\" && text[i + 1] === "'") {
      // The \' in the '\'' escape POSIX quoting writes for a quote.
      word += "'";
      i += 2;
    } else if (SHELL_OPERATORS.test(c)) {
      return null;
    } else {
      word += c;
      i += 1;
    }
  }
  if (word !== null) words.push(word);
  return words;
}

/**
 * How a Windows helper starts (WINDOWS_NODE_ENV_CLEAR in
 * lib/system/node-finder.mjs; a parity test keeps the two equal).
 */
export const WINDOWS_NODE_ENV_CLEAR = 'set "NODE_OPTIONS=" & set "NODE_PATH=" & set "OPENSSL_CONF=" & set "OPENSSL_MODULES=" & set "OPENSSL_ENGINES=" & ';

/** A bare word cmd.exe passes through untouched (WINDOWS_BARE_WORD in lib/system/shell-words.mjs). */
export const WINDOWS_BARE = /^[A-Za-z0-9_.:-]+$/u;

/**
 * The words of a Windows helper as cmd.exe reads them, or null unless every
 * word is one Nexus writes: a bare safe word or a "…" string with no quote,
 * % or ! and no doubled or trailing backslash. cmd.exe treats ' and \ as
 * ordinary and ^ as an escape, so a word holding one unquoted isn't Nexus's.
 * @param {string} text
 * @returns {string[] | null}
 */
function windowsWords(text) {
  const words = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === " " || c === "\t") { i += 1; continue; }
    if (c === '"') {
      const close = text.indexOf('"', i + 1);
      if (close === -1) return null;
      const inside = text.slice(i + 1, close);
      if (/[%!\r\n]/u.test(inside) || inside.includes("\\\\") || inside.endsWith("\\")) return null;
      words.push(inside);
      i = close + 1;
      // cmd.exe and the C runtime join a quoted part with what follows.
      if (i < text.length && text[i] !== " " && text[i] !== "\t") return null;
      continue;
    }
    let end = i;
    while (end < text.length && text[end] !== " " && text[end] !== "\t") end += 1;
    const word = text.slice(i, end);
    if (!WINDOWS_BARE.test(word)) return null;
    words.push(word);
    i = end;
  }
  return words;
}

/**
 * The argv this mod runs for the key, or null: only an apiKeyHelper of the
 * exact shape `nexus claude on` writes (see lib/harnesses/claude/key-helper.mjs),
 * `<node> <…/nexus-key-export.mjs> [--home <dir>] key export --stored-only`,
 * directly, through the node finder, or after WINDOWS_NODE_ENV_CLEAR, with
 * every path absolute. The mod
 * runs the recorded Node itself, with no shell and no finder: nothing is
 * looked up on the session's PATH (a project's settings can set it), and a
 * Node that is gone gives no key rather than a search for another. A subset
 * of isNexusApiKeyHelper in lib/harnesses/claude/env-key.mjs; older helpers
 * that name a `nexus` command are left alone.
 * @param {unknown} settings Claude Code's user settings
 * @returns {string[] | null}
 */
export function nexusKeyHelperArgv(settings) {
  const helper = settings && typeof settings === "object" ? settings.apiKeyHelper : undefined;
  if (typeof helper !== "string" || !helper) return null;
  const text = helper.trim();
  // The Windows form: WINDOWS_NODE_ENV_CLEAR, then Node directly. The mod
  // runs that Node itself with those variables blank, so it drops the prefix.
  const windows = text.startsWith(WINDOWS_NODE_ENV_CLEAR);
  // cmd.exe expands % and ! even inside quotes; Nexus never writes them.
  const words = windows ? windowsWords(text.slice(WINDOWS_NODE_ENV_CLEAR.length)) : helperWords(text);
  if (!words?.length) return null;
  const finder = !windows && baseName(words[0]) === "sh" && words[1] === "-c" && String(words[2] ?? "").startsWith(NODE_FINDER_MARKER);
  if (finder && words[0] !== "/bin/sh") return null;
  const [node, script, ...rest] = finder ? words.slice(3) : words;
  if (!node || !isAbsolutePath(node) || (!finder && !/^node(?:\.exe)?$/iu.test(baseName(node)))) return null;
  if (!script || !isAbsolutePath(script) || baseName(script) !== "nexus-key-export.mjs") return null;
  // The Windows form: both are drive paths, as the CLI requires.
  if (windows && !(/^[A-Za-z]:\\/u.test(node) && /^[A-Za-z]:\\/u.test(script))) return null;
  const tail = rest[0] === "--home" ? rest.slice(2) : rest;
  if (rest[0] === "--home" && !(rest[1] && isAbsolutePath(rest[1]))) return null;
  if (tail.join(" ") !== "key export --stored-only") return null;
  return [node, script, ...rest];
}

export function hasConflictingApiKeyHelper(settings) {
  const helper = settings && typeof settings === "object" ? settings.apiKeyHelper : undefined;
  if (typeof helper !== "string") return false;
  const trimmed = helper.trim();
  if (!trimmed) return false;
  if (nexusKeyHelperArgv(settings)) return false;
  if (
    /(?:^|\s)key\s+export(?:\s|$)/u.test(trimmed)
    && /(?:^|[/\\])(?:fireconnect|nexus)(?:\.mjs|\.cmd)?['"]?(?:\s|$)/u.test(trimmed)
  ) {
    return false;
  }
  return true;
}

export function trustedWindowsDir(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim().replace(/\\+$/u, "");
  if (!trimmed || !isWindowsDrivePath(trimmed) || trimmed.includes("/") || trimmed.includes("\\\\")) return "";
  if (/[\r\n\u0000]/u.test(trimmed) || hasDotPathSegment(trimmed)) return "";
  return trimmed;
}

export function storedKeyExportScript(pluginRoot) {
  if (typeof pluginRoot !== "string") return "";
  const trimmed = pluginRoot.trim().replace(/[\\/]+$/u, "");
  if (!trimmed || !isAbsolutePath(trimmed) || hasDotPathSegment(trimmed) || /[\r\n\u0000]/u.test(trimmed)) {
    return "";
  }
  const isWindows = isWindowsDrivePath(trimmed);
  if (isWindows && trimmed.includes("\\\\")) return "";
  const match = isWindows
    ? /^(.*)[\\/]mods[\\/]ultrafast-fireworks$/u.exec(trimmed)
    : /^(.*)\/mods\/ultrafast-fireworks$/u.exec(trimmed);
  if (!match?.[1]) return "";
  const sep = isWindows ? "\\" : "/";
  const prefix = isWindows ? match[1].replaceAll("/", "\\") : match[1];
  if (isWindows && prefix.includes("\\\\")) return "";
  return `${prefix}${sep}bin${sep}nexus-key-export.mjs`;
}

function storedKeyExportScriptsFromPluginDirs(rawDirs) {
  if (typeof rawDirs !== "string" || !rawDirs.trim()) return [];
  const delimiter = rawDirs.includes(";") || isWindowsDrivePath(rawDirs.trim()) ? ";" : ":";
  const scripts = [];
  for (const entry of rawDirs.split(delimiter)) {
    const script = storedKeyExportScript(entry);
    if (script) scripts.push(script);
  }
  return scripts;
}

function parseRateHookCommand(cmd) {
  if (typeof cmd !== "string") return null;
  const trimmed = cmd.trim();
  if (!trimmed || /[\r\n\u0000]/u.test(trimmed)) return null;
  const looksWindows = /[A-Za-z]:\\/u.test(trimmed);
  let words = null;
  if (looksWindows) {
    words = windowsWords(trimmed);
    if (!words && !trimmed.includes('"') && !/[%^!\r\n]/u.test(trimmed)) {
      words = helperWords(trimmed);
    }
  } else {
    if (/"[^"]*[$`][^"]*"/u.test(trimmed)) return null;
    words = helperWords(trimmed);
  }
  if (!words || words.length < 2) return null;
  const [rawNode, script, ...rest] = words;
  if (!rawNode || !script) return null;
  const isBareNode = /^node(?:\.exe)?$/iu.test(rawNode);
  const isAbsNode = isAbsolutePath(rawNode) && !hasDotPathSegment(rawNode) && /^node(?:\.exe)?$/iu.test(baseName(rawNode));
  if (!isBareNode && !isAbsNode) return null;
  if (!isAbsolutePath(script) || hasDotPathSegment(script)) return null;
  const scriptIsWindows = isWindowsDrivePath(script);
  if (scriptIsWindows && (/[%!\r\n]/u.test(script) || script.includes("\\\\") || script.endsWith("\\"))) {
    return null;
  }
  const match = scriptIsWindows
    ? /^(.*)[\\/]bin[\\/]claude-rate-hook\.mjs$/u.exec(script)
    : /^(.*)\/bin\/claude-rate-hook\.mjs$/u.exec(script);
  if (!match?.[1]) return null;
  if (rest.length !== 0) {
    if (
      rest.length !== 2
      || rest[0] !== "--settings-path"
      || !isAbsolutePath(rest[1])
      || isWindowsDrivePath(rest[1]) !== scriptIsWindows
      || hasDotPathSegment(rest[1])
    ) {
      return null;
    }
  }
  let node = "";
  if (isAbsNode) {
    const nodeIsWindows = isWindowsDrivePath(rawNode);
    if (
      nodeIsWindows === scriptIsWindows
      && (!nodeIsWindows || (!/[%!\r\n]/u.test(rawNode) && !rawNode.includes("\\\\") && !rawNode.endsWith("\\")))
    ) {
      node = rawNode;
    }
  }
  const sep = scriptIsWindows ? "\\" : "/";
  const prefix = scriptIsWindows ? match[1].replaceAll("/", "\\") : match[1];
  if (scriptIsWindows && prefix.includes("\\\\")) return null;
  return {
    node,
    rateHookScript: script,
    exportScript: `${prefix}${sep}bin${sep}nexus-key-export.mjs`,
  };
}

function parsedRateHooks(settings) {
  const groups = settings?.hooks?.UserPromptSubmit;
  if (!Array.isArray(groups)) return [];
  const parsed = [];
  for (const group of groups) {
    const hooks = group && typeof group === "object" && Array.isArray(group.hooks) ? group.hooks : [];
    for (const hook of hooks) {
      const entry = parseRateHookCommand(hook?.command);
      if (entry) parsed.push(entry);
    }
  }
  return parsed;
}

function rateHookNodeCandidate(settings, expectedRateHookScript) {
  if (!expectedRateHookScript) return "";
  const isWindows = isWindowsDrivePath(expectedRateHookScript);
  const normalize = (p) => {
    const slashed = p.replaceAll("\\", "/");
    return isWindows ? slashed.toLowerCase() : slashed;
  };
  const expected = normalize(expectedRateHookScript);
  for (const entry of parsedRateHooks(settings)) {
    if (entry.node && normalize(entry.rateHookScript) === expected) {
      return entry.node;
    }
  }
  return "";
}

export function storedKeyHelperArgvCandidates({ pluginRoot, home, settings = null } = {}) {
  const rawHome = typeof home === "string" ? home.trim() : "";
  if (!rawHome || /[\r\n\u0000]/u.test(rawHome) || hasDotPathSegment(rawHome)) return [];
  const homeIsWindows = isWindowsDrivePath(rawHome);
  const resolvedHome = homeIsWindows ? trustedWindowsDir(rawHome) : (isPosixAbsolutePath(rawHome) ? rawHome : "");
  if (!resolvedHome) return [];

  const scripts = [];
  const seen = new Set();
  const addScript = (script) => {
    if (!script || isWindowsDrivePath(script) !== homeIsWindows) return;
    const key = homeIsWindows ? script.toLowerCase() : script;
    if (seen.has(key)) return;
    seen.add(key);
    scripts.push(script);
  };

  addScript(storedKeyExportScript(pluginRoot));
  for (const entry of parsedRateHooks(settings)) {
    addScript(entry.exportScript);
  }
  for (const script of storedKeyExportScriptsFromPluginDirs(settings?.env?.CLAUDE_CODE_PLUGIN_DIRS)) {
    addScript(script);
  }

  return scripts.map((script) => {
    const expectedRateHookScript = script.replace(/nexus-key-export\.mjs$/u, "claude-rate-hook.mjs");
    const node = rateHookNodeCandidate(settings, expectedRateHookScript);
    return [node, script, "--home", resolvedHome, "key", "export", "--stored-only"];
  });
}

export function storedKeyHelperArgv(options = {}) {
  return storedKeyHelperArgvCandidates(options)[0] ?? null;
}

/** Node 22+ is what Nexus runs on (package.json engines). */
const MIN_NODE_MAJOR = 22;

function sortedSupportedNvmVersions(versions) {
  if (!Array.isArray(versions)) return [];
  return versions
    .map((name) => ({ name: String(name), parts: /^v(\d+)\.(\d+)\.(\d+)$/u.exec(String(name)) }))
    .filter(({ parts }) => parts && Number(parts[1]) >= MIN_NODE_MAJOR)
    .sort((a, b) => [1, 2, 3].reduce((order, i) => order || Number(b.parts[i]) - Number(a.parts[i]), 0))
    .map(({ name }) => name);
}

function dedupeWindowsPaths(paths) {
  const seen = new Set();
  const unique = [];
  for (const candidate of paths) {
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(candidate);
  }
  return unique;
}

/**
 * The Node binaries the mod may run the export with, in order: the one the
 * helper names, then, for when that version was removed, Nodes in places
 * only the user writes: their nvm versions (22+, newest first) and fnm's
 * default under the home the helper names, then Homebrew's and the system's.
 * Never the session's PATH or environment, which a project's settings can
 * set. A Windows helper naming its own Node keeps that fixed path; when the
 * stored-key fallback has no recorded Node on Windows, it checks trusted
 * per-user (AppData Programs/nvm/fnm, Scoop) and Program Files locations.
 * @param {string[]} argv from nexusKeyHelperArgv or storedKeyHelperArgv
 * @param {{
 *   nvmVersions?: string[],
 *   programFiles?: string[],
 *   localAppData?: string,
 *   appData?: string,
 *   localNvmVersions?: string[],
 *   roamingNvmVersions?: string[],
 * }} [options]
 * @returns {string[]}
 */
export function helperNodeCandidates(
  argv,
  {
    nvmVersions = [],
    programFiles = [],
    localAppData = "",
    appData = "",
    localNvmVersions = [],
    roamingNvmVersions = [],
  } = {},
) {
  const [node, script = ""] = Array.isArray(argv) ? argv : [];
  if (node && isWindowsDrivePath(node)) return [node];
  if (!node && isWindowsDrivePath(script)) {
    const homeAt = argv.indexOf("--home");
    const winHome = trustedWindowsDir(homeAt > 0 ? argv[homeAt + 1] ?? "" : "");
    const resolvedLocalAppData = trustedWindowsDir(localAppData)
      || (winHome ? `${winHome}\\AppData\\Local` : "");
    const resolvedAppData = trustedWindowsDir(appData)
      || (winHome ? `${winHome}\\AppData\\Roaming` : "");
    const candidates = [];
    if (resolvedLocalAppData) {
      candidates.push(`${resolvedLocalAppData}\\Programs\\nodejs\\node.exe`);
      for (const name of sortedSupportedNvmVersions(localNvmVersions)) {
        candidates.push(`${resolvedLocalAppData}\\nvm\\${name}\\node.exe`);
      }
    }
    if (resolvedAppData) {
      for (const name of sortedSupportedNvmVersions(roamingNvmVersions)) {
        candidates.push(`${resolvedAppData}\\nvm\\${name}\\node.exe`);
      }
      candidates.push(`${resolvedAppData}\\fnm\\aliases\\default\\node.exe`);
    }
    if (resolvedLocalAppData) {
      candidates.push(`${resolvedLocalAppData}\\fnm\\aliases\\default\\node.exe`);
    }
    if (winHome) {
      candidates.push(
        `${winHome}\\scoop\\apps\\nodejs\\current\\node.exe`,
        `${winHome}\\scoop\\apps\\nodejs-lts\\current\\node.exe`,
      );
    }
    const trustedProgramFiles = (Array.isArray(programFiles) ? programFiles : [])
      .map(trustedWindowsDir)
      .filter(Boolean);
    for (const root of [...trustedProgramFiles, "C:\\Program Files", "C:\\Program Files (x86)"]) {
      candidates.push(`${root}\\nodejs\\node.exe`);
    }
    return dedupeWindowsPaths(candidates);
  }
  if (!node && !script) return [];
  const homeAt = argv.indexOf("--home");
  const home = homeAt > 0 ? argv[homeAt + 1] ?? "" : "";
  const candidates = node ? [node] : [];
  if (home && isPosixAbsolutePath(home) && !hasDotPathSegment(home)) {
    for (const name of sortedSupportedNvmVersions(nvmVersions)) {
      candidates.push(`${home}/.nvm/versions/node/${name}/bin/node`);
    }
    candidates.push(`${home}/.local/share/fnm/aliases/default/bin/node`);
    candidates.push(`${home}/Library/Application Support/fnm/aliases/default/bin/node`);
  }
  candidates.push("/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node");
  return [...new Set(candidates)];
}

/**
 * The Fireworks key a helper printed, or "" for anything else.
 * @param {unknown} stdout
 */
export function keyFromHelperOutput(stdout) {
  return fireworksKeyOrEmpty(stdout);
}

/**
 * @typedef {{ argv: string[], key: string, at: number, outcome: string }} HelperKeyCache
 */

/**
 * Set blank for the helper's Node: the variables that would load code into
 * it (NODE_CODE_LOADING_ENV in lib/system/node-finder.mjs; a parity test
 * keeps the two lists equal).
 */
export const HELPER_BLANK_ENV = Object.freeze(Object.fromEntries([
  "NODE_OPTIONS",
  "NODE_PATH",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
  "BASH_ENV",
  "ENV",
  "OPENSSL_CONF",
  "OPENSSL_MODULES",
  "OPENSSL_ENGINES",
].map((name) => [name, ""])));

/** Most Nodes one check tries for the helper (each can take HELPER_TIMEOUT_MS). */
export const HELPER_MAX_NODES = 4;

export function sameHelperArgv(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((word, i) => word === b[i]);
}

export function currentHelperKey(cache, argv, now, maxAgeMs = HELPER_KEY_MS) {
  if (!cache || !argv || now < cache.at || now - cache.at >= maxAgeMs) return null;
  return sameHelperArgv(cache.argv, argv) ? cache : null;
}

function raceWithHelperTimer(fn, timeoutMs, after) {
  if (!(timeoutMs > 0)) {
    return Promise.resolve({ timedOut: true, ok: false, value: undefined });
  }
  if (typeof after !== "function") {
    return Promise.resolve()
      .then(fn)
      .then(
        (value) => ({ timedOut: false, ok: true, value }),
        () => ({ timedOut: false, ok: false, value: undefined }),
      );
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try {
        timer?.cancel?.();
      } catch {}
      resolve(result);
    };
    try {
      timer = after(timeoutMs, () => finish({ timedOut: true, ok: false, value: undefined }));
    } catch {
      finish({ timedOut: true, ok: false, value: undefined });
      return;
    }
    Promise.resolve()
      .then(fn)
      .then(
        (value) => finish({ timedOut: false, ok: true, value }),
        () => finish({ timedOut: false, ok: false, value: undefined }),
      );
  });
}

/**
 * The key Nexus's export prints when run as `argv` (from nexusKeyHelperArgv)
 * through `run` (the mod's `$.process.run`, no shell), or the one `cache`
 * holds for that same argv from under `maxAgeMs` ago. With `nodes` (the
 * existing helperNodeCandidates, or a function that looks them up, called
 * only when the helper runs), each runs in turn in argv[0]'s place until
 * one prints a key, so an old or broken Node earlier in the list doesn't
 * hide a working one; at most HELPER_MAX_NODES. `outcome` says why there is
 * no key ("" when there is one); it never holds the key. Never rejects.
 * @param {{
 *   run: (argv: string[], init: { timeoutMs: number, env: Record<string, string> }) => Promise<{ exitCode: number, stdout: string }>,
 *   argv: string[],
 *   nodes?: string[] | (() => Promise<string[]>),
 *   now: number,
 *   cache?: HelperKeyCache | null,
 *   timeoutMs?: number,
 *   maxAgeMs?: number,
 *   readOnly?: boolean,
 *   clock?: (() => number | Promise<number>) | null,
 *   after?: ((ms: number, fn: () => void) => { cancel?: () => void }) | null,
 * }} options
 * @returns {Promise<{ key: string, outcome: string, cache: HelperKeyCache }>}
 */
export async function keyFromNexusHelper({
  run,
  argv,
  nodes = [argv[0]],
  now,
  cache = null,
  timeoutMs = HELPER_TIMEOUT_MS,
  maxAgeMs = HELPER_KEY_MS,
  readOnly = false,
  clock = null,
  after = null,
}) {
  if (currentHelperKey(cache, argv, now, maxAgeMs)) {
    return { key: cache.key, outcome: cache.outcome, cache };
  }
  const timedOutOutcome = "Nexus's key helper didn't finish";
  if (!(timeoutMs > 0)) {
    return { key: "", outcome: timedOutOutcome, cache: { argv: [...argv], key: "", at: now, outcome: timedOutOutcome } };
  }
  const readClock = async (fallback) => {
    if (typeof clock !== "function") return fallback;
    try {
      const current = await clock();
      return Number.isFinite(current) ? current : fallback;
    } catch {
      return fallback;
    }
  };
  const start = await readClock(now);
  const deadline = start + timeoutMs;
  const remainingMs = async () => (
    typeof clock === "function" ? deadline - (await readClock(start)) : timeoutMs
  );

  let key = "";
  let outcome = "no Node.js found to run Nexus's key helper";
  let list = [];
  if (typeof nodes === "function") {
    const budget = await remainingMs();
    if (budget <= 0) {
      return { key: "", outcome: timedOutOutcome, cache: { argv: [...argv], key: "", at: now, outcome: timedOutOutcome } };
    }
    const lookedUp = await raceWithHelperTimer(() => nodes(), budget, after);
    if (lookedUp.timedOut) {
      return { key: "", outcome: timedOutOutcome, cache: { argv: [...argv], key: "", at: now, outcome: timedOutOutcome } };
    }
    list = lookedUp.ok ? lookedUp.value : [];
  } else {
    list = nodes;
  }

  const tail = readOnly ? [...argv.slice(1), "--read-only"] : argv.slice(1);
  for (const node of (Array.isArray(list) ? list : []).filter(Boolean).slice(0, HELPER_MAX_NODES)) {
    const budget = await remainingMs();
    if (budget <= 0) {
      outcome = timedOutOutcome;
      break;
    }
    const attempt = await runHelperOnce(run, [node, ...tail], budget, after, readOnly);
    key = attempt.key;
    outcome = attempt.outcome;
    if (key || attempt.timedOut || attempt.stopRetrying) break;
  }
  const next = { argv: [...argv], key, at: now, outcome };
  return { key, outcome, cache: next };
}

/**
 * One run of the helper: its key, or "" and why.
 * @param {(argv: string[], init: { timeoutMs: number, env: Record<string, string> }) => Promise<{ exitCode: number, stdout: string, stderr?: string }>} run
 * @param {string[]} argv
 * @param {number} timeoutMs
 * @param {((ms: number, fn: () => void) => { cancel?: () => void }) | null} [after]
 * @param {boolean} [readOnly]
 */
async function runHelperOnce(run, argv, timeoutMs, after = null, readOnly = false) {
  // Blank, so a project's settings can't load code into this Node.
  const raced = await raceWithHelperTimer(
    () => run([...argv], { timeoutMs, env: { ...HELPER_BLANK_ENV } }),
    timeoutMs,
    after,
  );
  if (raced.timedOut) {
    return { key: "", outcome: "Nexus's key helper didn't finish", timedOut: true, stopRetrying: false };
  }
  if (!raced.ok) {
    return { key: "", outcome: "Nexus's key helper didn't finish", timedOut: false, stopRetrying: false };
  }
  const result = raced.value;
  if (result?.exitCode !== 0) {
    const stderr = typeof result?.stderr === "string" ? result.stderr : "";
    if (stderr.includes("No Fireworks API key found")) {
      return { key: "", outcome: "Nexus's key helper printed no Fireworks key", timedOut: false, stopRetrying: true };
    }
    if (readOnly && stderr.includes("usage: nexus-key-export")) {
      return { key: "", outcome: "Nexus's key helper does not support --read-only", timedOut: false, stopRetrying: true };
    }
    return { key: "", outcome: `Nexus's key helper exited ${result?.exitCode ?? "without a code"}`, timedOut: false, stopRetrying: false };
  }
  const key = keyFromHelperOutput(result.stdout);
  return { key, outcome: key ? "" : "Nexus's key helper printed no Fireworks key", timedOut: false, stopRetrying: false };
}

/**
 * The loopback mock's origin when `value` names one (http or https on
 * localhost, 127.0.0.0/8 or ::1), else null.
 * @param {unknown} value
 */
export function mockOrigin(value) {
  try {
    const url = new URL(String(value ?? "").trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const loopback = host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host);
    return loopback ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * Backend text goes to the user's terminal: keep one line of printable text,
 * with no escape or control characters (C0, C1, DEL, line/paragraph
 * separators, bidi overrides).
 */
export function sanitizeReason(value) {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_REASON_LENGTH);
}

/**
 * The running window in an Ultra-fast status response, on this machine's
 * clock: the server's window times shifted by how far its `readTime` is from
 * `now`. Null when Ultra-fast isn't offered or no window is running.
 * `serverStart` is the start on the server's clock, unshifted: the shift
 * changes a little with every read, so only this one is stable enough to
 * identify the window.
 * @returns {{ id: string, source: string, sourceId: string, start: number | null, serverStart: number | null, end: number | null } | null}
 */
export function runningWindow(response, now) {
  if (!response || typeof response !== "object") return null;
  if (field(response, "featureAvailable", "feature_available") !== true) return null;
  const window = field(response, "activeWindow", "active_window");
  if (!window || typeof window !== "object") return null;
  const readTime = parseTime(field(response, "readTime", "read_time"));
  const skew = readTime == null ? 0 : now - readTime;
  const shift = (time) => (time == null ? null : time + skew);
  const serverStart = parseTime(field(window, "startTime", "start_time"));
  const start = shift(serverStart);
  const end = shift(parseTime(field(window, "endTime", "end_time")));
  if (end != null && end <= now) return null;
  return {
    id: String(field(window, "windowId", "window_id") ?? ""),
    source: String(window.source ?? ""),
    sourceId: String(field(window, "sourceId", "source_id") ?? ""),
    start,
    serverStart,
    end,
  };
}

/**
 * The reason text of the reward that started a POWERUP window, from a
 * rewards-list response; "" when the window has another source, the reward
 * isn't listed, or the server gave no reason (it is optional).
 */
export function windowRewardReason(response, window) {
  if (window?.source !== POWERUP_SOURCE || !window.sourceId) return "";
  const rewards = field(response, "nexusUltrafastRewards", "nexus_ultrafast_rewards");
  if (!Array.isArray(rewards)) return "";
  const reward = rewards.find((r) => typeof r?.name === "string" && r.name.endsWith(`/${window.sourceId}`));
  return sanitizeReason(reward?.reason);
}

/** A 4xx other than 429: the gateway answered, and asking again won't change it. */
function isDefiniteRefusal(status) {
  return status >= 400 && status < 500 && status !== 429;
}

/**
 * A short fingerprint of where a key is sent and the key, so a cached account
 * ID is reused only for the same key. FNV-1a: it only has to notice a change,
 * and the cache never leaves memory.
 */
function fingerprint(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${text.length}:${hash.toString(16)}`;
}

class Timeout extends Error {}

/**
 * `fetch` with a deadline: a request that hasn't answered within `ms` rejects
 * with {@link Timeout}, and its late answer settles unobserved. `after` is the
 * caller's scheduler (the mod passes `$.clock.after`), defaulting to
 * `setTimeout`.
 */
function withDeadline(fetch, ms, after) {
  const schedule = after ?? ((wait, fn) => {
    const id = setTimeout(fn, wait);
    return { cancel: () => clearTimeout(id) };
  });
  return (url, init) =>
    new Promise((resolve, reject) => {
      const timer = schedule(ms, () => reject(new Timeout()));
      Promise.resolve()
        .then(() => fetch(url, init))
        .then(
          (value) => {
            timer?.cancel?.();
            resolve(value);
          },
          (error) => {
            timer?.cancel?.();
            reject(error);
          },
        );
    });
}

/**
 * Identifies the key (and the loopback mock, when one is set) a status was
 * fetched with, so a cached status is only reused for that same key. "" when
 * there is neither: nothing cached may be reused then.
 * @param {string} key
 * @param {unknown} mockUrl
 */
export function keyFingerprint(key, mockUrl) {
  const mock = mockOrigin(mockUrl) ?? "";
  if (!key && !mock) return "";
  return fingerprint(`${mock}\n${key}`);
}

function parseBody(response) {
  const text = typeof response?.text === "string" ? response.text : "";
  if (!response?.ok || text.length > MAX_RESPONSE_CHARS) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Fetch the account's boost. Never throws.
 *
 * Answers the status, {@link INACTIVE} for a definite "no" (Ultra-fast not
 * offered, no window running, or a 4xx such as FAILED_PRECONDITION for an
 * account that isn't a Nexus account), or null when there was no answer
 * (network, 429, 5xx such as UNAVAILABLE, a key that didn't verify), so the
 * caller keeps what it last showed and tries again later.
 * @param {{
 *   fetch: (url: string, init: { headers: Record<string, string> }) => Promise<{ status: number, ok: boolean, headers: Record<string, string>, text: string }>,
 *   key: string,
 *   mockUrl?: unknown,
 *   now: number,
 *   outcome?: { text?: string, status?: number },
 *   cache?: { fingerprint?: string, accountId?: string },
 *   timeoutMs?: number,
 *   after?: (ms: number, fn: () => void) => { cancel(): void },
 * }} options Each request gets `timeoutMs` (default
 *   {@link REQUEST_TIMEOUT_MS}) to answer, timed with `after`; a request that
 *   doesn't answer counts as no answer, so the check always finishes. `outcome.text` is set to one line saying how the check ended,
 *   e.g. "no key in user settings" or "status answered 404", for
 *   `/ultrafast-demo stats`; it never holds the key. `outcome.status` is the
 *   status route's HTTP status, when it answered. `cache` keeps the account
 *   ID between checks (the caller holds it in memory only), so a check with
 *   the same key skips `/verifyApiKey`; a 401 or 403 from the status route
 *   drops it.
 * @returns {Promise<BoostStatus | null>}
 */
export async function fetchBoostStatus({ fetch: rawFetch, key, mockUrl, now, outcome = {}, cache = {}, timeoutMs = REQUEST_TIMEOUT_MS, after }) {
  const done = (text, result) => {
    outcome.text = text;
    return result;
  };
  const fetch = withDeadline(rawFetch, timeoutMs, after);
  try {
    const mock = mockOrigin(mockUrl);
    const base = mock ?? FIREWORKS_GATEWAY_URL;
    const bearer = mock ? MOCK_API_KEY : key;
    if (!bearer) return done("no Fireworks key in the user settings", null);
    const headers = { Authorization: `Bearer ${bearer}` };
    // A key's account never changes, so ask for it once per key.
    const print = fingerprint(`${base}\n${bearer}`);
    let accountId = cache.fingerprint === print ? cache.accountId ?? "" : "";
    if (!accountId) {
      const verified = await fetch(`${base}/verifyApiKey`, { headers });
      accountId = String(verified?.headers?.["x-fireworks-account-id"] ?? "").trim().replace(/^accounts\//, "");
      if (!verified?.ok || !accountId) return done(`key check answered ${verified?.status ?? "nothing"}`, null);
      cache.fingerprint = print;
      cache.accountId = accountId;
    }
    const account = `${base}/v1/accounts/${encodeURIComponent(accountId)}`;
    const status = await fetch(`${account}/nexusUltrafastStatus`, { headers });
    if (typeof status?.status === "number") outcome.status = status.status;
    if (status?.status === 401 || status?.status === 403) {
      cache.fingerprint = undefined;
      cache.accountId = undefined;
    }
    if (isDefiniteRefusal(status?.status)) return done(`status answered ${status.status}: no boost`, { ...INACTIVE });
    const body = parseBody(status);
    if (!body) return done(`status answered ${status?.status ?? "nothing"}: kept the last status`, null);
    const window = runningWindow(body, now);
    if (!window) return done("no Ultra-fast window running", { ...INACTIVE });
    // The reason is decoration: without it the banner still shows.
    let reason = "";
    if (window.source === POWERUP_SOURCE && window.sourceId) {
      try {
        reason = windowRewardReason(parseBody(await fetch(`${account}/nexusUltrafastRewards?pageSize=50`, { headers })), window);
      } catch {}
    }
    outcome.text = `boost on until ${new Date(window.end ?? now).toISOString()}`;
    return {
      active: true,
      // Keyed on the server's start, not the shifted one, so a window without
      // an ID keeps one ID across checks and the banner plays once.
      activationId: (window.id || [window.source, window.sourceId, window.serverStart ?? ""].filter((part) => part !== "").join("@")).slice(0, 256),
      activatedAt: window.start,
      expiresAt: window.end,
      reason,
    };
  } catch (error) {
    if (error instanceof Timeout) return done(`no answer within ${Math.round(timeoutMs / 1000)}s`, null);
    return done("no answer (network error)", null);
  }
}
