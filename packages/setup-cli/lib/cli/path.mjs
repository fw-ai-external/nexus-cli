import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { stableNodeExec } from "../system/node-exec.mjs";
import { nodeFinderArgv } from "../system/node-finder.mjs";

/**
 * Absolute path to the Nexus CLI entrypoint for apiKeyHelper / shell hooks.
 * Follows symlinks so an npm-global launcher pointing at `nexus.mjs` is
 * recognized as a Node entrypoint (apiKeyHelper must invoke `node … key export`
 * when `node` is not on the subprocess PATH — e.g. Claude Code's apiKeyHelper).
 * @param {string} [home]
 */
export function resolveCliPath(home = process.env.HOME ?? "") {
  const launcher = home ? path.join(home, ".local/bin/nexus") : "";
  if (launcher && existsSync(launcher)) {
    return realpath(launcher);
  }

  const argvPath = process.argv[1];
  if (argvPath && existsSync(argvPath)) {
    return realpath(path.resolve(argvPath));
  }

  return fileURLToPath(new URL("../../bin/nexus.mjs", import.meta.url));
}

/**
 * Shell command that prints the Fireworks API key to stdout.
 * apiKeyHelper subprocesses (e.g. Claude Code) often run with a minimal
 * environment — no HOME and no FIREWORKS_API_KEY — so embed `--home`.
 * @param {string} [home]
 */
export function keyExportCommand(home = process.env.HOME ?? "") {
  const cliPath = resolveCliPath(home);
  const homeFlag = home ? ` --home ${shellQuote(home)}` : "";
  if (cliPath.endsWith(".mjs")) {
    return `${shellQuote(stableNodeExec(process.execPath))} ${shellQuote(cliPath)}${homeFlag} key export --stored-only`;
  }
  return `${shellQuote(cliPath)}${homeFlag} key export --stored-only`;
}

/**
 * `key export --stored-only` as an argv for callers that run it without a
 * shell (Codex's `gateway_oauth.credential_export`): no quoting, so it works
 * the same on Windows. It runs `bin/nexus-key-export.mjs`, which loads only
 * the key store: a harness waits on it before its first request, and the full
 * CLI takes seconds to load where every file Node opens is scanned. It runs
 * on the absolute Node that runs Nexus now (Codex runs it with its own PATH),
 * through `/bin/sh` and the node-finder script so removing that Node version
 * (nvm, fnm, Volta…) falls back to another instead of breaking every session.
 * On Windows `command` is that Node itself. An upgrade that moves either path
 * re-points it.
 * @param {string} [home]
 * @param {{ execPath?: string, platform?: NodeJS.Platform, strict?: boolean, oneLine?: boolean }} [options]
 *   `strict`: the node finder for a command a project's settings can reach
 *   (Claude Code's apiKeyHelper; see lib/system/node-finder.mjs); `oneLine`:
 *   that finder with no line break (Factory Droid's apiKeyHelper)
 * @returns {{ command: string, args: string[] }}
 */
export function keyExportArgv(home = process.env.HOME ?? "", { execPath = process.execPath, platform = process.platform, strict = false, oneLine = false } = {}) {
  const script = fileURLToPath(new URL("../../bin/nexus-key-export.mjs", import.meta.url));
  // Absolute: Codex runs it from whatever folder it was started in.
  const tail = [...(home ? ["--home", path.resolve(home)] : []), "key", "export", "--stored-only"];
  return nodeFinderArgv(stableNodeExec(execPath), [script, ...tail], { platform, strict, oneLine });
}

/** @param {string} p */
function realpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * @param {string} value
 */
export function shellQuote(value) {
  if (/^[A-Za-z0-9_./-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
