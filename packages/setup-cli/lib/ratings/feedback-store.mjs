import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { link, lstat, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import {
  feedbackPolicyScope,
  refreshFeedbackPolicy,
  resolveFeedbackEnabled,
} from "../../mods/ultrafast-fireworks/hooks/feedback-policy.mjs";
import { GLOBAL_CONFIG_MAX_BYTES, globalConfigPath } from "../config/global-config.mjs";
import { RESIDENCY_INFERENCE_ORIGINS } from "../fireworks/residency-regions.mjs";
import { writeFileAtomic } from "../io/atomic-write.mjs";
import { ensurePrivateParent, writePrivateFileAtomic } from "../io/private-files.mjs";
import { sanitizeSingleLine } from "../ui/sanitize.mjs";
import {
  FEEDBACK_STATE_LOCK_RELATIVE_PATH,
  FEEDBACK_STATE_LOCK_RETRY_MS,
  FEEDBACK_STATE_LOCK_STALE_MS,
  FEEDBACK_STATE_LOCK_WAIT_MS,
  FEEDBACK_STATE_RELATIVE_PATH,
  applyActiveFeedbackNudge,
  applySessionRated,
  normalizeFeedbackSettings,
  normalizeFeedbackState,
} from "./feedback-mode.mjs";
import { FIREWORKS_GATEWAY_URL } from "./rate-core.mjs";

const MAX_FEEDBACK_FILE_BYTES = 128 * 1024;
const MAX_LOCK_FILE_BYTES = 1024;
const LOCK_FUTURE_SKEW_MS = 60_000;

export function feedbackStatePath(home) {
  return path.join(home, FEEDBACK_STATE_RELATIVE_PATH);
}

export function feedbackStateLockPath(home) {
  return path.join(home, FEEDBACK_STATE_LOCK_RELATIVE_PATH);
}

export async function readBoundedRegularJson(
  filePath,
  maxBytes = MAX_FEEDBACK_FILE_BYTES,
  { openFn = open, lstatFn = lstat } = {},
) {
  if (!(maxBytes > 0)) return null;
  let handle;
  try {
    const noFollow = process.platform === "win32" ? 0 : (fsConstants.O_NOFOLLOW ?? 0);
    if (!noFollow) {
      const linkInfo = await lstatFn(filePath);
      if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) {
        return null;
      }
    }
    const flags = fsConstants.O_RDONLY
      | (process.platform === "win32" ? 0 : (fsConstants.O_NONBLOCK ?? 0))
      | noFollow;
    handle = await openFn(filePath, flags);
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) {
      return null;
    }
    const chunks = [];
    let length = 0;
    const chunkSize = Math.min(64 * 1024, maxBytes + 1);
    while (length <= maxBytes) {
      const toRead = Math.min(chunkSize, maxBytes + 1 - length);
      const chunk = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(chunk, 0, toRead, length);
      if (bytesRead === 0) break;
      chunks.push(bytesRead === toRead ? chunk : chunk.subarray(0, bytesRead));
      length += bytesRead;
    }
    if (length > maxBytes) {
      return null;
    }
    const parsed = JSON.parse(Buffer.concat(chunks, length).toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function isLockStale(info, parsed, clockMs, staleMs) {
  const createdAt = typeof parsed?.createdAt === "number" && Number.isFinite(parsed.createdAt) && parsed.createdAt > 0
    ? parsed.createdAt
    : 0;
  const refTs = createdAt || info.mtimeMs;
  if (!(refTs > 0)) return false;
  return (clockMs - refTs >= staleMs) || (refTs - clockMs > LOCK_FUTURE_SKEW_MS);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function releaseFeedbackLock(lockPath, token) {
  try {
    const info = await lstat(lockPath);
    if (info.isSymbolicLink() || !info.isFile()) return;
    const parsed = await readBoundedRegularJson(lockPath, MAX_LOCK_FILE_BYTES);
    if (parsed?.token !== token) return;
    await unlink(lockPath);
  } catch {
    // Best-effort cleanup if the lock was already released or stolen after staleness.
  }
}

async function tryClearStaleLock(lockPath, expectedToken, clock, staleMs) {
  const asidePath = `${lockPath}.stale.${randomBytes(6).toString("hex")}`;
  try {
    await rename(lockPath, asidePath);
  } catch {
    return false;
  }
  try {
    const asideInfo = await lstat(asidePath);
    if (asideInfo.isSymbolicLink() || !asideInfo.isFile()) {
      return false;
    }
    const asideParsed = await readBoundedRegularJson(asidePath, MAX_LOCK_FILE_BYTES);
    const sameHolder = !expectedToken || asideParsed?.token === expectedToken;
    if (sameHolder && isLockStale(asideInfo, asideParsed, clock(), staleMs)) {
      await unlink(asidePath).catch(() => {});
      return true;
    }
    // Another process replaced the lock with a fresh one right before our rename: restore it.
    await link(asidePath, lockPath).catch(() => {});
    await unlink(asidePath).catch(() => {});
    return false;
  } catch {
    await unlink(asidePath).catch(() => {});
    return false;
  }
}

export async function withFeedbackStateLock(
  home,
  fn,
  {
    lockPath,
    clock = Date.now,
    staleMs = FEEDBACK_STATE_LOCK_STALE_MS,
    waitMs = FEEDBACK_STATE_LOCK_WAIT_MS,
    retryMs = FEEDBACK_STATE_LOCK_RETRY_MS,
  } = {},
) {
  if (!home) return { ok: false, acquired: false };
  lockPath ??= feedbackStateLockPath(home);
  const existing = await lstat(lockPath).catch(() => null);
  if (existing?.isSymbolicLink() || (existing && !existing.isFile())) {
    return { ok: false, acquired: false };
  }
  try {
    ensurePrivateParent(lockPath, { root: path.join(home, ".nexus") });
  } catch {
    return { ok: false, acquired: false };
  }

  const token = `${process.pid}-${randomBytes(8).toString("hex")}`;
  const openFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL
    | (process.platform === "win32" ? 0 : fsConstants.O_NOFOLLOW);
  const deadline = clock() + Math.max(0, waitMs);
  const maxAttempts = Math.max(1, Math.ceil(Math.max(1, waitMs) / Math.max(1, retryMs)) + 8);

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let handle;
    let created = false;
    try {
      handle = await open(lockPath, openFlags, 0o600);
      created = true;
      await handle.writeFile(`${JSON.stringify({ token, createdAt: clock() })}\n`, "utf8");
      await handle.close();
      handle = null;
    } catch (error) {
      await handle?.close().catch(() => {});
      if (created) {
        await unlink(lockPath).catch(() => {});
        return { ok: false, acquired: false };
      }
      if (error?.code !== "EEXIST") {
        return { ok: false, acquired: false };
      }
      const info = await lstat(lockPath).catch(() => null);
      if (!info) continue;
      if (info.isSymbolicLink() || !info.isFile()) {
        return { ok: false, acquired: false };
      }
      const parsed = await readBoundedRegularJson(lockPath, MAX_LOCK_FILE_BYTES);
      if (isLockStale(info, parsed, clock(), staleMs)) {
        const cleared = await tryClearStaleLock(lockPath, typeof parsed?.token === "string" ? parsed.token : "", clock, staleMs);
        if (cleared) continue;
      }
      if (clock() >= deadline) {
        return { ok: false, acquired: false };
      }
      await sleep(retryMs);
      continue;
    }

    try {
      const value = await fn();
      return { ok: true, acquired: true, value };
    } finally {
      await releaseFeedbackLock(lockPath, token);
    }
  }
  return { ok: false, acquired: false };
}

function formatFeedbackPolicyError(error, key) {
  const rawCode = typeof error?.code === "string"
    ? error.code
    : typeof error?.cause?.code === "string"
      ? error.cause.code
      : "";
  const code = rawCode ? sanitizeSingleLine(rawCode) : "";
  let message = sanitizeSingleLine(error instanceof Error ? error.message : String(error ?? ""));
  const trimmedKey = typeof key === "string" ? key.trim() : "";
  if (trimmedKey) {
    message = message.replaceAll(trimmedKey, "[redacted]");
  }
  if (code && message && !message.includes(code)) return `${code}: ${message}`;
  return message || code || "unknown error";
}

function warnFeedbackPolicy(error, { scopeFile = "", key = "", warn = console.warn } = {}) {
  const detail = formatFeedbackPolicyError(error, key);
  const target = scopeFile ? ` (${sanitizeSingleLine(scopeFile)})` : "";
  try {
    warn(`Warning: failed to load feedback policy${target}: ${detail}`);
  } catch {
    // Best-effort diagnostic logging.
  }
}

export async function loadFeedbackMode(
  home,
  key,
  gatewayUrl,
  { fetchPolicy, requestedAt, ttlMs, writeFile = writePrivateFileAtomic, warn = console.warn } = {},
) {
  if (!home || typeof key !== "string" || !key.trim() || !gatewayUrl) return "UNSPECIFIED";
  let scope = null;
  try {
    // The regional inference endpoints share account settings with the global gateway.
    const origin = new URL(gatewayUrl).origin;
    const gateway = Object.values(RESIDENCY_INFERENCE_ORIGINS).includes(origin) ? FIREWORKS_GATEWAY_URL : origin;
    scope = await feedbackPolicyScope(home, gateway, key);
    if (!scope) {
      warnFeedbackPolicy(new Error("Web Crypto subtle.digest is unavailable"), { key, warn });
      return "UNSPECIFIED";
    }
    const entry = await refreshFeedbackPolicy(scope, {
      readJson: file => readBoundedRegularJson(file, 1024),
      writeJson: async (file, value) => {
        try {
          await writeFile(file, JSON.stringify(value), { root: path.join(home, ".nexus") });
        } catch (error) {
          warnFeedbackPolicy(error, { scopeFile: scope?.file, key, warn });
          throw error;
        }
      },
      withLock: async (fn) => {
        const result = await withFeedbackStateLock(home, fn, { lockPath: `${scope.file}.lock`, waitMs: 250 });
        if (!result.acquired) {
          warnFeedbackPolicy(
            Object.assign(new Error("timed out acquiring policy cache lock"), { code: "ELOCKTIMEOUT" }),
            { scopeFile: scope?.file, key, warn },
          );
        }
        return result;
      },
      fetchPolicy, requestedAt, ttlMs,
    });
    return entry?.mode ?? "UNSPECIFIED";
  } catch (error) {
    warnFeedbackPolicy(error, { scopeFile: scope?.file, key, warn });
    return "UNSPECIFIED";
  }
}

export async function readFeedbackConfig(home, { key, gatewayUrl = FIREWORKS_GATEWAY_URL } = {}) {
  const raw = home ? await readBoundedRegularJson(globalConfigPath(home), GLOBAL_CONFIG_MAX_BYTES) : null;
  const settings = normalizeFeedbackSettings(raw?.feedback);
  if (home && typeof key === "string" && key.trim() && gatewayUrl && typeof globalThis.crypto?.subtle?.digest !== "function") {
    return { ...settings, enabled: false };
  }
  const mode = await loadFeedbackMode(home, key, gatewayUrl);
  return { ...settings, enabled: resolveFeedbackEnabled(settings.enabled, mode) };
}

export async function readFeedbackState(home) {
  if (!home) return normalizeFeedbackState(null);
  const raw = await readBoundedRegularJson(feedbackStatePath(home));
  return normalizeFeedbackState(raw);
}

export async function writeFeedbackState(home, state) {
  if (!home) return false;
  const target = feedbackStatePath(home);
  const existing = await lstat(target).catch(() => null);
  if (existing?.isSymbolicLink() || (existing && !existing.isFile())) return false;
  ensurePrivateParent(target, { root: path.join(home, ".nexus") });
  const payload = `${JSON.stringify(normalizeFeedbackState(state), null, 2)}\n`;
  await writeFileAtomic(target, payload, { mode: 0o600, dirMode: 0o700 });
  return true;
}

export async function updateFeedbackState(home, mutator, lockOptions) {
  if (!home || typeof mutator !== "function") return false;
  try {
    const result = await withFeedbackStateLock(
      home,
      async () => {
        const current = await readFeedbackState(home);
        const next = await mutator(current);
        if (!next) return false;
        return await writeFeedbackState(home, next);
      },
      lockOptions,
    );
    return Boolean(result.ok && result.acquired && result.value);
  } catch {
    return false;
  }
}

export async function recordClaudeActiveFeedbackNudge(
  home,
  { sessionId, now = Date.now(), cooldownMinutes, lockOptions } = {},
) {
  if (!home || !sessionId) return false;
  return updateFeedbackState(
    home,
    (current) => applyActiveFeedbackNudge(current, {
      sessionId,
      now,
      ...(cooldownMinutes !== undefined ? { cooldownMinutes } : {}),
    }),
    lockOptions,
  );
}

export async function recordClaudeSessionRated(
  home,
  { sessionId, grade = "", now = Date.now(), lockOptions } = {},
) {
  if (!home || !sessionId) return false;
  return updateFeedbackState(
    home,
    (current) => applySessionRated(current, { sessionId, grade, now }),
    lockOptions,
  );
}
