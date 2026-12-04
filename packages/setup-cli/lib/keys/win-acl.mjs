/**
 * Windows-only ACL hardening for private secret files.
 *
 * `icacls.exe` is resolved to an absolute %SystemRoot%\System32 path and
 * never handed to spawn as a bare name (see lib/system/win-command.mjs):
 * a bare name is looked up in the current directory before PATH on Windows,
 * so a same-named binary shipped next to nexus would win.
 *
 * Both helpers take injectable dependencies ({ platform, env, run, system32 })
 * so tests can stub spawnSync and never touch the real profile's ACLs.
 * Nothing here ever throws.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { windowsSystem32 } from "../system/win-command.mjs";

const ICACLS_TIMEOUT_MS = 10_000;
const WHOAMI_TIMEOUT_MS = 5_000;

/** `%SystemRoot%\System32\icacls.exe`, defaulting to the standard location. */
export function resolveIcaclsPath({ env = process.env } = {}) {
  return path.win32.join(windowsSystem32({ env }), "icacls.exe");
}

/** Case-insensitive env lookup, same semantics as win-command.mjs (not exported there). */
function envValue(env, name) {
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

/** Current account as DOMAIN\USERNAME, or via System32\whoami.exe as fallback. */
function resolveCurrentUser({ env = process.env, run = spawnSync, system32 } = {}) {
  const user = envValue(env, "USERNAME");
  if (typeof user === "string" && user.length > 0) {
    const domain = envValue(env, "DOMAIN");
    return typeof domain === "string" && domain.length > 0 ? `${domain}\\${user}` : user;
  }
  const result = run(path.win32.join(system32 ?? windowsSystem32({ env }), "whoami.exe"), [], {
    windowsHide: true,
    timeout: WHOAMI_TIMEOUT_MS,
    encoding: "utf8",
  });
  if (!result || result.error || result.status !== 0) return undefined;
  const name = typeof result.stdout === "string" ? result.stdout.trim() : "";
  return name.length > 0 ? name : undefined;
}

function runSystemTool(exe, args, timeoutMs, run) {
  try {
    return run(exe, args, { windowsHide: true, timeout: timeoutMs, encoding: "utf8" });
  } catch {
    return undefined;
  }
}

/**
 * Remove inherited ACEs and grant full control to the current user only:
 * `icacls <path> /inheritance:r /grant:r "<user>":F`.
 * Never throws; any failure reports "failed" so callers can record it.
 * @returns {"owner-only" | "failed"}
 */
export function applyOwnerOnlyAcl(targetPath, {
  platform = process.platform,
  env = process.env,
  run = spawnSync,
  system32,
} = {}) {
  if (platform !== "win32") return "failed";
  try {
    if (typeof targetPath !== "string" || targetPath.length === 0) return "failed";
    const user = resolveCurrentUser({ env, run, system32 });
    if (!user) return "failed";
    const result = runSystemTool(path.win32.join(system32 ?? windowsSystem32({ env }), "icacls.exe"),
      [targetPath, "/inheritance:r", "/grant:r", `${user}:F`], ICACLS_TIMEOUT_MS, run);
    if (!result || result.error || result.status !== 0) return "failed";
    return "owner-only";
  } catch {
    return "failed";
  }
}

/**
 * Classify icacls probe output. "owner-only" requires proof: exactly one
 * grant and no inherited flags. Ambiguous or empty output is "unknown".
 * @returns {"owner-only" | "inherited" | "unknown"}
 */
function classifyAclOutput(output) {
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  // Modern icacls puts each ACE on its own line; legacy packs them after the
  // path. Either way, an ACE line always contains a ":(" permission marker.
  const aclLines = lines.filter((line) => line.includes(":("));
  if (aclLines.length === 0) return "unknown";
  const text = aclLines.join("\n");
  const groups = text.match(/\((?:[^()]*)\)/g) ?? [];
  if (groups.length === 0) return "unknown";
  const inherited = groups.some((group) => {
    const flag = group.slice(1, -1);
    return flag === "I" || flag.includes("INHERITED");
  });
  if (inherited) return "inherited";
  // Each grant contributes one "name:(" marker. More than one explicit grant
  // means the list is not owner-only; treat it as inherited (conservative).
  const grants = (text.match(/:\(/g) ?? []).length;
  return grants === 1 ? "owner-only" : "inherited";
}

/**
 * Probe the effective ACL of a path with `icacls <path>`.
 * A failed probe never reports "inherited"; it reports "failed".
 * @returns {"owner-only" | "inherited" | "failed" | "unknown"}
 */
export function readEffectiveAcl(targetPath, {
  platform = process.platform,
  env = process.env,
  run = spawnSync,
  system32,
} = {}) {
  if (platform !== "win32") return "failed";
  try {
    if (typeof targetPath !== "string" || targetPath.length === 0) return "failed";
    const result = runSystemTool(path.win32.join(system32 ?? windowsSystem32({ env }), "icacls.exe"),
      [targetPath], ICACLS_TIMEOUT_MS, run);
    // The probe command failed: never claim a state the probe did not prove.
    if (!result || result.error || result.status !== 0) return "failed";
    return classifyAclOutput(typeof result.stdout === "string" ? result.stdout : "");
  } catch {
    return "failed";
  }
}