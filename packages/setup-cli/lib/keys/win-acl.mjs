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
/** whoami switches that print one CSV row: name and SID, no header. */
const WHOAMI_USER_ARGS = ["/user", "/fo", "csv", "/nh"];

/** `%SystemRoot%\System32\icacls.exe`, defaulting to the standard location. */
export function resolveIcaclsPath({ env = process.env } = {}) {
  return path.win32.join(windowsSystem32({ env }), "icacls.exe");
}

/** Case-insensitive env lookup, same semantics as win-command.mjs (not exported there). */
function envValue(env, name) {
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

/**
 * Security identifier of the current account, via System32\whoami.exe
 * `/user /fo csv /nh`. CSV output looks like:
 *   "ACME\alice","S-1-5-21-1234-5678-9012-1001"
 * A SID is required to grant safely: a name that does not resolve makes
 * icacls fail the grant while still honouring the other switches.
 * @returns {string | undefined} the bare SID, or undefined when unproven.
 */
function resolveCurrentUserSid({ env = process.env, run = spawnSync, system32 } = {}) {
  const dir = system32 ?? windowsSystem32({ env });
  const result = runSystemTool(path.win32.join(dir, "whoami.exe"), WHOAMI_USER_ARGS, WHOAMI_TIMEOUT_MS, run);
  if (!result || result.error || result.status !== 0) return undefined;
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  // Take the last SID-shaped token: the CSV name column comes first, and the
  // greedy digit group keeps the full RID (a truncated SID fails the grant).
  const sids = stdout.match(/S-1-(?:\d+-)+\d+/g);
  return sids && sids.length > 0 ? sids[sids.length - 1] : undefined;
}

/** Current account as DOMAIN\USERNAME, used only when no SID can be proven. */
function resolveCurrentUser({ env = process.env } = {}) {
  const user = envValue(env, "USERNAME");
  if (typeof user === "string" && user.length > 0) {
    const domain = envValue(env, "DOMAIN");
    return typeof domain === "string" && domain.length > 0 ? `${domain}\\${user}` : user;
  }
  return undefined;
}

function runSystemTool(exe, args, timeoutMs, run) {
  try {
    return run(exe, args, { windowsHide: true, timeout: timeoutMs, encoding: "utf8" });
  } catch {
    return undefined;
  }
}

/**
 * True only when a system-tool run is proven to have done its work: a clean
 * exit status and no refused files. icacls can exit 0 while reporting
 * "Failed processing 1 files", which is exactly the case that used to empty
 * a directory's ACL.
 */
function toolSucceeded(result) {
  if (!result || result.error || result.status !== 0) return false;
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  return !/Failed processing\s+[1-9]/.test(stdout);
}

/**
 * Two-phase owner-only ACL, ordered so the directory can never end up with
 * zero ACEs:
 *   1. `icacls <path> /grant:r "*<SID>":F`  -- grant first, and prove it.
 *   2. `icacls <path> /inheritance:r`       -- only after the grant succeeded.
 * A combined `/inheritance:r /grant:r` call is unsafe: icacls applies the
 * switches independently, so an unresolvable account name strips inheritance
 * and then fails the grant, leaving an unreadable directory.
 * The principal argument is passed as a plain string: node quotes argv on
 * Windows, so embedded quote characters would reach icacls as literal quotes.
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
    const icacls = path.win32.join(system32 ?? windowsSystem32({ env }), "icacls.exe");
    const sid = resolveCurrentUserSid({ env, run, system32 });
    // "*<SID>" makes icacls resolve the account by SID. Fall back to the
    // environment account only when no SID could be proven.
    const principal = sid ? `*${sid}` : resolveCurrentUser({ env });
    if (!principal) return "failed";
    // Phase 1: grant. Nothing is removed until this is proven.
    const granted = runSystemTool(icacls, [targetPath, "/grant:r", `${principal}:F`], ICACLS_TIMEOUT_MS, run);
    if (!toolSucceeded(granted)) return "failed";
    // Phase 2: strip inheritance. If this fails the list keeps inherited ACEs,
    // which is still readable, unlike an empty descriptor.
    const stripped = runSystemTool(icacls, [targetPath, "/inheritance:r"], ICACLS_TIMEOUT_MS, run);
    if (!toolSucceeded(stripped)) return "failed";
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