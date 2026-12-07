import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { resolveHomeDirOrEmpty } from "../system/home-dir.mjs";
import { stableNodeExec } from "../system/node-exec.mjs";
import { nodeFinderArgv } from "../system/node-finder.mjs";
import { quoteCommand } from "./quote.mjs";

/**
 * Absolute path to the Nexus CLI entrypoint for apiKeyHelper / shell hooks.
 * Follows symlinks so an npm-global launcher pointing at `nexus.mjs` is
 * recognized as a Node entrypoint (apiKeyHelper must invoke `node … key export`
 * when `node` is not on the subprocess PATH — e.g. Claude Code's apiKeyHelper).
 * @param {string} [home]
 * @param {string} [platform] overrides the host platform for tests
 */
export function resolveCliPath(home = resolveHomeDirOrEmpty(process.env, process.platform), platform = process.platform) {
  if (platform === "win32") {
    // Windows launcher directory (M5.R15): %LOCALAPPDATA%\nexus\bin.
    // Never the extension-less bash launcher.
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      const binDir = path.join(localAppData, "nexus", "bin");
      for (const name of ["nexus.cmd", "nexus.ps1"]) {
        const candidate = path.join(binDir, name);
        if (existsSync(candidate)) {
          return realpath(candidate);
        }
      }
    }
  } else {
    const launcher = home ? path.join(home, ".local/bin/nexus") : "";
    if (launcher && existsSync(launcher)) {
      return realpath(launcher);
    }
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
 * @param {string} [platform] overrides the host platform for tests
 */
export function keyExportCommand(home = resolveHomeDirOrEmpty(process.env, process.platform), platform = process.platform) {
  const cliPath = resolveCliPath(home, platform);
  const values = cliPath.endsWith(".mjs")
    ? [stableNodeExec(process.execPath), cliPath]
    : [cliPath];
  if (home) {
    values.push("--home", home);
  }
  values.push("key", "export", "--stored-only");
  return quoteCommandForPlatform(values, platform);
}

/**
 * Platform-aware wrapper around quoteCommand: quotes each value with the
 * shell that matches the platform (cmd on win32, POSIX shell quoting
 * otherwise) and joins the values with single spaces.
 * @param {string[]} values
 * @param {string} [platform]
 */
export function quoteCommandForPlatform(values, platform = process.platform) {
  return quoteCommand(values, { platform, shell: platform === "win32" ? "cmd" : "sh" });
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
 * @param {{ execPath?: string, platform?: NodeJS.Platform, strict?: boolean }} [options]
 *   `strict`: the node finder for a command a project's settings can reach
 *   (Claude Code's apiKeyHelper; see lib/system/node-finder.mjs)
 * @returns {{ command: string, args: string[] }}
 */
export function keyExportArgv(home = process.env.HOME ?? "", { execPath = process.execPath, platform = process.platform, strict = false } = {}) {
  const script = fileURLToPath(new URL("../../bin/nexus-key-export.mjs", import.meta.url));
  // Absolute: Codex runs it from whatever folder it was started in.
  const tail = [...(home ? ["--home", path.resolve(home)] : []), "key", "export", "--stored-only"];
  return nodeFinderArgv(stableNodeExec(execPath), [script, ...tail], { platform, strict });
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
