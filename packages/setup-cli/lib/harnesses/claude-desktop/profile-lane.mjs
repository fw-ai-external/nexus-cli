/**
 * Claude Desktop "profile lane": route Desktop's Chat/Cowork/Code surfaces
 * through Fireworks using Desktop's third-party provider profile mechanism
 * (<Claude-3p data dir>/configLibrary/ — ~/Library/Application Support on
 * macOS, ~/.config on Linux), with a loopback shim in front of Fireworks for
 * model-name mapping. The shim runs as a launchd agent (macOS) or a systemd
 * user unit (Linux); see platform.mjs.
 *
 * Semantics (validated live):
 * - profile keys: inferenceGatewayBaseUrl, inferenceGatewayApiKey,
 *   chatTabEnabled, inferenceModels[] (names MUST be Anthropic-shaped),
 *   inferenceProvider: "gateway", inferenceCredentialKind: "static",
 *   managedMcpServers as an ARRAY [{name, transport: "http", url}] — the
 *   object form is rejected with invalid_type.
 * - the Connectors pane is suppressed in 3p mode, but connectors still work
 *   in sessions; each needs a one-time OAuth re-auth.
 * - connector detection: scan Desktop session files' remoteMcpServersConfig.
 * - existing user profiles are backed up before we write and restored on off.
 */
import process from "node:process";
import os from "node:os";
import { harnessCommandEnv, isAbsoluteHarnessCommand, resolveHarnessCommandAsync } from "../../harness/detect.mjs";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { constants } from "node:fs";
import { cp, link, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat, unlink } from "node:fs/promises";
import {
  assertResolvedKeyNotRejected,
  keyStoreUnreadableError,
  resolveFireworksKeyWithSource,
  tryReadKeychainSecret,
} from "../../keys/api-key.mjs";
import { loadServerlessCatalogFor } from "../../fireworks/model-servability.mjs";
import { catalogKeyFingerprint } from "../../fireworks/serverless-catalog-cache.mjs";
import { canonicalRequestedModelId, GEMINI_4_NEON_MODEL_ID, findLoraAddonEntry, isGemini4NeonModelId, normalizeModelId, shortFireworksModelRef } from "../../fireworks/model-id.mjs";
import { isFirerouterModelPattern, resolveFireworksModelLabel } from "../../fireworks/model-specs.mjs";
import { writeFileAtomic } from "../../io/atomic-write.mjs";
import { copyPrivateTree, ensurePrivateParent, restoreTreeModes, writePrivateFileAtomic } from "../../io/private-files.mjs";
import { printBody, printNote } from "../../cli/messages.mjs";
import { claudeDesktopDataDir } from "./core.mjs";
import {
  SHIM_AGENT_LABEL, SUPPORTED_PLATFORMS, buildShimServiceFile, launchAgentPlistPath,
  retireLegacyShimAgent, shimServiceFilePath, shimTrustOptions, startShimService, stopShimService,
} from "./platform.mjs";
import { preferDataDirPath } from "../../system/data-dir.mjs";
import { ensureShimSecret, probeShimIdentity, readShimSecret } from "./shim-auth.mjs";
import { desktopTokenFingerprint, isDesktopToken, readDesktopToken, readDesktopTokenFingerprint } from "./desktop-token.mjs";
import { readServiceGatewayKey, removeDesktopCredential, selectDesktopCredential } from "./gateway-key.mjs";
import { isLoopbackHostname } from "../../system/loopback.mjs";

const SHIM_DEFAULT_PORT = 8799;
const SHIM_LABEL = SHIM_AGENT_LABEL;
const MAX_DESKTOP_PROFILE_BYTES = 4 * 1024 * 1024;
const DEFAULT_FETCH = globalThis.fetch;
const PROFILE_STATE_LOCK_STALE_MS = 60_000;
const PROFILE_STATE_LOCK_HEARTBEAT_MS = 10_000;
const PROFILE_STATE_LOCK_CLAIM_STALE_MS = 5_000;
const PROFILE_STATE_LOCK_WAIT_MS = 25_000;
const PROFILE_STATE_LOCK_RETRY_MS = 15;
const PROFILE_STATE_LOCK_FUTURE_SKEW_MS = 60_000;
const PROFILE_STATE_LOCK_MAX_BYTES = 2048;

export function shimStatePath(home) {
  return path.join(claudeDesktopDataDir(home), "shim-state.json");
}
function profileStatePath(home) {
  return path.join(claudeDesktopDataDir(home), "profile-state.json");
}
function profileStateLockPath(home) {
  return path.join(claudeDesktopDataDir(home), "profile-state.json.lock");
}

async function readBoundedProfileLockJson(lockPath) {
  let handle;
  try {
    const noFollow = process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0);
    if (!noFollow) {
      const info = await lstat(lockPath);
      if (info.isSymbolicLink() || !info.isFile()) return null;
    }
    const flags = constants.O_RDONLY
      | (process.platform === "win32" ? 0 : (constants.O_NONBLOCK ?? 0))
      | noFollow;
    handle = await open(lockPath, flags);
    const info = await handle.stat();
    if (!info.isFile() || info.size > PROFILE_STATE_LOCK_MAX_BYTES) return null;
    const buf = Buffer.allocUnsafe(PROFILE_STATE_LOCK_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buf, 0, PROFILE_STATE_LOCK_MAX_BYTES + 1, 0);
    if (bytesRead > PROFILE_STATE_LOCK_MAX_BYTES) return null;
    const parsed = JSON.parse(buf.subarray(0, bytesRead).toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    if (error?.code === "EPERM") return true;
    return null;
  }
}

function isProfileLockStale(
  info,
  parsed,
  clockMs,
  staleMs,
  {
    isPidAlive = defaultIsPidAlive,
    hostname = os.hostname(),
    clockIsWall = false,
  } = {},
) {
  const updatedAt = typeof parsed?.updatedAt === "number" && Number.isFinite(parsed.updatedAt) && parsed.updatedAt > 0
    ? parsed.updatedAt
    : 0;
  const createdAt = typeof parsed?.createdAt === "number" && Number.isFinite(parsed.createdAt) && parsed.createdAt > 0
    ? parsed.createdAt
    : 0;
  const refTs = updatedAt || createdAt || info.mtimeMs;
  const sameHost = !parsed?.host || parsed.host === hostname;
  const pid = sameHost && Number.isInteger(parsed?.pid) && parsed.pid > 0 ? parsed.pid : null;
  if (pid !== null) {
    const alive = isPidAlive(pid);
    if (alive === false) return true;
    if (alive === true) {
      // A lock written before the current boot can only match a recycled PID.
      if (clockIsWall && refTs > 0) {
        const bootAt = clockMs - os.uptime() * 1000;
        if (refTs < bootAt - PROFILE_STATE_LOCK_FUTURE_SKEW_MS) return true;
      }
      return false;
    }
  }
  if (!(refTs > 0)) return false;
  return (clockMs - refTs >= staleMs) || (refTs - clockMs > PROFILE_STATE_LOCK_FUTURE_SKEW_MS);
}

function staleLockFingerprint(info, parsed) {
  const token = typeof parsed?.token === "string" && parsed.token ? parsed.token : "";
  const id = token
    ? `t:${token}`
    : `i:${info.dev}:${info.ino}:${Math.trunc(info.mtimeMs)}:${info.size}`;
  return createHash("sha256").update(id).digest("hex").slice(0, 24);
}

function profileLockClaimPath(lockPath, fingerprint) {
  return `${lockPath}.reclaim.${fingerprint}`;
}

async function createLockFileAtomic(filePath, payload) {
  const body = `${JSON.stringify(payload)}\n`;
  if (process.platform !== "win32") {
    const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
    let handle;
    try {
      handle = await open(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      await handle.writeFile(body, "utf8");
      await handle.close();
      handle = null;
      try {
        await link(tmpPath, filePath);
        return true;
      } catch (error) {
        if (error?.code === "EEXIST") return false;
        if (error?.code !== "EPERM" && error?.code !== "EXDEV" && error?.code !== "ENOSYS" && error?.code !== "ENOTSUP") {
          throw error;
        }
      }
    } finally {
      await handle?.close().catch(() => {});
      await unlink(tmpPath).catch(() => {});
    }
  }
  const openFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL
    | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW);
  let handle;
  let created = false;
  try {
    handle = await open(filePath, openFlags, 0o600);
    created = true;
    await handle.writeFile(body, "utf8");
    await handle.close();
    handle = null;
    return true;
  } catch (error) {
    await handle?.close().catch(() => {});
    if (created) {
      await unlink(filePath).catch(() => {});
      throw error;
    }
    if (error?.code === "EEXIST") return false;
    throw error;
  }
}

async function replaceLockFileAtomic(targetPath, payload) {
  const tmpPath = `${targetPath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  const openFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL
    | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW);
  let handle;
  let renamed = false;
  try {
    handle = await open(tmpPath, openFlags, 0o600);
    await handle.writeFile(`${JSON.stringify(payload)}\n`, "utf8");
    await handle.close();
    handle = null;
    await rename(tmpPath, targetPath);
    renamed = true;
  } finally {
    await handle?.close().catch(() => {});
    if (!renamed) await unlink(tmpPath).catch(() => {});
  }
}

async function releaseClaimLock(claimPath, claimToken) {
  try {
    const info = await lstat(claimPath);
    if (info.isSymbolicLink() || !info.isFile()) return;
    const parsed = await readBoundedProfileLockJson(claimPath);
    if (parsed?.token !== claimToken) return;
    await unlink(claimPath);
  } catch {
    // Claim may already have been removed.
  }
}

async function acquireProfileLockClaim(lockPath, claimPath, ownerToken, opts, depth = 0) {
  const now = opts.clock();
  const claimPayload = {
    token: `${ownerToken}-c${depth}-${randomBytes(4).toString("hex")}`,
    pid: process.pid,
    host: opts.hostname,
    createdAt: now,
    updatedAt: now,
  };
  if (await createLockFileAtomic(claimPath, claimPayload)) return claimPayload.token;
  if (depth >= 2) return null;

  const info = await lstat(claimPath).catch(() => null);
  if (!info) {
    return (await createLockFileAtomic(claimPath, claimPayload)) ? claimPayload.token : null;
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`Refusing to use non-regular profile lockfile: ${claimPath}`);
  }
  const parsed = await readBoundedProfileLockJson(claimPath);
  const claimStaleMs = Math.min(opts.staleMs, PROFILE_STATE_LOCK_CLAIM_STALE_MS);
  if (!isProfileLockStale(info, parsed, opts.clock(), claimStaleMs, opts)) return null;

  const expectedFp = staleLockFingerprint(info, parsed);
  const subClaimPath = profileLockClaimPath(lockPath, expectedFp);
  if (subClaimPath === claimPath) return null;
  const subToken = await acquireProfileLockClaim(lockPath, subClaimPath, ownerToken, opts, depth + 1);
  if (!subToken) return null;
  try {
    if (!isProfileLockStale(info, parsed, opts.clock(), claimStaleMs, opts)) return null;
    const currentInfo = await lstat(claimPath).catch(() => null);
    if (!currentInfo) {
      return (await createLockFileAtomic(claimPath, claimPayload)) ? claimPayload.token : null;
    }
    if (currentInfo.isSymbolicLink() || !currentInfo.isFile()) {
      throw new Error(`Refusing to use non-regular profile lockfile: ${claimPath}`);
    }
    const currentParsed = await readBoundedProfileLockJson(claimPath);
    if (staleLockFingerprint(currentInfo, currentParsed) !== expectedFp) return null;
    if (!isProfileLockStale(currentInfo, currentParsed, opts.clock(), claimStaleMs, opts)) return null;
    await replaceLockFileAtomic(claimPath, claimPayload);
    return claimPayload.token;
  } catch (error) {
    if (error?.message?.startsWith("Refusing to use non-regular profile lockfile:")) throw error;
    return null;
  } finally {
    await releaseClaimLock(subClaimPath, subToken);
  }
}

async function refreshProfileStateLock(lockPath, { token, pid, host, createdAt, isStopped }, opts) {
  if (isStopped()) return;
  const initialInfo = await lstat(lockPath).catch(() => null);
  if (!initialInfo || initialInfo.isSymbolicLink() || !initialInfo.isFile()) return;
  const initialParsed = await readBoundedProfileLockJson(lockPath);
  if (initialParsed?.token !== token) return;

  const claimPath = profileLockClaimPath(lockPath, staleLockFingerprint(initialInfo, initialParsed));
  const claimToken = await acquireProfileLockClaim(lockPath, claimPath, token, opts);
  if (!claimToken) return;
  try {
    if (isStopped()) return;
    const info = await lstat(lockPath).catch(() => null);
    if (!info || info.isSymbolicLink() || !info.isFile()) return;
    const parsed = await readBoundedProfileLockJson(lockPath);
    if (parsed?.token !== token) return;
    await replaceLockFileAtomic(lockPath, { token, pid, host, createdAt, updatedAt: opts.clock() });
  } finally {
    await releaseClaimLock(claimPath, claimToken);
  }
}

async function releaseProfileStateLock(lockPath, token, opts) {
  try {
    const initialInfo = await lstat(lockPath).catch(() => null);
    if (!initialInfo || initialInfo.isSymbolicLink() || !initialInfo.isFile()) return;
    const initialParsed = await readBoundedProfileLockJson(lockPath);
    if (initialParsed?.token !== token) return;

    const claimPath = profileLockClaimPath(lockPath, staleLockFingerprint(initialInfo, initialParsed));
    let claimToken = null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      claimToken = await acquireProfileLockClaim(lockPath, claimPath, token, opts);
      if (claimToken) break;
      const check = await readBoundedProfileLockJson(lockPath);
      if (check?.token !== token) return;
      await new Promise((resolve) => setTimeout(resolve, Math.min(25, Math.max(5, opts.retryMs))));
    }
    if (!claimToken) return;
    try {
      const info = await lstat(lockPath).catch(() => null);
      if (!info || info.isSymbolicLink() || !info.isFile()) return;
      const parsed = await readBoundedProfileLockJson(lockPath);
      if (parsed?.token !== token) return;
      await unlink(lockPath);
    } finally {
      await releaseClaimLock(claimPath, claimToken);
    }
  } catch {
    // Lock may already have been released or reclaimed after staleness.
  }
}

async function tryReclaimStaleProfileLock(lockPath, observedInfo, observedParsed, myPayload, opts) {
  const expectedFp = staleLockFingerprint(observedInfo, observedParsed);
  const claimPath = profileLockClaimPath(lockPath, expectedFp);
  const claimToken = await acquireProfileLockClaim(lockPath, claimPath, myPayload.token, opts);
  if (!claimToken) return { acquired: false, retryImmediately: false };
  try {
    // Observe dead PID before re-reading lockPath so an exiting owner cannot
    // unlink and let a third caller take lockPath between stat and replace.
    if (!isProfileLockStale(observedInfo, observedParsed, opts.clock(), opts.staleMs, opts)) {
      return { acquired: false, retryImmediately: false };
    }
    const currentInfo = await lstat(lockPath).catch(() => null);
    if (!currentInfo) return { acquired: false, retryImmediately: true };
    if (currentInfo.isSymbolicLink() || !currentInfo.isFile()) {
      throw new Error(`Refusing to use non-regular profile lockfile: ${lockPath}`);
    }
    const currentParsed = await readBoundedProfileLockJson(lockPath);
    if (staleLockFingerprint(currentInfo, currentParsed) !== expectedFp) {
      return { acquired: false, retryImmediately: false };
    }
    if (!isProfileLockStale(currentInfo, currentParsed, opts.clock(), opts.staleMs, opts)) {
      return { acquired: false, retryImmediately: false };
    }
    const acquiredAt = opts.clock();
    await replaceLockFileAtomic(lockPath, { ...myPayload, createdAt: acquiredAt, updatedAt: acquiredAt });
    return { acquired: true, acquiredAt };
  } catch (error) {
    if (error?.message?.startsWith("Refusing to use non-regular profile lockfile:")) throw error;
    return { acquired: false, retryImmediately: false };
  } finally {
    await releaseClaimLock(claimPath, claimToken);
  }
}

export async function withProfileStateLock(
  home,
  fn,
  {
    clock = Date.now,
    staleMs = PROFILE_STATE_LOCK_STALE_MS,
    heartbeatMs,
    waitMs = PROFILE_STATE_LOCK_WAIT_MS,
    retryMs = PROFILE_STATE_LOCK_RETRY_MS,
    isPidAlive = defaultIsPidAlive,
    hostname = os.hostname(),
    onBeforeReclaim,
  } = {},
) {
  const lockPath = profileStateLockPath(home);
  const existing = await lstat(lockPath).catch(() => null);
  if (existing?.isSymbolicLink() || (existing && !existing.isFile())) {
    throw new Error(`Refusing to use non-regular profile lockfile: ${lockPath}`);
  }
  ensurePrivateParent(lockPath);

  const token = `${process.pid}-${randomBytes(8).toString("hex")}`;
  const lockOpts = {
    clock,
    staleMs,
    retryMs,
    isPidAlive,
    hostname,
    clockIsWall: clock === Date.now,
  };
  const deadline = clock() + Math.max(0, waitMs);
  const maxAttempts = Math.max(1, Math.ceil(Math.max(1, waitMs) / Math.max(1, retryMs)) + 8);
  let acquired = false;
  let acquiredAt = 0;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const now = clock();
    const payload = { token, pid: process.pid, host: hostname, createdAt: now, updatedAt: now };
    if (await createLockFileAtomic(lockPath, payload)) {
      acquired = true;
      acquiredAt = now;
      break;
    }
    const info = await lstat(lockPath).catch(() => null);
    if (!info) continue;
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`Refusing to use non-regular profile lockfile: ${lockPath}`);
    }
    const parsed = await readBoundedProfileLockJson(lockPath);
    if (isProfileLockStale(info, parsed, clock(), staleMs, lockOpts)) {
      if (typeof onBeforeReclaim === "function") {
        await onBeforeReclaim({ lockPath, info, parsed });
      }
      const reclaimed = await tryReclaimStaleProfileLock(lockPath, info, parsed, payload, lockOpts);
      if (reclaimed.acquired) {
        acquired = true;
        acquiredAt = reclaimed.acquiredAt;
        break;
      }
      if (reclaimed.retryImmediately) continue;
    }
    if (clock() >= deadline) {
      throw new Error(`Timed out waiting for profile lock: ${lockPath}`);
    }
    await new Promise((resolve) => setTimeout(resolve, retryMs));
  }
  if (!acquired) {
    throw new Error(`Timed out waiting for profile lock: ${lockPath}`);
  }

  const effectiveHeartbeatMs = heartbeatMs !== undefined
    ? heartbeatMs
    : (staleMs > 0 ? Math.max(5, Math.min(PROFILE_STATE_LOCK_HEARTBEAT_MS, Math.floor(staleMs / 3))) : 0);
  let heartbeatStopped = false;
  let heartbeatInFlight = null;
  const heartbeatTimer = effectiveHeartbeatMs > 0
    ? setInterval(() => {
        if (heartbeatStopped || heartbeatInFlight) return;
        heartbeatInFlight = refreshProfileStateLock(
          lockPath,
          { token, pid: process.pid, host: hostname, createdAt: acquiredAt, isStopped: () => heartbeatStopped },
          lockOpts,
        )
          .catch(() => {})
          .finally(() => {
            heartbeatInFlight = null;
          });
      }, effectiveHeartbeatMs)
    : null;
  heartbeatTimer?.unref?.();

  try {
    return await fn();
  } finally {
    heartbeatStopped = true;
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (heartbeatInFlight) await heartbeatInFlight;
    await releaseProfileStateLock(lockPath, token, lockOpts);
  }
}
/** The owned shim service definition (launchd plist or systemd user unit). */
export function shimServicePath(home) {
  return shimServiceFilePath(home, { label: SHIM_LABEL });
}
export function shimPlistPath(home) {
  return launchAgentPlistPath(home, SHIM_LABEL);
}
function backupDir(home) {
  return path.join(claudeDesktopDataDir(home), "profile-backup");
}
// The pure lineup logic lives in lineup.mjs (the shim imports only that leaf);
// re-export so existing callers keep working.
import { modelNotAvailableMessage } from "../../fireworks/model-access.mjs";
import {
  PICKER_MODELS, firstPartyDir, isCustomModelOffered, serverlessLineup, servedStaticLineup, thirdPartyDir,
} from "./lineup.mjs";
import { recordedHarnessResidency, resolveHarnessResidency } from "../../fireworks/residency.mjs";
export { DEFAULT_MODEL_MAP, PICKER_MODELS, firstPartyDir, serverlessLineup, thirdPartyDir } from "./lineup.mjs";
function configLibraryDir(home) {
  return path.join(thirdPartyDir(home), "configLibrary");
}

async function readJson(file) {
  try { return JSON.parse(await readFile(file, "utf8")); } catch { return null; }
}

export async function readProfileState(home) {
  const state = await readDesktopProfileJson(profileStatePath(home));
  return state?.profileId !== undefined && !validProfileId(state.profileId) ? null : state ?? null;
}

async function readDesktopProfileFile(file) {
  const flags = constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const handle = await open(file, flags).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
  if (!handle) return null;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_DESKTOP_PROFILE_BYTES) throw new Error("Can't read Claude Desktop settings.");
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await handle.read(bytes);
    if (bytesRead !== info.size) throw new Error("Claude Desktop settings changed while reading.");
    return { content: bytes.toString("utf8", 0, bytesRead), mode: info.mode & 0o777 };
  } finally {
    await handle.close();
  }
}

async function readDesktopProfileJson(file) {
  try {
    const original = await readDesktopProfileFile(file);
    return original === null ? undefined : JSON.parse(original.content);
  } catch {
    return null;
  }
}

function validProfileId(id) {
  return typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id);
}

function profilePath(lib, id) {
  return validProfileId(id) ? path.join(lib, `${id}.json`) : null;
}

function profileEntries(meta) {
  return Array.isArray(meta?.entries) ? meta.entries.filter((entry) => validProfileId(entry?.id)) : [];
}

/**
 * Detect connectors from Desktop session files. Each local-agent session
 * carries `remoteMcpServersConfig: [{uuid, name, url, tools[]}]` for the
 * connectors that were live in it. Offline, no credentials needed.
 * Returns a deduped array in Desktop's managedMcpServers entry shape.
 */
export async function detectConnectors(home, { deployments = [firstPartyDir(home), thirdPartyDir(home)] } = {}, hostedByUuid = new Map()) {
  const found = new Map();
  for (const root of deployments) {
    const sessionsRoot = path.join(root, "local-agent-mode-sessions");
    await walk(sessionsRoot, found, hostedByUuid);
  }
  // The pre-Nexus (first-party) deployment's own MCP config is a
  // detection source too: its mcpServers (http and stdio) are connectors the
  // user already had before the 3p lane existed.
  const firstParty = await readJson(path.join(firstPartyDir(home), "claude_desktop_config.json"));
  for (const [name, def] of Object.entries(firstParty?.mcpServers ?? {})) {
    const key = connectorSlug(name);
    // A relay URL recorded from a session file yields to the config's real URL.
    if (!key || (found.has(key) && !isRelayUrl(found.get(key).url))) continue;
    if (typeof def?.url === "string" && /^https:\/\//.test(def.url)) {
      found.set(key, { name: key, transport: "http", url: def.url, ...(def.oauth ? { oauth: desktopOAuth(def.oauth, def.url) } : {}) });
    } else if (typeof def?.command === "string") {
      found.set(key, { name: key, transport: "stdio", command: def.command, args: def.args ?? [], ...(def.env ? { env: def.env } : {}) });
    }
  }
  return [...found.values()];
}

/**
 * Translate a Claude Code / first-party MCP `oauth` block into Desktop's
 * managed-MCP shape. Claude Code registers pre-registered clients with an
 * http://localhost:<callbackPort>/callback redirect, while Desktop defaults
 * to 127.0.0.1 — an exact-match IdP (e.g. Slack) then rejects the redirect.
 * Pinning callbackHost to localhost keeps the redirect byte-identical.
 */
export function desktopOAuth(oauth, url) {
  if (!oauth || typeof oauth !== "object") return undefined;
  const out = { ...oauth };
  if (out.clientId && out.callbackPort && !out.callbackHost) out.callbackHost = "localhost";
  // A client secret requires an explicit issuer (Desktop schema rule).
  if (out.clientSecret && !out.authorizationServer) {
    let host = "";
    try { host = new URL(url ?? "").hostname; } catch {}
    const issuer = /googleapis\.com$/.test(host) ? "https://accounts.google.com"
      : OAUTH_ISSUERS[host];
    if (issuer) out.authorizationServer = [issuer];
  }
  return out;
}

// Authorization-server issuers for IdPs Desktop cannot discover.
const OAUTH_ISSUERS = {
  "mcp.slack.com": "https://slack.com",
  "mcp.figma.com": "https://api.figma.com",
};

/**
 * Connectors hosted on Anthropic/Google infrastructure authenticate through
 * claude.ai's hosted connector service (their vendor tokens live server-side); the
 * 3p app cannot self-register with them, so sync skips them unless the entry
 * carries its own pre-registered OAuth client.
 */
// mcp-proxy.anthropic.com is claude.ai's connector relay: a session file
// carrying that URL is really a hosted connector,
// and the relay only answers for claude.ai sessions — a 3p profile pointing
// at it gets a dead server, so it is skipped like the other hosted
// hosts.
const HOSTED_CONNECTOR_HOSTS = /googleapis\.com$|claudemcpcontent\.com$|\.mcp\.claude\.com$|^mcp\.claude\.com$|^mcp-proxy\.anthropic\.com$/;

export function reliesOnClaudeAiLogin(entry) {
  const url = entry?.url ?? "";
  let host = "";
  try { host = new URL(url).hostname; } catch { return false; }
  return HOSTED_CONNECTOR_HOSTS.test(host) && !entry?.oauth?.clientId;
}

/** Whether a URL points to the hosted connector relay. */
function isRelayUrl(url) {
  try { return new URL(url).hostname === "mcp-proxy.anthropic.com"; } catch { return false; }
}

/** IdPs that require a pre-registered OAuth client (Figma): without one the
 * entry can never authenticate, so sync skips it instead of landing a dead
 * connector. `mcp add <name> --client-id --client-secret` supplies one. */
const BYO_OAUTH_HOSTS = new Set(["mcp.figma.com"]);

function hostOf(url) {
  try { return new URL(url ?? "").hostname; } catch { return ""; }
}

/** Entries that can never work in the 3p profile: relay URLs (dead even
 * with an OAuth client — the relay answers claude.ai sessions only),
 * hosted connectors without their own client, and connectors that
 * require a pre-registered OAuth client the user has not supplied. */
function isUnmigratable(entry) {
  return isRelayUrl(entry?.url) || reliesOnClaudeAiLogin(entry)
    || (BYO_OAUTH_HOSTS.has(hostOf(entry?.url)) && !entry?.oauth?.clientId);
}

/** Why a connector was skipped, for sync output. */
function skippedReason(entry, excluded) {
  if (excluded.has(entry.name)) return "removed with `mcp remove`";
  const host = hostOf(entry?.url);
  if (BYO_OAUTH_HOSTS.has(host) || /googleapis\.com$/.test(host)) return "requires OAuth client ID and secret";
  return "requires claude.ai account";
}

export const RETAINED_CONNECTORS_LABEL =
  "Retained (unverified — org registry unavailable; run `nexus claude-desktop mcp sync` once available)";

/** Canonical report lines for `mcp sync` and `on`. */
export function syncReportLines({ migrated = [], retained = [], skipped = [] } = {}) {
  const lines = [];
  if (migrated.length) {
    lines.push("  Migrated:");
    for (const e of migrated) lines.push(`    ${e.name}`);
  }
  if (retained.length) {
    lines.push(`  ${RETAINED_CONNECTORS_LABEL}:`);
    for (const e of retained) lines.push(`    ${e.name}`);
  }
  if (skipped.length) {
    lines.push("  Not migrated:");
    for (const s of skipped) lines.push(`    ${s.name}: ${s.reason}`);
  }
  return lines;
}

/**
 * Managed MCP server names may only contain letters, digits, hyphens and
 * underscores, so display names like "Google Drive" become "google-drive".
 * Returns "" when nothing usable remains.
 */
export function connectorSlug(name) {
  if (typeof name !== "string") return "";
  const slug = name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+|[-_]+$/g, "");
  return /^[a-z][a-z0-9_-]{0,63}$/.test(slug) ? slug : "";
}

async function walk(dir, found, hostedByUuid = new Map()) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) { await walk(p, found, hostedByUuid); continue; }
    if (!entry.name.startsWith("local_") || !entry.name.endsWith(".json")) continue;
    const session = await readJson(p);
    for (const server of session?.remoteMcpServersConfig ?? []) {
      const url = server?.url;
      const key = connectorSlug(server?.name);
      if (typeof url !== "string" || !/^https:\/\//.test(url) || !key) continue;
      // A relay URL is not the connector's own address — it only resolves for
      // claude.ai sessions. Record it as a placeholder so sync can report the
      // connector as skipped, but let a usable URL for the same name win.
      const existing = found.get(key);
      const isRelay = isRelayUrl(url);
      if (isRelay ? !existing : (!existing || isRelayUrl(existing.url))) {
        found.set(key, { name: key, transport: "http", url });
      }
      if (typeof server.uuid === "string" && !hostedByUuid.has(server.uuid)) {
        hostedByUuid.set(server.uuid, { name: key, serverId: server.uuid });
      }
    }
  }
}

/**
 * Parse `claude mcp list` output. Only the "claude.ai <Name>: <url> - ..."
 * rows are org connectors; local Claude Code servers are ignored.
 */
export function parseClaudeMcpList(stdout) {
  const connectors = [];
  for (const line of String(stdout ?? "").split("\n")) {
    const m = /^claude\.ai (.+?): (https:\/\/\S+) - /.exec(line.trim());
    if (!m) continue;
    const name = connectorSlug(m[1]);
    if (name) connectors.push({ name, transport: "http", url: m[2] });
  }
  return connectors;
}

/**
 * Backup source: the org's full claude.ai connector registry, via the Claude
 * Code CLI when it is installed. Env auth (ANTHROPIC_API_KEY and friends) and
 * user settings are excluded because either one hides claude.ai connectors.
 * Bounded by a timeout; rejects on failure (including when the claude CLI is
 * missing). `syncProfileConnectors` catches rejections, records
 * `registryRead: false`, and preserves existing connectors.
 */
export async function listOrgConnectorsViaClaudeCli({
  timeoutMs = 90_000,
  home = os.homedir(),
  resolveCommand = resolveHarnessCommandAsync,
} = {}) {
  if (process.env.NEXUS_TEST === "1") return [];
  let resolvedHome = home;
  if (!resolvedHome) {
    try {
      resolvedHome = os.homedir();
    } catch {
      resolvedHome = "";
    }
  }
  const bin = await resolveCommand("claude", resolvedHome);
  if (!isAbsoluteHarnessCommand(bin)) {
    throw new Error("claude mcp list failed: claude CLI not found");
  }
  const { execFile } = await import("node:child_process");
  const env = { ...process.env };
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS"]) delete env[name];
  // Project and local settings are read from the working directory, so run
  // in a fresh private one: never a shared directory others can write into.
  const { tmpdir } = await import("node:os");
  const cwd = await mkdtemp(path.join(tmpdir(), "nexus-mcp-list-"));
  try {
    return await new Promise((resolve, reject) => {
      execFile(bin, ["--setting-sources", "project,local", "mcp", "list"], {
        env: harnessCommandEnv(bin, env, process.platform, { home: resolvedHome }),
        cwd,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      }, (error, stdout) => {
        if (error) reject(new Error(`claude mcp list failed: ${error.message}`));
        else resolve(parseClaudeMcpList(stdout));
      });
    });
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
}

function appliedProfilePath(home, state) {
  return profilePath(configLibraryDir(home), state.profileId);
}

async function requireEnabledProfile(home) {
  const state = await readProfileState(home);
  if (!state?.enabled || !state.profileId) {
    throw new Error("The profile lane is not enabled. Run: nexus claude-desktop on");
  }
  const profilePath = appliedProfilePath(home, state);
  const profile = await readJson(profilePath);
  if (!profile) throw new Error(`Applied profile ${state.profileId} is missing; run \`nexus claude-desktop on\` to rewrite it.`);
  return { state, profilePath, profile };
}

async function setConnectorExcluded(home, name, excluded, { activeServers, updateListed = true } = {}) {
  const state = await readProfileState(home);
  if (!state) return;
  const key = connectorSlug(name);
  const keyStillActive = Boolean(key) && Array.isArray(activeServers)
    && activeServers.some((entry) => entry?.name === key);
  const prevExcluded = Array.isArray(state.excludedConnectors) ? state.excludedConnectors : [];
  const set = new Set(prevExcluded);
  if (key) {
    if (excluded) {
      if (!keyStillActive) set.add(key);
    } else {
      set.delete(key);
    }
  }
  const nextExcluded = [...set].sort();
  const prevRetained = Array.isArray(state.retainedConnectors) ? state.retainedConnectors : null;
  const nextRetained = updateListed && prevRetained
    ? prevRetained.filter((entry) => entry !== name)
    : prevRetained;
  const prevConnectors = Array.isArray(state.connectors) ? state.connectors : null;
  const nextConnectors = updateListed && prevConnectors
    ? (excluded
      ? prevConnectors.filter((entry) => entry !== name)
      : (prevConnectors.includes(name) ? prevConnectors : [...prevConnectors, name]))
    : prevConnectors;
  const stateChanged = JSON.stringify(nextExcluded) !== JSON.stringify(prevExcluded)
    || JSON.stringify(nextRetained) !== JSON.stringify(prevRetained)
    || JSON.stringify(nextConnectors) !== JSON.stringify(prevConnectors);
  if (!stateChanged && excluded && keyStillActive) return;
  state.excludedConnectors = nextExcluded;
  if (nextRetained !== null) state.retainedConnectors = nextRetained;
  if (nextConnectors !== null) state.connectors = nextConnectors;
  await writePrivateFileAtomic(profileStatePath(home), JSON.stringify(state, null, 2));
  await persistConnectorStore(home, { excluded: state.excludedConnectors }).catch(() => {});
}

/** Connectors currently in the applied profile. */
export async function listProfileConnectors(home) {
  const state = await readProfileState(home);
  if (!state?.enabled || !state.profileId) return [];
  const profile = await readJson(appliedProfilePath(home, state));
  return Array.isArray(profile?.managedMcpServers) ? profile.managedMcpServers : [];
}

/**
 * Remote connectors must be https. Plain http is allowed only for loopback
 * servers running on this machine (e.g. an app's local MCP server such as
 * http://127.0.0.1:<port>/mcp), which never leave the device.
 */
export function isConnectorUrl(url) {
  if (typeof url !== "string") return false;
  let parsed;
  try { parsed = new URL(url); } catch { return false; }
  if (parsed.protocol === "https:") return true;
  return parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname);
}

/** Add or replace a connector directly in the applied profile. */
function oauthClientsPath(home) {
  return path.join(claudeDesktopDataDir(home), "oauth-clients.json");
}

/** Durable OAuth clients (survive off/on profile restore). name -> oauth block. */
async function readOauthClients(home) {
  return (await readJson(oauthClientsPath(home))) ?? {};
}

/**
 * Durable connector store (survives off/on like oauth-clients.json). `off`
 * deletes the applied profile and the profile state (which holds
 * excludedConnectors), so the connector setup is mirrored here and re-on
 * restores it instead of silently dropping every mcp add/sync result.
 */
function connectorStorePath(home) {
  return path.join(claudeDesktopDataDir(home), "connectors.json");
}

async function readConnectorStore(home) {
  const stored = await readJson(connectorStorePath(home));
  return {
    servers: Array.isArray(stored?.servers) ? stored.servers : [],
    excluded: Array.isArray(stored?.excluded) ? stored.excluded : [],
  };
}

async function writeConnectorStore(home, { servers, excluded }) {
  await mkdir(claudeDesktopDataDir(home), { recursive: true, mode: 0o700 });
  await writePrivateFileAtomic(connectorStorePath(home), JSON.stringify({ servers, excluded }, null, 2), { mode: 0o600 });
}

/** Mirror the applied profile's connector setup into the durable store.
 * undefined leaves the slot alone; an EMPTY array must be persisted — the
 * user may have removed the last connector, and skipping would resurrect it
 * on the next on. */
async function persistConnectorStore(home, { servers, excluded } = {}) {
  const store = await readConnectorStore(home);
  if (Array.isArray(servers)) store.servers = servers;
  if (Array.isArray(excluded)) store.excluded = excluded;
  await writeConnectorStore(home, store);
}

/**
 * A saved OAuth client for `name`, only when it was registered for `url`. A
 * client is issued for one server: a source that later reports a different
 * URL under the same name never inherits it. Entries saved before the URL
 * was recorded match nothing here; sync binds them (see backfillClientUrls
 * and syncProfileConnectors).
 */
export function durableClientFor(durable, name, url) {
  const entry = durable?.[name];
  if (!entry || typeof entry !== "object") return undefined;
  const { registeredUrl, ...oauth } = entry;
  return typeof url === "string" && registeredUrl === url ? oauth : undefined;
}

/**
 * Clients saved before the URL was recorded: take the URL once from the
 * applied profile's entry carrying the same client, then they are
 * URL-bound like any other. Mutates and persists `durable`.
 */
async function backfillClientUrls(home, durable, servers) {
  let changed = false;
  for (const server of Array.isArray(servers) ? servers : []) {
    const entry = durable[server?.name];
    if (!entry || typeof entry !== "object" || entry.registeredUrl || typeof server.url !== "string") continue;
    if (!server.oauth || server.oauth.clientId !== entry.clientId) continue;
    entry.registeredUrl = server.url;
    changed = true;
  }
  if (!changed) return;
  await writePrivateFileAtomic(oauthClientsPath(home), JSON.stringify(durable, null, 2), { mode: 0o600 });
}

async function saveOauthClient(home, name, oauth, url) {
  if (!oauth || typeof oauth !== "object") return;
  const all = await readOauthClients(home);
  all[name] = { ...oauth, registeredUrl: url };
  await mkdir(claudeDesktopDataDir(home), { recursive: true, mode: 0o700 });
  await writePrivateFileAtomic(oauthClientsPath(home), JSON.stringify(all, null, 2), { mode: 0o600 });
}

export async function addProfileConnector(home, { name, url, command, args, env, oauth }) {
  if (typeof name !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/i.test(name)) {
    throw new Error(`Invalid connector name: ${name}`);
  }
  const isHttp = isConnectorUrl(url);
  const isStdio = typeof command === "string" && command.length > 0;
  if (!isHttp && !isStdio) {
    throw new Error(`Connector needs an https URL (http only for 127.0.0.1/localhost) or a stdio command: ${name}`);
  }
  const entry = isHttp
    ? { name, transport: "http", url, ...(oauth ? { oauth: desktopOAuth(oauth, url) } : {}) }
    : { name, transport: "stdio", command, args: args ?? [], ...(env ? { env } : {}) };
  await withProfileStateLock(home, async () => {
    const { profilePath, profile } = await requireEnabledProfile(home);
    if (oauth && isHttp) await saveOauthClient(home, name, oauth, url);
    const servers = Array.isArray(profile.managedMcpServers) ? profile.managedMcpServers : [];
    const i = servers.findIndex((e) => e?.name === name);
    if (i >= 0) servers[i] = entry; else servers.push(entry);
    profile.managedMcpServers = servers;
    await writeFileAtomic(profilePath, JSON.stringify(profile, null, 2), { mode: 0o600 });
    await persistConnectorStore(home, { servers }).catch(() => {});
    await setConnectorExcluded(home, name, false);
  });
}

/** Remove a connector from the applied profile. Returns true when one existed. */
export async function removeProfileConnector(home, name, { writeFileFn = writeFileAtomic } = {}) {
  return withProfileStateLock(home, async () => {
    const { profilePath, profile } = await requireEnabledProfile(home);
    const servers = Array.isArray(profile.managedMcpServers) ? profile.managedMcpServers : [];
    const next = servers.filter((e) => e?.name !== name);
    const removed = next.length !== servers.length;
    if (!removed) {
      // Persist the exclusion even when already absent so retries and pre-exclusions
      // stop `mcp sync` from restoring it from sessions or the org registry.
      await setConnectorExcluded(home, name, true, { activeServers: next });
      const store = await readConnectorStore(home);
      if (store.servers.some((e) => e?.name === name)) {
        await persistConnectorStore(home, { servers: next }).catch(() => {});
      }
      return false;
    }
    // Persist the exclusion before mutating the profile so an interrupted removal
    // cannot leave the connector unexcluded for a later `mcp sync`.
    await setConnectorExcluded(home, name, true, { activeServers: next, updateListed: false });
    if (next.length) profile.managedMcpServers = next;
    else delete profile.managedMcpServers;
    await writeFileFn(profilePath, JSON.stringify(profile, null, 2), { mode: 0o600 });
    await persistConnectorStore(home, { servers: next }).catch(() => {});
    await setConnectorExcluded(home, name, true, { activeServers: next });
    return true;
  });
}

/**
 * Re-detect connectors (session files + pre-Nexus config) and merge
 * them into the applied profile. Detected entries replace same-named ones;
 * profile entries nothing detects anymore (manual adds) are kept.
 */
export async function syncProfileConnectors(home, { listOrgConnectors = listOrgConnectorsViaClaudeCli } = {}) {
  const { state: initialState } = await requireEnabledProfile(home);
  const [detectedAll, orgRaw] = await Promise.all([
    detectConnectors(home),
    listOrgConnectors({ home }).catch(() => null),
  ]);
  const registryRead = orgRaw !== null;
  return withProfileStateLock(home, async () => {
    const state = await readProfileState(home);
    if (!state?.enabled || state.profileId !== initialState.profileId) {
      return { total: 0, fromOrg: 0, registryRead, migrated: [], retained: [], skipped: [], abandoned: true };
    }
    const currentProfilePath = appliedProfilePath(home, state);
    const profile = await readJson(currentProfilePath);
    if (!profile) {
      return { total: 0, fromOrg: 0, registryRead, migrated: [], retained: [], skipped: [], abandoned: true };
    }
    const excluded = new Set(Array.isArray(state.excludedConnectors) ? state.excludedConnectors : []);
    // Local sources first (sessions + first-party config), then the org
    // registry from the Claude Code CLI for connectors never used in Desktop.
    // Names the user removed stay out. Durable OAuth clients (mcp add
    // --client-id) are overlaid BEFORE the hosted-connector filter: an entry with
    // its own client authenticates standalone and is kept; without one,
    // hosted connectors (Google/Anthropic-hosted) are skipped.
    const durable = await readOauthClients(home);
    await backfillClientUrls(home, durable, profile.managedMcpServers).catch(() => {});
    const previousOauth = new Map((Array.isArray(profile.managedMcpServers) ? profile.managedMcpServers : [])
      .filter((e) => typeof e?.name === "string" && e?.oauth).map((e) => [e.name, e]));
    // A client follows its connector's name AND URL, never just the name.
    const previousClient = (e) => {
      const prev = previousOauth.get(e.name);
      return prev && prev.url === e.url ? prev.oauth : undefined;
    };
    // A client saved before URLs were recorded that the applied profile no
    // longer carries: bind it, once, to the URL the first source reports for
    // its name, then it is URL-bound like any other.
    let bound = false;
    const legacyClient = (e) => {
      const entry = durable[e.name];
      // Never bind a URL-less client to a relay placeholder — it would record
      // the dead URL and the real URL from another source could not inherit it.
      if (excluded.has(e.name) || isRelayUrl(e.url) || !entry || typeof entry !== "object" || entry.registeredUrl || typeof e.url !== "string") {
        return undefined;
      }
      entry.registeredUrl = e.url;
      bound = true;
      return durableClientFor(durable, e.name, e.url);
    };
    const withClients = (e) => {
      const oauth = e.oauth ?? previousClient(e) ?? durableClientFor(durable, e.name, e.url) ?? legacyClient(e);
      return oauth && !e.oauth ? { ...e, oauth: desktopOAuth(oauth, e.url) } : e;
    };
    // Skipped connectors are reported by name with a reason (first source wins).
    const skipped = new Map();
    const keep = (e) => {
      const skip = excluded.has(e.name) || isUnmigratable(e);
      // A usable entry for the same name from another source un-skips it.
      if (!skip) skipped.delete(e.name);
      else if (!skipped.has(e.name)) skipped.set(e.name, { name: e.name, reason: skippedReason(e, excluded) });
      return !skip;
    };
    const detected = detectedAll.map(withClients).filter(keep);
    const org = (orgRaw ?? []).map(withClients).filter(keep);
    if (bound) await writePrivateFileAtomic(oauthClientsPath(home), JSON.stringify(durable, null, 2), { mode: 0o600 }).catch(() => {});
    // When the org registry was read, rebuild strictly from sources so obsolete
    // entries from earlier syncs are pruned; when the read failed, keep valid
    // existing profile entries not replaced by local discovery.
    const byName = new Map();
    const retainedNames = new Set();
    const localNames = new Set(detected.map((e) => e.name));
    // Keep profile entries that are manual (loopback servers like figma-desktop)
    // or carry their own OAuth client — sources cannot re-derive those.
    const isManual = (e) => {
      let host = "";
      try { host = new URL(e?.url ?? "").hostname; } catch { return true; } // stdio
      return isLoopbackHostname(host) || Boolean(e?.oauth);
    };
    for (const server of Array.isArray(profile.managedMcpServers) ? profile.managedMcpServers : []) {
      if (!server?.name) continue;
      if (excluded.has(server.name) || isUnmigratable(server)) {
        if (!skipped.has(server.name)) skipped.set(server.name, { name: server.name, reason: skippedReason(server, excluded) });
        continue;
      }
      if (isManual(server)) {
        byName.set(server.name, server);
        retainedNames.delete(server.name);
      } else if (!registryRead) {
        byName.set(server.name, server);
        retainedNames.add(server.name);
      }
    }
    for (const entry of [...detected, ...org.filter((e) => !localNames.has(e.name))]) {
      byName.set(entry.name, entry);
      retainedNames.delete(entry.name);
    }
    const merged = [...byName.values()];
    const migrated = merged.filter((e) => !retainedNames.has(e.name));
    const retained = merged.filter((e) => retainedNames.has(e.name));
    // A name that still migrated is not "skipped" — e.g. a purged relay entry
    // in the profile while a usable URL for it came from a detection source.
    for (const entry of merged) skipped.delete(entry.name);
    if (merged.length) profile.managedMcpServers = merged;
    else delete profile.managedMcpServers;
    await writeFileAtomic(currentProfilePath, JSON.stringify(profile, null, 2), { mode: 0o600 });
    await persistConnectorStore(home, { servers: merged, excluded: [...excluded].sort() }).catch(() => {});
    const nextState = {
      ...state,
      connectors: migrated.map((e) => e.name),
      retainedConnectors: retained.map((e) => e.name),
    };
    await writePrivateFileAtomic(profileStatePath(home), JSON.stringify(nextState, null, 2));
    return { total: merged.length, fromOrg: org.length, registryRead,
      migrated, retained, skipped: [...skipped.values()] };
  });
}

/** Set/clear the harness enabled flag via the shared config helper (uninstall discovery reads it). */
async function markHarnessEnabled(home, enabled = true) {
  const { setHarnessEnabled } = await import("../../config/global-config.mjs");
  await setHarnessEnabled(home, "claude-desktop", enabled, "fireworks");
}

/**
 * One-way skills/plugin asset copy, claude.ai -> 3p, on `on` only
 * (--ignore-existing semantics: nothing is ever overwritten or deleted).
 * The skills-plugin tree lives under local-agent-mode-sessions but holds no
 * sessions — it carries skills/ and .claude-plugin/ assets the 3p deployment
 * needs to render your plugins. Sessions themselves are NOT migrated: each
 * deployment keeps its own conversation history.
 */
export async function migrateSkillsPlugin(home, { log = () => {} } = {}) {
  const src = path.join(firstPartyDir(home), "local-agent-mode-sessions", "skills-plugin");
  const dst = path.join(thirdPartyDir(home), "local-agent-mode-sessions", "skills-plugin");
  let copied = 0;
  const copyTree = async (s, d) => {
    let entries;
    try { entries = await readdir(s, { withFileTypes: true }); } catch { return; }
    await mkdir(d, { recursive: true }).catch(() => {});
    for (const entry of entries) {
      const sp = path.join(s, entry.name);
      const dp = path.join(d, entry.name);
      if (entry.isDirectory()) { await copyTree(sp, dp); continue; }
      try { await stat(dp); continue; } catch { /* missing: copy */ }
      // Count only a copy that landed — a failed cp must not count as success.
      await cp(sp, dp).then(() => { copied += 1; }).catch(() => {});
    }
  };
  try {
    await copyTree(src, dst);
  } catch (error) {
    log(`Skills/plugins migration skipped: ${error?.message ?? error}`);
  }
  return copied;
}

export function shouldSkipSignedCatalogRefresh({ env = process.env, fetchFn = globalThis.fetch } = {}) {
  return env.NEXUS_TEST === "1"
    && env.NEXUS_TEST_SIGNED_CATALOG !== "1"
    && fetchFn === DEFAULT_FETCH;
}

/** Fetch the signed model catalog (the id pool for pairing) when the shim's
 * cached copy is missing or stale. Not the hot path — `on` only. */
async function refreshSignedCatalog(catalogPath, { maxAgeMs = 24 * 3600_000, fetchFn = globalThis.fetch } = {}) {
  if (shouldSkipSignedCatalogRefresh({ fetchFn })) return;
  try {
    const age = Date.now() - (await stat(catalogPath)).mtimeMs;
    if (age < maxAgeMs) return;
  } catch { /* missing: fetch */ }
  try {
    const res = await fetchFn("https://downloads.claude.ai/model-catalog/v1/catalog.json", {
      signal: AbortSignal.timeout(8_000),
    });
    if (res.ok) {
      await mkdir(path.dirname(catalogPath), { recursive: true });
      await writeFileAtomic(catalogPath, await res.text());
    }
  } catch { /* offline: the cached copy (or the fallback ids) will do */ }
}

/** Custom models from `on --model <id>` — durable: `off` removes
 * profile-state.json, so they live in manual-models.json (like the OAuth
 * client store). */
export async function readManualModels(home) {
  const list = await readJson(path.join(claudeDesktopDataDir(home), "manual-models.json"));
  return Array.isArray(list) ? list : [];
}

async function writeManualModels(home, list) {
  await mkdir(claudeDesktopDataDir(home), { recursive: true, mode: 0o700 });
  await writePrivateFileAtomic(path.join(claudeDesktopDataDir(home), "manual-models.json"), JSON.stringify(list, null, 2));
}

/**
 * `--model <id>` adds a custom picker entry: validate the id against the
 * serverless cache, pair an unused valid catalog id (the app removes non-
 * Anthropic ids; the anthropic/-prefixed spelling works when the bare pool is
 * out). Stored in manual-models.json (durable across off/on).
 */
export async function customModelEntry(home, shortId, { catalogIds, usedNames, accountModelIds } = {}) {
  const snapshot = (await readJson(path.join(home, ".nexus", "catalog-cache.json")))?.snapshot ?? {};
  const cache = snapshot.entries ?? [];
  // A loaded list, even an empty one, wins: the loader withholds another
  // account's list after a key switch, and the disk copy may still be theirs.
  const enabledIds = Array.isArray(accountModelIds)
    ? accountModelIds
    : (Array.isArray(snapshot.accountModelIds) ? snapshot.accountModelIds : []);
  const neon = isGemini4NeonModelId(shortId);
  const enabled = enabledIds.includes(shortId) || enabledIds.includes(shortFireworksModelRef(shortId));
  // A LoRA add-on row is listed by its full name and typed by its slug.
  const exact = findLoraAddonEntry(cache, shortId) ?? cache.find((e) => e?.shortId === shortId || e?.id === shortId
    || (neon && (isGemini4NeonModelId(e?.shortId) || isGemini4NeonModelId(e?.id))));
  // A model the account serves under its own id keeps that route; a router
  // built on it may be another serving mode.
  const hit = exact ?? (enabled ? undefined : cache.find((e) => e?.baseModelId?.endsWith(`/${shortId}`)));
  const route = neon
    ? shortFireworksModelRef(shortId).toLowerCase()
    : hit?.shortId ?? (enabled ? shortFireworksModelRef(shortId) : undefined);
  if (!route) return null;
  const label = hit?.displayName ?? resolveFireworksModelLabel(route) ?? route;
  const tier = /kimi|opus|fable|max/i.test(label) ? "opus"
    : /flash|mini|haiku/i.test(label) ? "haiku" : "sonnet";
  const catalog = await readJson(path.join(claudeDesktopDataDir(home), "catalog", "catalog.json"));
  const selector = catalog?.surfaces?.chat?.model_selector_config;
  const pool = catalogIds ?? (Array.isArray(selector) ? selector : [])
    .flatMap((c) => c?.models ?? []).map((m) => m?.id).filter(Boolean);
  if (!pool.length) {
    throw new Error("Claude Desktop's signed model catalog is unavailable. An eligible picker ID is required to add a model. Try again when Claude's catalog is reachable.");
  }
  const state = await readProfileState(home);
  const lib = configLibraryDir(home);
  const profile = state?.profileId ? await readJson(profilePath(lib, state.profileId)) : null;
  const used = new Set([
    ...(Array.isArray(profile?.inferenceModels) ? profile.inferenceModels : []).map((m) => m.name),
    // The lineup about to be written (a first on has no profile yet).
    ...(usedNames ?? []),
    // Persisted customs survive off (the profile doesn't): their ids must
    // never be handed to a new custom, or two entries would share a name and
    // the newer route would overwrite the older one.
    ...(await readManualModels(home)).map((m) => m.name),
  ]);
  const bare = pool.filter((id) => !used.has(id));
  const prefixed = pool.filter((id) => !used.has(`anthropic/${id}`)).map((id) => `anthropic/${id}`);
  const name = bare[0] ?? prefixed[0];
  if (!name) {
    if (route === GEMINI_4_NEON_MODEL_ID) {
      throw new Error("Claude Desktop has no free signed picker IDs. Remove a saved model before adding another.");
    }
    return null;
  }
  return {
    entry: { name, labelOverride: label, anthropicFamilyTier: tier, isFamilyDefault: false },
    map: [name, route],
    shortId: route,
  };
}

/**
 * Resolve the picker line-up from the same served catalog `model list` and the
 * other harnesses use (so `auto` arrives once, however the gateway lists it),
 * paired against the signed catalog the shim cached. A cold cache with no
 * network falls back to the curated list.
 */
export async function loadDesktopLineup({ apiKey, signedCatalogPath, reservedNames, requestedModel = "" }) {
  await refreshSignedCatalog(signedCatalogPath);
  let entries = [];
  let accountModelIds = [];
  let catalogError = null;
  try {
    // Neon is served outside the catalog: a cached miss for it is expected.
    const checked = requestedModel && !isGemini4NeonModelId(requestedModel) ? [requestedModel] : [];
    const { catalog, accountModelIds: loadedAccountModelIds = [], staleReason } = await loadServerlessCatalogFor(apiKey, checked);
    entries = catalog;
    accountModelIds = loadedAccountModelIds;
    if (!entries.length && !accountModelIds.length && staleReason) {
      catalogError = new Error(`Couldn't fetch the Fireworks model catalog. ${staleReason}`);
    }
  } catch (error) {
    catalogError = error;
  }
  const full = serverlessLineup(entries, await readJson(signedCatalogPath), reservedNames, accountModelIds);
  const curated = full ? null : servedStaticLineup(entries, reservedNames, accountModelIds);
  return {
    full: Boolean(full),
    models: full?.models ?? curated.models,
    modelMap: full?.modelMap ?? curated.modelMap,
    entries,
    accountModelIds,
    catalogError,
  };
}

// Unset, Cowork and Chat refuse every web fetch and sandbox network call.
// "*" matches first-party Cowork; a list the user set in Desktop wins.
const DEFAULT_EGRESS_HOSTS = Object.freeze(["*"]);

function userEgressHosts(profile) {
  const hosts = profile?.coworkEgressAllowedHosts;
  return Array.isArray(hosts) && hosts.length ? hosts : null;
}

/** The user's own list from the current profile, else the one `off` saved, else every host. */
export function egressHosts(profile, saved) {
  return userEgressHosts(profile) ?? userEgressHosts({ coworkEgressAllowedHosts: saved }) ?? [...DEFAULT_EGRESS_HOSTS];
}

/** `off` deletes the profile, so a user-set egress list is kept here for the next `on`. */
function egressStorePath(home) {
  return path.join(claudeDesktopDataDir(home), "egress-hosts.json");
}

function buildProfile({
  shimUrl, apiKey, models, existingServers, customModels = [], coworkEgressAllowedHosts,
}) {
  // managedMcpServers are opt-in via `nexus claude-desktop mcp add/sync`
  // (which rewrite the applied profile directly). A repeat `on` preserves
  // them so a re-run never wipes the user's connectors.
  const servers = Array.isArray(existingServers) ? existingServers : [];
  return {
    inferenceGatewayBaseUrl: shimUrl,
    inferenceGatewayApiKey: apiKey,
    chatTabEnabled: true,
    // `route` is our internal link to the shim's model map; the app rejects
    // unknown inferenceModels sub-keys, so strip it from what we persist.
    inferenceModels: [
      ...(models ?? PICKER_MODELS).map(({ route: _route, ...entry }) => entry),
      ...customModels.map((m) => ({ name: m.name, labelOverride: m.label, anthropicFamilyTier: m.tier, isFamilyDefault: false })),
    ],
    inferenceProvider: "gateway",
    inferenceCredentialKind: "static",
    toolSearchEnabled: true,
    // Max stream-idle wait (documented range 300–1800s). 1M-context prefills
    // take minutes on a silent stream; the default 300s abandons them.
    inferenceStreamIdleTimeoutSec: 1800,
    coworkEgressAllowedHosts,
    ...(servers.length ? { managedMcpServers: servers } : {}),
  };
}

/** True when a profile routes through our loopback shim — Nexus-written,
 * regardless of profile-state.json (which older installs may lack). The port
 * alone is not the signal (a user may run another loopback gateway, or the
 * default port may change): fingerprint on the full shape only we write —
 * loopback host + Nexus credential + gateway/static credentials. */
function isShimProfile(profile, shimUrl) {
  const url = desktopGatewayUrl(profile);
  return isLoopbackHostname(url?.hostname)
    && (url.port === "" || url.port === new URL(shimUrl).port)
    && hasNexusCredential(profile)
    && hasShimProviderFields(profile);
}

function hasShimProviderFields(profile) {
  return profile?.inferenceProvider === "gateway" && profile?.inferenceCredentialKind === "static";
}

function desktopGatewayUrl(profile) {
  const url = profile?.inferenceGatewayBaseUrl;
  if (typeof url !== "string") return null;
  try { return new URL(url); } catch { return null; }
}

function hasNexusCredential(profile) {
  const key = profile?.inferenceGatewayApiKey;
  return typeof key === "string" && (/^(fw_|fpk_)/.test(key) || isDesktopToken(key));
}

async function readRecordedDesktopProfile(home) {
  const state = await readProfileState(home);
  if (!state?.enabled || !state.profileId) return null;
  const filePath = profilePath(configLibraryDir(home), state.profileId);
  const profile = await readDesktopProfileJson(filePath);
  const url = desktopGatewayUrl(profile);
  const loopback = isLoopbackHostname(url?.hostname);
  const routesToShim = loopback && url.protocol === "http:"
    && (url.port || "80") === String(state.port ?? SHIM_DEFAULT_PORT)
    && (url.hostname === "127.0.0.1" || hasShimProviderFields(profile))
    && hasNexusCredential(profile);
  return { filePath, profileId: state.profileId, profile, url, loopback, routesToShim };
}

async function readOwnShimProfile(home) {
  const recorded = await readRecordedDesktopProfile(home);
  return recorded?.routesToShim ? recorded : null;
}

async function usesIssuedToken(home, profile) {
  const token = profile.inferenceGatewayApiKey;
  return isDesktopToken(token) && token === await readDesktopToken(claudeDesktopDataDir(home));
}

export async function claudeDesktopHasManagedRoute(home, globallyEnabled, retiringKey) {
  const recorded = await readRecordedDesktopProfile(home);
  if (!recorded && !globallyEnabled) return false;
  if (recorded?.profile === undefined) {
    const meta = await readDesktopProfileJson(path.join(configLibraryDir(home), "_meta.json"));
    if (!Array.isArray(meta?.entries)) return true;
    if (!recorded) return meta.appliedId !== null || meta.entries.length !== 0;
    const { profileId } = recorded;
    return (meta.appliedId !== null && !validProfileId(meta.appliedId)) || meta.appliedId === profileId
      || meta.entries.some((entry) => !validProfileId(entry?.id) || entry.id === profileId);
  }
  if (!recorded.url) return true;
  return recorded.routesToShim
    || (Boolean(retiringKey) && recorded.profile.inferenceGatewayApiKey === retiringKey)
    || (recorded.loopback && await usesIssuedToken(home, recorded.profile));
}

async function writeCredentialProfile(filePath, build, options) {
  const original = await readDesktopProfileFile(filePath);
  return selectDesktopCredential({ ...options, writeProfile: async (credential) => {
    const value = build(credential);
    if (value === null) return;
    await writeFileAtomic(filePath, value, { mode: 0o600 });
    return () => original === null ? rm(filePath, { force: true })
      : writeFileAtomic(filePath, original.content, { mode: original.mode });
  } });
}

/**
 * Refresh the applied Nexus profile's credential. Returns true when changed.
 * @param {{ home: string, fireworksKey: string, allowLiteral?: boolean }} params
 */
export async function refreshClaudeDesktopGatewayKey({ home, fireworksKey, readServiceKey = readServiceGatewayKey, warn = printNote, allowLiteral = true }) {
  const key = fireworksKey?.trim();
  // Like `on`, bake only the stored key, never one from this shell's environment.
  if (!key || key !== await tryReadKeychainSecret(home)) return false;
  const hasDataDir = await stat(claudeDesktopDataDir(home)).then(() => true, () => false);
  if (!hasDataDir) return false;
  return withProfileStateLock(home, async () => {
    const own = await readOwnShimProfile(home);
    if (!own) return false;
    const { filePath, profile } = own;
    const credential = await writeCredentialProfile(filePath, (value) => profile.inferenceGatewayApiKey === value ? null
      : JSON.stringify({ ...profile, inferenceGatewayApiKey: value }, null, 2), {
      home, dataDir: claudeDesktopDataDir(home), key, readServiceKey, warn,
      allowLiteral: allowLiteral && hasShimProviderFields(profile),
    });
    return credential !== null && profile.inferenceGatewayApiKey !== credential;
  });
}

/**
 * The stored key for token profiles, or a legacy profile's literal key.
 * null when the lane is off or the profile isn't ours.
 * @param {string} home
 * @returns {Promise<string | null>}
 */
export async function readClaudeDesktopProfileKey(home) {
  const profile = (await readOwnShimProfile(home))?.profile;
  if (!profile) return null;
  if (!isDesktopToken(profile.inferenceGatewayApiKey)) return profile.inferenceGatewayApiKey;
  const key = await tryReadKeychainSecret(home).catch(() => "");
  return await tokenBoundToKey(home, profile, key) ? key : null;
}

async function tokenBoundToKey(home, profile, key) {
  return Boolean(key) && await usesIssuedToken(home, profile)
    && await readDesktopTokenFingerprint(claudeDesktopDataDir(home)) === desktopTokenFingerprint(profile.inferenceGatewayApiKey, key.trim());
}

/**
 * Whether the Claude Desktop lane is on with a token profile: it holds no copy
 * of the key, since the local proxy reads the stored one on each request.
 * With `key`, the token must also be bound to that key (its saved
 * fingerprint), or the proxy refuses it until `on` issues a new one.
 * @param {string} home
 * @param {{ key?: string }} [options]
 * @returns {Promise<boolean>}
 */
export async function claudeDesktopProfileUsesToken(home, { key } = {}) {
  const profile = (await readOwnShimProfile(home))?.profile;
  if (!isDesktopToken(profile?.inferenceGatewayApiKey)) return false;
  if (key === undefined) return true;
  return tokenBoundToKey(home, profile, key);
}

/**
 * True when Desktop will fail with the stored key `key` until `on` runs
 * again: the lane is on, `key` is the stored key, the applied Nexus profile
 * still points at the shim with an unusable credential, or presents the
 * shim's token at another loopback address. Never throws.
 * @param {string} home
 * @param {string} key
 */
export async function claudeDesktopProfileIsStale(home, key) {
  try {
    const stored = key?.trim();
    if (!stored || stored !== await tryReadKeychainSecret(home).catch(() => "")) return false;
    const recorded = await readRecordedDesktopProfile(home);
    if (!recorded) return false;
    const { profile, routesToShim } = recorded;
    if (!routesToShim) return recorded.loopback && await usesIssuedToken(home, profile);
    return profile.inferenceGatewayApiKey !== stored && !await tokenBoundToKey(home, profile, stored);
  } catch {
    return false;
  }
}

/**
 * The profile's key when it is written in the profile itself, never read
 * from the keychain (a Desktop token gives null). For prompt-free callers.
 */
export async function readClaudeDesktopProfileLiteralKey(home) {
  const profile = (await readOwnShimProfile(home))?.profile;
  if (!profile) return null;
  return isDesktopToken(profile.inferenceGatewayApiKey) ? null : profile.inferenceGatewayApiKey || null;
}

/** Durable registry of profile ids Nexus has written (survives off, so
 * detection never depends on profile-state.json alone). */
function writtenProfilesPath(home) {
  return path.join(claudeDesktopDataDir(home), "written-profiles.json");
}

export async function readWrittenProfiles(home) {
  const list = await readJson(writtenProfilesPath(home));
  return new Set(Array.isArray(list) ? list.filter(validProfileId) : []);
}

async function rememberWrittenProfile(home, profileId) {
  const set = await readWrittenProfiles(home);
  if (set.has(profileId)) return;
  set.add(profileId);
  await mkdir(claudeDesktopDataDir(home), { recursive: true, mode: 0o700 });
  await writePrivateFileAtomic(writtenProfilesPath(home), JSON.stringify([...set], null, 2), { mode: 0o600 });
}

/** The id of our profile in a config library: prefer the durable registry,
 * fall back to the content fingerprint for pre-registry installs. */
export async function detectShimProfileId(lib, shimUrl, home) {
  const meta = await readJson(path.join(lib, "_meta.json"));
  const entries = profileEntries(meta);
  const written = home ? await readWrittenProfiles(home) : new Set();
  for (const entry of entries) {
    if (written.has(entry.id)) return entry.id;
  }
  for (const entry of entries) {
    const profile = await readJson(profilePath(lib, entry.id));
    if (isShimProfile(profile, shimUrl)) return entry.id;
  }
  return null;
}

/** Never leave a shim-pointing profile applied after a backup/restore: the app
 * then opens on a dead 127.0.0.1:8799 instead of Default (claude.ai). */
async function sanitizeAppliedId(lib, shimUrl) {
  const metaPath = path.join(lib, "_meta.json");
  const meta = await readJson(metaPath);
  if (!meta?.appliedId) return;
  const applied = await readJson(profilePath(lib, meta.appliedId));
  if (applied && !isShimProfile(applied, shimUrl)) return;
  meta.appliedId = null;
  await writeFileAtomic(metaPath, JSON.stringify(meta, null, 2));
}

/**
 * Device-level 3p config keys (claude_desktop_config.json — NOT the profile;
 * the profile parser rejects catalogUrl as unrecognized). Points the model
 * catalog fetch at the shim's byte-for-byte mirror.
 */
async function applyDeviceCatalogConfig(home) {
  const configPath = path.join(thirdPartyDir(home), "claude_desktop_config.json");
  const config = (await readJson(configPath)) ?? {};
  // No model catalog: with it enabled, the app fills picker entries with the
  // borrowed catalog ids' generic blurbs (and its validation rejects non-
  // catalog ids). Without it, entries render exactly what we write. Delete
  // leftovers from older FireConnect versions that set them — an upgrade
  // must actually turn the catalog off.
  delete config.modelCatalogEnabled;
  delete config.catalogUrl;
  // Default the picker to the 1M-context variant of the default model.
  // Effort is deliberately left unset: new conversations use the Desktop
  // app's own default, and a person's own choice per model still wins.
  config.modelPrefer1mContext = true;
  delete config.defaultModelEffort;
  await writeFileAtomic(configPath, JSON.stringify(config, null, 2));
}

/** Capture the device config keys we touch, for off to restore. */
export async function backupDeviceCatalogConfig(home) {
  const config = (await readJson(path.join(thirdPartyDir(home), "claude_desktop_config.json"))) ?? {};
  const saved = {};
  for (const key of DEVICE_CATALOG_KEYS) if (key in config) saved[key] = config[key];
  return saved;
}

/** Restore the device config keys to their pre-Nexus values. */
export async function restoreDeviceCatalogConfig(home, saved) {
  const configPath = path.join(thirdPartyDir(home), "claude_desktop_config.json");
  const config = (await readJson(configPath)) ?? {};
  for (const key of DEVICE_CATALOG_KEYS) {
    if (saved && key in saved) config[key] = saved[key];
    else delete config[key];
  }
  await writeFileAtomic(configPath, JSON.stringify(config, null, 2));
}

// `defaultModelEffort` stays in the snapshot list so `off` restores a user's
// pre-Nexus value (and clears the key when they had none): `on` itself
// never writes it — the Desktop app default applies while fireconnected.
const DEVICE_CATALOG_KEYS = ["modelCatalogEnabled", "catalogUrl", "modelPrefer1mContext", "defaultModelEffort", "toolSearchEnabled"];

async function fileSize(file) {
  return stat(file).then((s) => s.size, () => 0);
}

/** What the shim wrote to `errorPath` after byte `offset` (this run only). */
async function readNewErrorLog(errorPath, offset) {
  const bytes = await readFile(errorPath).catch(() => Buffer.alloc(0));
  // A log truncated since `offset` was taken is all new.
  return bytes.subarray(bytes.length >= offset ? offset : 0).toString("utf8").trim();
}

/**
 * Explain a shim that never answered, from what it logged during this run:
 * a port conflict, other crash output, or nothing at all (it exited cleanly
 * or the service never started it).
 * @param {{ port: number, newErrors: string, platform?: string }} details
 */
export function shimNotReadyMessage({ port, newErrors, platform = process.platform }) {
  const head = `The Fireworks shim did not start on 127.0.0.1:${port}.`;
  if (/EADDRINUSE/.test(newErrors)) {
    return `${head} Another program is using port ${port}. `
      + `Find it with \`lsof -nP -iTCP:${port} -sTCP:LISTEN\`, quit it, then connect again.`;
  }
  if (newErrors) {
    const tail = newErrors.split("\n").slice(-8).join("\n");
    return `${head} It reported:\n${tail}\nFull log: ~/.nexus/claude-desktop/shim.err.log`;
  }
  const status = platform === "linux"
    ? `systemctl --user status ${SHIM_LABEL}`
    : `launchctl print gui/$(id -u)/${SHIM_LABEL}`;
  return `${head} It exited without an error; check the service with \`${status}\`.`;
}

/**
 * Wait until the listener on `port` proves it is our shim (HMAC over a
 * nonce with the per-install secret). Any other answer on the port — a
 * different user's process holding it — never counts as ready.
 *
 * A port conflict logged early is expected to clear: the service respawns
 * the shim (launchd waits 10 s between respawns, systemd 2 s) and a
 * previous instance may still be letting go of the port. Only a conflict
 * logged after `conflictGraceMs` is current, and that one fails at once
 * instead of waiting out the full timeout. The log is read at most once a
 * second.
 */
export async function waitForShim(port, {
  secret, errorPath, errorOffset = 0, timeoutMs = 20_000, conflictGraceMs = 10_500,
} = {}) {
  const started = Date.now();
  const deadline = started + timeoutMs;
  let recentOffset = null;
  let lastLogRead = 0;
  for (;;) {
    if (await probeShimIdentity(port, secret)) return;
    const now = Date.now();
    if (now > deadline) {
      const newErrors = errorPath ? await readNewErrorLog(errorPath, errorOffset) : "";
      throw new Error(shimNotReadyMessage({ port, newErrors }));
    }
    if (errorPath && now - started >= conflictGraceMs) {
      if (recentOffset === null) {
        recentOffset = await fileSize(errorPath);
      } else if (now - lastLogRead >= 1000) {
        lastLogRead = now;
        if (/EADDRINUSE/.test(await readNewErrorLog(errorPath, recentOffset))) {
          throw new Error(shimNotReadyMessage({ port, newErrors: await readNewErrorLog(errorPath, errorOffset) }));
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/**
 * Put the backed-up profile library back, minus Nexus's own profile, with the
 * user's later changes on top: profiles added or edited since `on` keep their
 * current contents and stay listed, and profiles the user deleted since
 * (gone from both the current listing and the current files) stay deleted.
 * With no later changes the result is the backup byte for byte. Built beside
 * the library and swapped in, so a failure leaves the current one intact.
 * @param {string} lib
 * @param {string} backup
 * @param {{ profileId?: string, meta?: { appliedId?: string|null, entries?: Array<{ id: string }> } | null, readdirFn?: typeof readdir }} options
 */
async function restoreProfileLibrary(lib, backup, { profileId, meta, readdirFn = readdir }) {
  const target = await realpath(lib).catch((error) => {
    if (error.code === "ENOENT") return lib;
    throw error;
  });
  const staged = `${target}.nexus-restore-${randomUUID()}`;
  try {
    const modes = new Map(await copyPrivateTree(backup, staged));
    const savedModes = await readJson(`${backup}.modes.json`);
    if (Array.isArray(savedModes)) {
      for (const entry of savedModes) {
        if (Array.isArray(entry) && typeof entry[0] === "string" && Number.isInteger(entry[1])
          && entry[1] >= 0 && entry[1] <= 0o7777) modes.set(entry[0], entry[1]);
      }
    }
    let current = [];
    try {
      current = await readdirFn(lib, { withFileTypes: true });
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    for (const entry of current) {
      if (entry.name === "_meta.json" || entry.name === `${profileId}.json`) continue;
      const from = path.join(lib, entry.name);
      const to = path.join(staged, entry.name);
      if (entry.isFile()) {
        const before = await readFile(to).catch(() => null);
        const now = await readFile(from);
        if (before && before.equals(now)) {
          modes.set(entry.name, (await stat(from)).mode & 0o7777);
          continue;
        }
      }
      await rm(to, { recursive: true, force: true });
      const currentModes = await copyPrivateTree(from, to, { sourceSymlink: "preserve" });
      for (const [relative, mode] of currentModes) modes.set(path.join(entry.name, relative), mode);
    }
    const backupMeta = await readJson(path.join(staged, "_meta.json"));
    const later = new Map(profileEntries(meta).filter((entry) => entry.id !== profileId).map((entry) => [entry.id, entry]));
    // `on` carries every listed profile over, so a backup entry missing from
    // a readable current listing was deleted by the user. An unreadable
    // listing proves nothing, and the backup is kept whole.
    const currentFiles = new Set(current.map((entry) => entry.name));
    const deleted = (entry) => Array.isArray(meta?.entries) && !later.has(entry.id) && !currentFiles.has(`${entry.id}.json`);
    // A repeat `on` after the user switched away from our profile backs up a
    // library that lists it; restoring that copy would leave a profile
    // pointing at the stopped shim.
    const ours = (entry) => entry.id === profileId;
    const backupEntries = profileEntries(backupMeta).filter((entry) => !ours(entry) && !deleted(entry));
    for (const entry of profileEntries(backupMeta)) {
      if (ours(entry) || deleted(entry)) await rm(profilePath(staged, entry.id), { force: true });
    }
    const stagedOurs = profilePath(staged, profileId);
    if (stagedOurs) await rm(stagedOurs, { force: true });
    const entries = [
      ...backupEntries.map((entry) => later.get(entry.id) ?? entry),
      ...[...later.values()].filter((entry) => !backupEntries.some((old) => old.id === entry.id)),
    ];
    const listed = new Set(entries.map((entry) => entry.id));
    const appliedId = meta?.appliedId === null
      ? null
      : meta?.appliedId !== profileId && listed.has(meta?.appliedId)
        ? meta.appliedId
        : backupMeta?.appliedId !== profileId && listed.has(backupMeta?.appliedId)
          ? backupMeta.appliedId
          : null;
    if (JSON.stringify(entries) !== JSON.stringify(backupMeta?.entries ?? []) || appliedId !== backupMeta?.appliedId) {
      await writeFileAtomic(
        path.join(staged, "_meta.json"),
        JSON.stringify({ ...backupMeta, appliedId, entries }, null, 2),
        { mode: 0o600 },
      );
    }
    await restoreTreeModes(staged, [...modes]);
    const old = `${target}.nexus-old-${randomUUID()}`;
    let movedOld = false;
    try {
      await rename(target, old);
      movedOld = true;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    try {
      await rename(staged, target);
    } catch (error) {
      if (movedOld) await rename(old, target).catch(() => {});
      throw error;
    }
    if (movedOld) await rm(old, { recursive: true, force: true }).catch(() => {});
  } catch (error) {
    await rm(staged, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function backupConfigLibrary(home, { shimUrl } = {}) {
  const lib = configLibraryDir(home);
  try { await stat(lib); } catch { return null; }
  const dest = path.join(backupDir(home), `configLibrary-${Date.now()}-${randomUUID()}`);
  ensurePrivateParent(dest, { root: claudeDesktopDataDir(home) });
  const modes = await copyPrivateTree(lib, dest, { sourceSymlink: "follow" });
  await writePrivateFileAtomic(`${dest}.modes.json`, JSON.stringify(modes), { root: claudeDesktopDataDir(home) });
  // Never bake a shim-pointing appliedId into a backup: off restores the
  // backup wholesale, and a stale shim appliedId would leave the app on a
  // dead gateway instead of Default.
  if (shimUrl) await sanitizeAppliedId(dest, shimUrl);
  printBody("Backed up your previous Desktop setup (undo restores it).");
  return dest;
}

/**
 * Write the shim's service file for this install and (re)start it, then wait
 * until the listener proves it is our shim. A service this call created is
 * removed again on failure; one that already existed is left for `off`.
 * @param {string} home
 * @param {{ port: number, secret: string, allowSystemChanges: boolean, start?: typeof startShimService, wait?: typeof waitForShim }} options
 */
async function installShimService(home, { port, secret, allowSystemChanges, start = startShimService, wait = waitForShim }) {
  const dataDir = claudeDesktopDataDir(home);
  const entry = preferDataDirPath(fileURLToPath(new URL("shim.mjs", import.meta.url)));
  const servicePath = shimServicePath(home);
  const firstInstall = await stat(servicePath).then(() => false, () => true);
  const errorPath = path.join(dataDir, "shim.err.log");
  const errorOffset = await fileSize(errorPath);
  try {
    await mkdir(path.dirname(servicePath), { recursive: true, mode: 0o700 });
    await writeFileAtomic(servicePath, buildShimServiceFile({
      nodeExec: process.execPath,
      entry,
      home,
      ...shimTrustOptions(),
      label: SHIM_LABEL,
      logPath: path.join(dataDir, "shim.log"),
      errorPath,
    }));
    await retireLegacyShimAgent(home, { allowSystemChanges }).catch(() => {});
    await start(servicePath, { allowSystemChanges, label: SHIM_LABEL });
    await wait(port, { secret, errorPath, errorOffset });
  } catch (error) {
    // A first install has no profile state yet, so `off` would not know to
    // remove the service; undo it here (e.g. no systemd user session over
    // SSH). A pre-existing service is left for `off`.
    if (firstInstall) {
      await stopShimService({ allowSystemChanges, label: SHIM_LABEL, unitPath: servicePath }).catch(() => {});
      await rm(servicePath, { force: true });
    }
    throw error;
  }
}

/**
 * Bring the shim back without touching the profile or the key: rewrite its
 * service file for this install (the Node and shim paths `on` would write)
 * and restart it. The fix for a shim that is down after a reboot, an
 * upgrade, or a crash; safe while Claude Desktop is running.
 * @param {string} home
 * @param {{ allowSystemChanges?: boolean, start?: typeof startShimService, wait?: typeof waitForShim }} [options]
 */
export async function restartShim(home, {
  allowSystemChanges = process.env.NEXUS_TEST !== "1", start, wait,
} = {}) {
  const state = await readProfileState(home);
  if (!state?.port || !(await stat(shimStatePath(home)).then(() => true, () => false))) {
    throw new Error("Claude Desktop isn't connected. Run `nexus claude-desktop on`.");
  }
  if (!allowSystemChanges) return;
  const secret = await ensureShimSecret(claudeDesktopDataDir(home));
  await installShimService(home, { port: state.port, secret, allowSystemChanges, start, wait });
}

/**
 * Enable the profile lane: start the shim service, write the 3p profile,
 * migrate sessions. Idempotent; pre-existing profiles are backed up first.
 */
/**
 * `nexus claude-desktop on`. The account's residency is recorded before the
 * shim starts (it forwards to that host). If setup fails before the shim
 * restarts, the previous value is put back, so `status` keeps describing the
 * shim that is running; once it has restarted, the new value is the true one.
 * @param {string} home
 * @param {Parameters<typeof enableProfileLaneSteps>[1]} [options]
 */
export async function enableProfileLane(home, options = {}) {
  const previousResidency = recordedHarnessResidency("claude-desktop", home);
  const progress = { shimRestarted: false };
  try {
    return await enableProfileLaneSteps(home, { ...options, progress });
  } catch (error) {
    if (!progress.shimRestarted && recordedHarnessResidency("claude-desktop", home) !== previousResidency) {
      const { setHarnessState } = await import("../../config/global-config.mjs");
      await setHarnessState(home, "claude-desktop", { residency: previousResidency }).catch(() => {});
    }
    throw error;
  }
}

async function enableProfileLaneSteps(home, {
  allowSystemChanges = true,
  port = SHIM_DEFAULT_PORT,
  model,
  readServiceKey = readServiceGatewayKey,
  listOrgConnectors = listOrgConnectorsViaClaudeCli,
  log = (line) => console.log(line),
  progress = { shimRestarted: false },
} = {}) {
  if (!SUPPORTED_PLATFORMS.includes(process.platform)) {
    throw new Error("Claude Desktop support requires macOS or Linux.");
  }
  const requestedModel = isGemini4NeonModelId(normalizeModelId(model))
    ? canonicalRequestedModelId(model)
    : model?.trim();
  const key = await resolveFireworksKeyWithSource({ home });
  if (!key.key) {
    throw keyStoreUnreadableError()
      ?? new Error("No Fireworks credential found. Run `nexus login` first.");
  }
  // Same stop as every other `on`: never bake a saved key the gateway
  // rejects into the profile or the shim (a dead key would 401 every turn).
  await assertResolvedKeyNotRejected(key.key, { harnessId: "claude-desktop" });
  // Recorded before the shim starts: it forwards to the endpoint for the
  // residency stored here.
  const residencyState = await resolveHarnessResidency(key.key, "claude-desktop", home, { onNote: log });
  if (residencyState.residency !== undefined) {
    const { setHarnessState } = await import("../../config/global-config.mjs");
    await setHarnessState(home, "claude-desktop", residencyState);
  }

  const dataDir = claudeDesktopDataDir(home);
  ensurePrivateParent(path.join(dataDir, ".entry"));
  const shimUrl = `http://127.0.0.1:${port}`;

  const storedCustomModels = await readManualModels(home);
  // FireRouter customs added by an earlier release are dropped, not
  // re-registered: FireRouter selections are retired (see model admission).
  const customModels = storedCustomModels.filter((m) => !isFirerouterModelPattern(m?.shortId ?? ""));

  // Full serverless line-up: auto plus one picker entry per -latest router
  // alias, paired with a unique signed-catalog id (tier-matched when the pool
  // allows) so every entry gets descriptions and an effort menu.
  const {
    models,
    modelMap,
    entries: catalogEntries,
    accountModelIds,
    catalogError,
  } = await loadDesktopLineup({
    apiKey: key.key,
    signedCatalogPath: path.join(dataDir, "catalog", "catalog.json"),
    reservedNames: customModels.map((m) => m.name),
    requestedModel,
  });
  printBody("Setting up Fireworks for Claude Desktop…");

  // The shim trusts the cached account list for a saved model only while the
  // cache belongs to the key it was saved with: re-stamp the ones this
  // account still enables, so a key rotation doesn't hide them.
  const accountKey = catalogKeyFingerprint(key.key);
  let restamped = false;
  for (const m of customModels) {
    if (m.accountKey !== accountKey && accountModelIds.includes(m.shortId)) {
      m.accountKey = accountKey;
      restamped = true;
    }
  }
  if (restamped || customModels.length !== storedCustomModels.length) {
    await writeManualModels(home, customModels);
  }
  const savedNeon = isGemini4NeonModelId(requestedModel)
    && customModels.some((m) => m.shortId === GEMINI_4_NEON_MODEL_ID);
  if (requestedModel && !savedNeon) {
    const pair = await customModelEntry(home, requestedModel, {
      usedNames: models.map((m) => m.name),
      accountModelIds,
    });
    if (!pair) throw catalogError ?? new Error(modelNotAvailableMessage(requestedModel));
    const saved = customModels.find((m) => m.shortId === pair.shortId);
    if (!saved) {
      customModels.push({
        shortId: pair.shortId,
        name: pair.entry.name,
        label: pair.entry.labelOverride,
        tier: pair.entry.anthropicFamilyTier,
        accountKey,
      });
      await writeManualModels(home, customModels);
    } else if (saved.accountKey !== accountKey) {
      saved.accountKey = accountKey;
      await writeManualModels(home, customModels);
    }
  }

  const offeredCustomModels = customModels.filter((m) => isCustomModelOffered(m, catalogEntries, accountModelIds));

  // Names only (profile-state and the summary); syncProfileConnectors below
  // is what lands connectors and their OAuth clients in the profile.
  // Unmigratable entries (relay URLs, claude.ai-hosted without a client) are
  // only detected so sync can report them as skipped — they are not connectors.
  const connectors = (await detectConnectors(home)).filter((e) => !isUnmigratable(e));

  const lib = configLibraryDir(home);
  const { profileId } = await withProfileStateLock(home, async () => {
    const existing = await readJson(path.join(lib, "_meta.json"));
    const priorState = await readProfileState(home);
    // Our profile is recognized by content (shim fingerprint) and the durable
    // registry, not only by profile-state: older installs may carry a stale
    // Fireworks profile with no state file. Adopting its id means a re-on
    // UPDATES it in place instead of duplicating.
    const shimProfileId = await detectShimProfileId(lib, shimUrl, home);
    const id = priorState?.profileId ?? shimProfileId ?? randomUUID();
    const appliedIsOurs = existing?.appliedId === id;
    // A repeat on must not wipe the path to the user's pre-Nexus profiles, and
    // neither may a retry after an on that failed partway.
    const backup = appliedIsOurs || (priorState && !priorState.enabled)
      ? (priorState?.backup ?? null)
      : existing
        ? await backupConfigLibrary(home, { shimUrl })
        : null;

    // Recapture only when there is no prior snapshot — a repeat on would
    // otherwise back up Nexus's own keys and off would restore them.
    const deviceBackup = priorState?.deviceBackup ?? (await backupDeviceCatalogConfig(home));
    const excludedConnectors = priorState?.excludedConnectors ?? (await readConnectorStore(home)).excluded;
    const writeState = (enabled) => writePrivateFileAtomic(profileStatePath(home), JSON.stringify({
      enabled, lane: "profile", port, profileId: id, backup, deviceBackup,
      connectors: connectors.map((c) => c.name),
      retainedConnectors: [],
      excludedConnectors,
      writtenAt: new Date().toISOString(),
    }, null, 2));
    // Record the backups before the shim service or profile changes, so `off`
    // can undo an `on` that fails partway and a retried `on` keeps the
    // pre-Nexus snapshots.
    if (!priorState?.enabled) await writeState(false);
    // Uninstall finds Desktop through this flag, so set it before the first
    // write to Desktop; `off` clears it only after restoring.
    await markHarnessEnabled(home);

    const stateModelMap = {
      ...modelMap,
      models: { ...(modelMap.models ?? {}), ...Object.fromEntries(customModels.map((m) => [m.name, m.shortId])) },
    };
    await writePrivateFileAtomic(shimStatePath(home), JSON.stringify({ port, modelMap: stateModelMap }, null, 2));
    // Before the service starts, so the shim can prove itself on first probe.
    const shimSecret = await ensureShimSecret(dataDir);
    if (process.env.NEXUS_TEST !== "1" && allowSystemChanges) {
      await installShimService(home, { port, secret: shimSecret, allowSystemChanges });
      progress.shimRestarted = true;
    }

    await mkdir(lib, { recursive: true, mode: 0o700 });
    // Connectors: preserve what the applied profile already has; when it has
    // none (first on, or off deleted it), restore from the durable store so an
    // off/on cycle keeps the user's mcp add/sync setup.
    const durableStore = await readConnectorStore(home);
    const priorProfile = await readJson(profilePath(lib, id));
    const profileServers = priorProfile?.managedMcpServers;
    const existingServers = Array.isArray(profileServers) ? profileServers : durableStore.servers;
    const coworkEgressAllowedHosts = egressHosts(priorProfile, await readJson(egressStorePath(home)));
    await writeCredentialProfile(profilePath(lib, id), (credential) => JSON.stringify(buildProfile({
      shimUrl, apiKey: credential, models, existingServers, customModels: offeredCustomModels, coworkEgressAllowedHosts,
    }), null, 2), { home, dataDir, key: key.key, readServiceKey, warn: printNote });

    const entries = (existing?.entries ?? []).filter((e) => e.id !== id);
    entries.push({ id, name: "Fireworks" });
    await writeFileAtomic(path.join(lib, "_meta.json"), JSON.stringify({ appliedId: id, entries }, null, 2), { mode: 0o600 });
    await rememberWrittenProfile(home, id);

    await applyDeviceCatalogConfig(home);

    await writeState(true);
    return { profileId: id };
  });

  // Run the additive skills copy outside the lock so slow plugin trees cannot
  // block `off` or rewrite profile-state.json after a concurrent disable.
  const migrated = await migrateSkillsPlugin(home, { log });
  if (migrated) log(`Copied ${migrated} skills/plugin file(s) into the 3p deployment.`);

  // Reconcile the freshly written profile with every detection source (session
  // files, pre-Nexus config, org registry) — this is what actually lands
  // the detected connectors; the write above only seeds/restores them.
  let synced = null;
  try {
    synced = await syncProfileConnectors(home, { listOrgConnectors });
  } catch (error) {
    log(`Connector sync skipped: ${error?.message ?? error}`);
  }

  if (synced?.total) printNote(`${synced.total} connector(s) are set up.`);
  for (const line of syncReportLines(synced ?? {})) printNote(line);
  return { port, profileId, connectors: synced?.total ?? connectors.length, migrated,
    models: [...models.map((m) => m.labelOverride ?? m.name), ...offeredCustomModels.map((m) => m.label)] };
}

/** Disable the profile lane: restore the backed-up profiles (or remove ours) and stop the shim. */
export async function disableProfileLane(home, {
  allowSystemChanges = true,
  log = (line) => console.log(line),
  readdirFn = readdir,
} = {}) {
  const hasDataDir = await stat(claudeDesktopDataDir(home)).then(() => true, () => false);
  if (!hasDataDir) {
    await removeDesktopCredential(claudeDesktopDataDir(home));
    log("Desktop profile lane is not configured; nothing to do.");
    return;
  }
  await withProfileStateLock(home, async () => {
    const state = await readProfileState(home);
    if (!state) {
      await removeDesktopCredential(claudeDesktopDataDir(home));
      log("Desktop profile lane is not configured; nothing to do.");
      return;
    }

    const lib = configLibraryDir(home);
    const meta = await readJson(path.join(lib, "_meta.json"));
    // Snapshot the connector setup before the profile/state files go away, so a
    // later on restores it (see the durable connector store).
    try {
      const profile = state.profileId ? await readJson(profilePath(lib, state.profileId)) : null;
      await persistConnectorStore(home, { servers: profile?.managedMcpServers, excluded: state.excludedConnectors });
      const hosts = userEgressHosts(profile);
      if (hosts) await writePrivateFileAtomic(egressStorePath(home), JSON.stringify(hosts, null, 2));
      else await rm(egressStorePath(home), { force: true });
    } catch { /* best effort — the store may already hold the latest writes */ }
    await restoreDeviceCatalogConfig(home, state.deviceBackup).catch((error) => log(`Device config restore skipped: ${error?.message ?? error}`));
    if (state.backup) {
      // Restore the pre-fireconnect profiles, keeping what the user changed
      // since — except a backup whose appliedId points at a shim profile (older
      // installs) would leave the app on the now-dead gateway. Fall back to
      // Default in that case.
      await restoreProfileLibrary(lib, state.backup, { profileId: state.profileId, meta, readdirFn });
      await sanitizeAppliedId(lib, `http://127.0.0.1:${state.port ?? SHIM_DEFAULT_PORT}`);
      log("Restored the Desktop setup you had before.");
    } else {
      // Remove ours even when the user has since selected another profile (or
      // Default) in Desktop, keeping their selection.
      const applied = meta?.appliedId === state.profileId;
      const listed = Array.isArray(meta?.entries) && meta.entries.some((e) => e?.id === state.profileId);
      const ourFile = profilePath(lib, state.profileId);
      if (ourFile) await rm(ourFile, { force: true });
      if (applied || listed) {
        const entries = (meta.entries ?? []).filter((e) => e?.id !== state.profileId);
        const appliedId = applied ? (entries[0]?.id ?? null) : meta.appliedId;
        await writeFileAtomic(path.join(lib, "_meta.json"), JSON.stringify({ ...meta, appliedId, entries }, null, 2), { mode: 0o600 });
        await sanitizeAppliedId(lib, `http://127.0.0.1:${state.port ?? SHIM_DEFAULT_PORT}`);
      }
      log("Removed the Fireworks provider profile.");
    }

    await removeDesktopCredential(claudeDesktopDataDir(home));
    if (process.env.NEXUS_TEST !== "1" && allowSystemChanges) {
      await stopShimService({ allowSystemChanges, label: SHIM_LABEL, unitPath: shimServicePath(home) });
      await retireLegacyShimAgent(home, { allowSystemChanges }).catch(() => {});
    }
    // Only now that profiles are restored and the shim is stopped: uninstall
    // discovery reads this flag, so clearing it earlier would let a failed off
    // drop Claude Desktop (and its profile backup) from a later uninstall.
    await markHarnessEnabled(home, false);
    await rm(shimServicePath(home), { force: true });
    await rm(shimStatePath(home), { force: true });
    await rm(profileStatePath(home), { force: true });
    // Sessions are NOT migrated: each deployment keeps its own conversation
    // history. Skills/plugin assets flow one way (claude.ai -> 3p) on `on`.
    printBody("Quit and reopen Claude Desktop — you're back to your normal setup.");
  });
}

/** Read-only profile-lane status: state + bounded shim probe. */
export async function readProfileStatus(home) {
  const state = await readProfileState(home);
  let shimHealthy = false;
  let shimUnverified = false;
  if (state?.port) {
    // Healthy only when the listener proves it is our shim: any process can
    // answer on a loopback port.
    const secret = await readShimSecret(claudeDesktopDataDir(home));
    shimHealthy = await probeShimIdentity(state.port, secret, { timeoutMs: 1500 });
    // Something answers but can't prove it is our shim: a shim from before
    // this check that hasn't restarted yet, or another program on the port.
    if (!shimHealthy) {
      try {
        const res = await fetch(`http://127.0.0.1:${state.port}/`, { signal: AbortSignal.timeout(1500) });
        shimUnverified = res.ok;
      } catch { shimUnverified = false; }
    }
  }
  let appliedProfileIsOurs = false;
  const meta = await readJson(path.join(configLibraryDir(home), "_meta.json"));
  if (state?.profileId && meta?.appliedId === state.profileId) appliedProfileIsOurs = true;
  return { state, shimHealthy, shimUnverified, appliedProfileIsOurs };
}
