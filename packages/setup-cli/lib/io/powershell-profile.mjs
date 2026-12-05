import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import { resolveCliPath } from "../cli/path.mjs";

const execFileAsync = promisify(execFile);

/** Marker line that opens the managed PowerShell hook block. */
export const POWERSHELL_HOOK_BEGIN = "# >>> nexus >>>";
/** Marker line that closes the managed PowerShell hook block. */
export const POWERSHELL_HOOK_END = "# <<< nexus <<<";

/**
 * Build the managed PowerShell hook block for a home directory.
 * @param {string} home Absolute home directory path.
 * @returns {string} Block lines joined by "\n" with a trailing newline.
 */
export function powershellHookBlock(home) {
  const cli = resolveCliPath(home);
  const lines = [
    POWERSHELL_HOOK_BEGIN,
    '$node = "C:\\Program Files\\nodejs\\node.exe"',
    'if (-not (Test-Path -LiteralPath $node)) { $node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source }',
    `if ($node) { $env:FIREWORKS_API_KEY = & $node "${cli}" --home "${home}" key export --stored-only 2>$null }`,
    POWERSHELL_HOOK_END,
  ];
  return lines.join("\n") + "\n";
}

/**
 * Remove BEGIN..END marker lines (inclusive) from raw text.
 * Marker matching tolerates CRLF and surrounding whitespace. An unmatched
 * BEGIN leaves the input unchanged. All other lines are preserved verbatim.
 * @param {string} raw Original text.
 * @returns {string} Text with the managed block removed.
 */
export function stripPowerShellHookBlock(raw) {
  const beginMarker = POWERSHELL_HOOK_BEGIN.trim();
  const endMarker = POWERSHELL_HOOK_END.trim();

  const lines = raw.split("\n");
  let inBlock = false;
  let sawBegin = false;
  const out = [];

  for (const line of lines) {
    const stripped = line.replace(/\r$/, "").trim();
    if (!inBlock && stripped === beginMarker) {
      inBlock = true;
      sawBegin = true;
      continue;
    }
    if (inBlock) {
      if (stripped === endMarker) {
        inBlock = false;
      }
      continue;
    }
    out.push(line);
  }

  // Unmatched BEGIN: leave input untouched.
  if (!sawBegin) return raw;

  let result = out.join("\n");
  if (raw.endsWith("\n") && !result.endsWith("\n")) {
    result += "\n";
  }
  return result;
}

/**
 * Resolve the current-user PowerShell profile path.
 * @param {{profilePath?: string}} [options] Optional explicit profile path.
 * @returns {Promise<{profilePath: string, source: string}>} Resolved path and its origin.
 */
export async function resolvePowerShellProfilePath(options = {}) {
  if (typeof options.profilePath === "string" && options.profilePath.length > 0) {
    return { profilePath: options.profilePath, source: "explicit" };
  }

  const queryArgs = ["-NoProfile", "-NonInteractive", "-Command", "$PROFILE.CurrentUserAllHosts"];

  // Try pwsh first, tracking whether it was missing (ENOENT).
  let pwshMissing = false;
  try {
    const { stdout } = await execFileAsync("pwsh", queryArgs, { timeout: 5000 });
    const profilePath = String(stdout).trim();
    if (profilePath) {
      return { profilePath, source: "pwsh" };
    }
  } catch (err) {
    if (err && err.code === "ENOENT") {
      pwshMissing = true;
    }
  }

  // Fall back to Windows PowerShell 5.1.
  try {
    const { stdout } = await execFileAsync("powershell", queryArgs, { timeout: 5000 });
    const profilePath = String(stdout).trim();
    if (profilePath) {
      return { profilePath, source: "windows-powershell-5.1" };
    }
  } catch {
    // Ignore; use documented fallback below.
  }

  // Documented fallback when neither executable yields a usable profile path.
  const homedir = os.homedir();
  if (pwshMissing) {
    return {
      profilePath: path.join(homedir, "Documents", "WindowsPowerShell", "profile.ps1"),
      source: "fallback-windows-powershell-5.1",
    };
  }
  return {
    profilePath: path.join(homedir, "Documents", "PowerShell", "profile.ps1"),
    source: "fallback-pwsh",
  };
}

/**
 * Install the managed PowerShell hook block into the resolved profile.
 * @param {string} home Absolute home directory path.
 * @param {{profilePath?: string}} [options] Optional resolution options.
 * @returns {Promise<{profilePath: string, source: string}>} Resolved path and origin.
 */
export async function installPowerShellHook(home, options = {}) {
  const { profilePath, source } = await resolvePowerShellProfilePath(options);

  let raw;
  try {
    raw = await fs.readFile(profilePath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") {
      raw = "";
    } else {
      throw err;
    }
  }

  let next = stripPowerShellHookBlock(raw);
  if (next.length > 0 && !next.endsWith("\n")) {
    next += "\n";
  }
  next += powershellHookBlock(home);

  await fs.mkdir(path.dirname(profilePath), { recursive: true });
  await fs.writeFile(profilePath, next, "utf8");

  return { profilePath, source };
}

/**
 * Remove the managed PowerShell hook block from the resolved profile.
 * @param {string} home Absolute home directory path.
 * @param {{profilePath?: string}} [options] Optional resolution options.
 * @returns {Promise<boolean>} True when a block was removed and written.
 */
export async function removePowerShellHook(home, options = {}) {
  const { profilePath } = await resolvePowerShellProfilePath(options);

  let raw;
  try {
    raw = await fs.readFile(profilePath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return false;
    }
    throw err;
  }

  const next = stripPowerShellHookBlock(raw);
  if (next === raw) return false;

  await fs.writeFile(profilePath, next, "utf8");
  return true;
}