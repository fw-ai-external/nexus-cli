/**
 * Resolve a harness command into a spawn-ready triple without ever using
 * `shell: true`. CreateProcess on Windows cannot start a batch file (.cmd/.bat)
 * directly; it requires cmd.exe as an intermediary. The cmd.exe wrapper with
 * /v:off disables delayed expansion so that percent signs in arguments are not
 * reinterpreted, and /s strips the outer quotes so that the inner quoted path
 * and its arguments are passed correctly.
 */
import path from "node:path";
import os from "node:os";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { safeCommand, windowsPathEntries, isAbsoluteWindowsPath } from "../system/win-command.mjs";

/**
 * Escape a value for use inside a cmd.exe command string.
 * Carets must be escaped first so that the percent-escape caret is not doubled.
 * @param {string} value
 * @returns {string}
 */
export function cmdEscape(value) {
  return value.replaceAll("^", "^^").replaceAll("%", "^%");
}

/**
 * Quote or escape a single argument for cmd.exe.
 * Safe characters pass through unquoted; everything else is wrapped in double
 * quotes with internal quotes doubled and metacharacters escaped.
 * @param {string} value
 * @returns {string}
 */
export function cmdArg(value) {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(value)) return value;
  return `"${cmdEscape(value).replaceAll('"', '""')}"`;
}

/**
 * Guard every argument against CR/LF injection.
 * @param {unknown[]} args
 * @returns {string[]}
 */
function guardArgs(args) {
  return args.map((arg, i) => {
    const s = String(arg);
    if (s.includes("\r") || s.includes("\n")) {
      throw new TypeError(
        `Argument at index ${i} contains CR or LF characters`,
      );
    }
    return s;
  });
}

/**
 * Check whether a name looks like an explicit file path rather than a bare
 * command name.
 * @param {string} name
 * @returns {boolean}
 */
function looksLikePath(name) {
  return name.includes("/") || name.includes("\\") || /^[A-Za-z]:/.test(name);
}

/**
 * Resolve a harness command name to an absolute executable path.
 *
 * Never uses shell:true. On POSIX the search follows PATH and checks execute
 * permission. On Windows the search uses only absolute PATH entries (relative
 * entries such as "." are unsafe) and tries each PATHEXT extension.
 *
 * Returns "" when nothing is found; never throws for missing files.
 *
 * @param {string|null|undefined} name - Command name or explicit path.
 * @param {{
 *   platform?: string,
 *   env?: NodeJS.ProcessEnv,
 *   home?: string,
 *   exists?: (p: string) => boolean,
 * }} [options]
 * @returns {string} Absolute path, or "" if not found.
 */
export function resolveHarnessCommand(name, options = {}) {
  const {
    platform = process.platform,
    env = process.env,
    home = os.homedir(),
    exists = existsSync,
  } = options;

  if (!name || typeof name !== "string") return "";

  // Explicit path: resolve and check existence.
  if (looksLikePath(name)) {
    const resolved = path.resolve(name);
    return exists(resolved) ? resolved : "";
  }

  if (platform === "win32") {
    // Only absolute directories are safe; relative PATH entries resolve
    // against whatever directory the process runs from.
    const dirs = windowsPathEntries(env).filter(isAbsoluteWindowsPath);
    const pathextRaw = env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD";
    const exts = pathextRaw.split(";").filter((e) => /^\.[A-Za-z0-9]+$/.test(e));

    // Try bare name first, then each extension, in each directory.
    const candidates = ["", ...exts];
    for (const dir of dirs) {
      for (const ext of candidates) {
        const candidate = path.win32.join(dir, name + ext);
        if (exists(candidate)) return candidate;
      }
    }
    return "";
  }

  // POSIX: split PATH, look for exact name, require execute permission.
  const pathDirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, name);
    try {
      if (exists(candidate)) {
        accessSync(candidate, constants.X_OK);
        return candidate;
      }
    } catch {
      // Not executable or not accessible; keep looking.
    }
  }
  return "";
}

/**
 * Resolve a command and its arguments into a safe spawn triple.
 *
 * Never uses shell:true. On Windows, CreateProcess cannot start a batch file
 * (.cmd/.bat) directly, so .cmd/.bat commands are run through cmd.exe. The
 * cmd.exe invocation uses /d (no AutoRun), /v:off (delayed expansion disabled
 * so percent signs in arguments are not reinterpreted), and /s (strip outer
 * quotes so the inner quoted path and arguments are passed correctly).
 *
 * For .exe/.com or native executables, the resolved path is spawned directly.
 * For .cmd/.bat shims that wrap a Node script, the shim text is inspected to
 * find the .js entry point, which is then run via execPath (node).
 *
 * All arguments are guarded against CR/LF injection.
 *
 * @param {string} name - Command name or explicit path.
 * @param {unknown[]} [args] - Arguments to pass.
 * @param {{
 *   platform?: string,
 *   env?: NodeJS.ProcessEnv,
 *   home?: string,
 *   exists?: (p: string) => boolean,
 *   execPath?: string,
 *   readFile?: (p: string) => string,
 * }} [options]
 * @returns {{ command: string, args: string[], options: Record<string, unknown> }}
 */
export function resolveCommandForSpawn(name, args = [], options = {}) {
  const {
    platform = process.platform,
    env = process.env,
    home = os.homedir(),
    exists = existsSync,
    execPath = process.execPath,
    readFile = (p) => readFileSync(p, "utf8"),
  } = options;

  const guardedArgs = guardArgs(args);

  // Non-Windows: pass through unchanged, no resolution.
  if (platform !== "win32") {
    return { command: name, args: guardedArgs, options: {} };
  }

  const resolved = resolveHarnessCommand(name, { platform, env, home, exists });

  // Not found: pass through as-is (never spawn a bare .cmd shell-less).
  if (!resolved) {
    return { command: name, args: guardedArgs, options: {} };
  }

  const ext = path.win32.extname(resolved).toLowerCase();

  // Native executables: spawn directly.
  if (ext === ".exe" || ext === ".com") {
    return { command: resolved, args: guardedArgs, options: {} };
  }

  // Batch files: try to extract the Node.js shim target.
  if (ext === ".cmd" || ext === ".bat") {
    const shimDir = path.win32.dirname(resolved);
    let shimText = "";
    try {
      shimText = readFile(resolved);
    } catch {
      // Ignore read failures; fall through to cmd.exe wrapper.
    }

    if (shimText) {
      // Find the first token ending in .js (quoted or unquoted).
      const jsMatch = shimText.match(/(?:^|\s|"|')([^\s"'<>|&;]+\.js)(?:"|\s|$)/);
      if (jsMatch) {
        let jsToken = jsMatch[1];
        // Strip leading %~dp0 or %dp0 prefix.
        jsToken = jsToken.replace(/^%~dp0/i, "").replace(/^%dp0/i, "");
        // If the prefix was stripped, prepend the shim's directory.
        if (/^%[~]?dp0/i.test(jsMatch[1])) {
          jsToken = path.win32.resolve(shimDir, jsToken);
        } else {
          jsToken = path.win32.resolve(shimDir, jsToken);
        }
        if (exists(jsToken)) {
          return { command: execPath, args: [jsToken, ...guardedArgs], options: {} };
        }
      }
    }

    // Fall back to cmd.exe batch form.
    const cmdExe = safeCommand("cmd", { platform: "win32", env });
    const line = [`"${resolved}"`, ...guardedArgs.map(cmdArg)].join(" ");
    return {
      command: cmdExe,
      args: ["/d", "/v:off", "/s", "/c", `"${line}"`],
      options: { windowsVerbatimArguments: true },
    };
  }

  // Unknown extension: pass through as-is.
  return { command: resolved, args: guardedArgs, options: {} };
}