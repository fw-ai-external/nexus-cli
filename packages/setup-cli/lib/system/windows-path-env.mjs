import { spawn, spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { DATA_DIRNAME } from "./data-dir.mjs";

const IS_WINDOWS = process.platform === "win32";

/** In-memory stand-in for the user Path on non-win32; never the real environment. */
let memoryUserPath = "";

/**
 * True when the in-memory Path store stands in for the real user Path. Tests set
 * NEXUS_TEST=1 so a Windows test run never touches the user registry. Evaluated
 * on every call, so a test may flip the flag after the module is loaded.
 * @returns {boolean}
 */
function usesMemoryPathStore() {
  return !IS_WINDOWS || process.env.NEXUS_TEST === "1";
}

const POWERSHELL_ARGS = [
  "-NoProfile",
  "-NonInteractive",
  "-ExecutionPolicy",
  "Bypass",
  "-Command",
];

/**
 * Run a PowerShell snippet, throwing when it fails.
 * @param {string} script
 * @param {Record<string, string>} [env] extra child environment variables
 * @returns {string} stdout
 */
function runPowerShell(script, env = {}) {
  const result = spawnSync(
    "powershell.exe",
    [...POWERSHELL_ARGS, script],
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: 30000,
      env: { ...process.env, ...env },
    },
  );
  if (result.error) {
    throw new Error(`powershell.exe failed: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = (result.stderr || "").trim();
    throw new Error(`powershell.exe exited with status ${result.status}${detail ? `: ${detail}` : ""}`);
  }
  return result.stdout;
}

const READ_USER_PATH_SCRIPT = [
  "$ErrorActionPreference='Stop';",
  "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);",
  "$key=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$false);",
  "try {",
  "  if ($null -eq $key) { '' }",
  "  else {",
  "    $v=$key.GetValue('Path',$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames);",
  "    if ($null -eq $v) { '' } else { [string]$v }",
  "  }",
  "} finally { if ($null -ne $key) { $key.Close() } }",
].join(" ");

const WRITE_USER_PATH_SCRIPT = [
  "$ErrorActionPreference='Stop';",
  "$key=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$true);",
  "try {",
  "  $key.SetValue('Path', $env:NEXUS_PATH_VALUE, [Microsoft.Win32.RegistryValueKind]::ExpandString)",
  "} finally { if ($null -ne $key) { $key.Close() } }",
].join(" ");

const BROADCAST_SCRIPT = [
  "$ErrorActionPreference='Stop';",
  "if (-not ('NexusNative' -as [type])) {",
  "  Add-Type -Namespace Nexus -Name Native -MemberDefinition @'",
  '[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]',
  "public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);",
  "'@",
  "};",
  "$result=[UIntPtr]::Zero;",
  '[void][Nexus.Native]::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, "Environment", 2, 5000, [ref]$result)',
].join(" ");

/**
 * Write `value` as the user Path registry value, preserving REG_EXPAND_SZ.
 * Never uses setx. @param {string} value
 */
function setRegistryPathValue(value) {
  runPowerShell(WRITE_USER_PATH_SCRIPT, { NEXUS_PATH_VALUE: value });
}

/**
 * Broadcast WM_SETTINGCHANGE so running shells pick up the new Path.
 * A failed notification must not fail the install.
 */
function broadcastSettingChange() {
  try {
    runPowerShell(BROADCAST_SCRIPT);
  } catch {
    // Best effort: the registry value is already correct.
  }
}

/**
 * The raw (unexpanded) user Path value. On non-win32 a module-level in-memory
 * string is used; the real environment is never touched.
 *
 * @returns {Promise<string>} "" when no user Path is set
 */
export async function readUserPath() {
  if (usesMemoryPathStore()) {
    return memoryUserPath;
  }
  const stdout = runPowerShell(READ_USER_PATH_SCRIPT);
  return stdout.replace(/\r?\n$/, "");
}

const READ_REGISTRY_PATH_SCRIPT = [
  "$ErrorActionPreference='Stop';",
  "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);",
  "$keys=@(",
  "  [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$false),",
  "  [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',$false)",
  ");",
  "foreach ($key in $keys) {",
  "  if ($null -eq $key) { continue }",
  "  try {",
  // No RegistryValueOptions: a %USERPROFILE% entry is worthless as a search
  // directory unless the value is expanded, and only REG_EXPAND_SZ is.
  "    $v=$key.GetValue('Path',$null);",
  "    if ($null -ne $v) { [string]$v }",
  "  } catch { }",
  "  finally { try { $key.Close() } catch { } }",
  "}",
].join(" ");

/**
 * Run a PowerShell snippet in a child and resolve its stdout. Rejects on a
 * spawn error, a non-zero exit, or a timeout, so a caller that must not fail
 * has to catch.
 * @param {string} script
 * @param {number} timeoutMs
 * @returns {Promise<string>}
 */
function runPowerShellAsync(script, timeoutMs) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn("powershell.exe", [...POWERSHELL_ARGS, script], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(error);
      return;
    }
    let settled = false;
    let stdout = "";
    let stderr = "";
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
      finish(new Error(`powershell.exe timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => finish(error));
    child.on("close", (code) => {
      if (code !== 0) {
        finish(new Error(`powershell.exe exited with status ${code}${stderr.trim() ? `: ${stderr.trim()}` : ""}`));
        return;
      }
      finish(null, stdout);
    });
  });
}

/**
 * The user and machine `Path` registry values, user entries first, merged
 * without duplicates and joined with ";". Never throws: a missing value, a
 * denied read, or a timeout resolves to "", so the caller keeps whatever
 * fallback directories it already had.
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<string>}
 */
export async function readRegistryPathAsync({ timeoutMs = 1000 } = {}) {
  if (usesMemoryPathStore()) {
    return "";
  }
  try {
    const stdout = await runPowerShellAsync(READ_REGISTRY_PATH_SCRIPT, timeoutMs);
    const seen = new Set();
    const dirs = [];
    for (const line of stdout.split(/\r?\n/)) {
      for (const part of line.split(";")) {
        const dir = part.trim();
        const key = dir.toLowerCase();
        if (!dir || seen.has(key)) continue;
        seen.add(key);
        dirs.push(dir);
      }
    }
    return dirs.join(";");
  } catch {
    return "";
  }
}

/**
 * Append `dir` to the user Path when no exact case-insensitive match exists.
 * Other entries are never removed, reordered, or altered.
 *
 * @param {string} dir
 * @returns {Promise<{changed: boolean, value: string}>}
 */
export async function addUserPathEntry(dir) {
  const entry = String(dir).trim();
  const current = await readUserPath();
  const matches = current
    .split(";")
    .some((part) => part.trim().toLowerCase() === entry.toLowerCase());
  if (matches) {
    return { changed: false, value: current };
  }
  const value = current === "" || current.endsWith(";") ? current + entry : `${current};${entry}`;
  if (usesMemoryPathStore()) {
    memoryUserPath = value;
    return { changed: true, value };
  }
  setRegistryPathValue(value);
  broadcastSettingChange();
  return { changed: true, value };
}

/**
 * Remove entries equal to `dir` (case-insensitive, exact) from the user Path.
 * Every other entry keeps its original order and spelling.
 *
 * @param {string} dir
 * @returns {Promise<{changed: boolean, value: string}>}
 */
export async function removeUserPathEntry(dir) {
  const entry = String(dir).trim().toLowerCase();
  const current = await readUserPath();
  const kept = current.split(";").filter((part) => part.trim().toLowerCase() !== entry);
  if (kept.length === current.split(";").length) {
    return { changed: false, value: current };
  }
  const value = kept.join(";");
  if (usesMemoryPathStore()) {
    memoryUserPath = value;
    return { changed: true, value };
  }
  setRegistryPathValue(value);
  broadcastSettingChange();
  return { changed: true, value };
}

/**
 * @param {string} home
 * @returns {string}
 */
function windowsInstallRecordPath(home) {
  return path.join(home, DATA_DIRNAME, "windows-install.json");
}

/**
 * Read <home>/<data dir>/windows-install.json.
 * @param {string} home
 * @returns {Promise<object | null>} null when the record does not exist
 */
export async function readWindowsInstallRecord(home) {
  const file = windowsInstallRecordPath(home);
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return null;
  }
  return JSON.parse(text);
}

/**
 * Write <home>/<data dir>/windows-install.json exactly as given.
 * @param {string} home
 * @param {object} record
 * @returns {Promise<void>}
 */
export async function writeWindowsInstallRecord(home, record) {
  const file = windowsInstallRecordPath(home);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(record, null, 2)}\n`, "utf8");
}

/**
 * Test seam: the raw in-memory Path a test run has recorded. Only meaningful
 * when NEXUS_TEST=1; production code never calls this.
 * @returns {string}
 */
export function readTestUserPath() {
  return memoryUserPath;
}