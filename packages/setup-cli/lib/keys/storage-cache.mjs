import { Buffer } from "node:buffer";
import { constants as fsConstants } from "node:fs";
import { lstat, open, unlink } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "../io/atomic-write.mjs";
import { ensurePrivateParent } from "../io/private-files.mjs";

/** @typedef {"keychain" | "file" | "plaintext"} CachedKeyStorage */

const CACHE_RELATIVE_PATH = ".nexus/key-storage.json";
const LEGACY_CACHE_RELATIVE_PATH = ".nexus/secret-backend.json";
const MAX_STORAGE_CACHE_BYTES = 64 * 1024;

/** When set, ignore ~/.nexus/key-storage.json and re-probe secure storage. */
export const REPROBE_KEY_STORAGE_ENV = "NEXUS_REPROBE_KEY_STORAGE";
const LEGACY_REPROBE_KEY_STORAGE_ENV = "FIRECONNECT_REPROBE_SECRET_BACKEND";

/**
 * @typedef {{ storage: CachedKeyStorage, reason: string }} KeyStorageCacheEntry
 */

/** @type {Map<string, KeyStorageCacheEntry>} */
const processCache = new Map();

/**
 * @param {string} home
 * @returns {string}
 */
function cachePath(home) {
  return path.join(home, CACHE_RELATIVE_PATH);
}

/**
 * @param {string} home
 * @returns {string}
 */
function legacyCachePath(home) {
  return path.join(home, LEGACY_CACHE_RELATIVE_PATH);
}

/**
 * @returns {boolean}
 */
export function reprobeKeyStorageEnvSet() {
  return Boolean(
    process.env[REPROBE_KEY_STORAGE_ENV]?.trim()
    || process.env[LEGACY_REPROBE_KEY_STORAGE_ENV]?.trim(),
  );
}

async function readBoundedCacheFile(filePath) {
  let handle;
  try {
    if (!fsConstants.O_NOFOLLOW) {
      const linkInfo = await lstat(filePath);
      if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) {
        return null;
      }
    }
    handle = await open(
      filePath,
      fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0),
    );
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_STORAGE_CACHE_BYTES) {
      return null;
    }
    const chunks = [];
    let total = 0;
    while (total <= MAX_STORAGE_CACHE_BYTES) {
      const toRead = Math.min(16 * 1024, MAX_STORAGE_CACHE_BYTES + 1 - total);
      const chunk = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(chunk, 0, toRead, total);
      if (bytesRead === 0) break;
      chunks.push(bytesRead === toRead ? chunk : chunk.subarray(0, bytesRead));
      total += bytesRead;
    }
    if (total > MAX_STORAGE_CACHE_BYTES) {
      return null;
    }
    return total > 0 ? Buffer.concat(chunks, total).toString("utf8") : "";
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * @param {string} home
 * @returns {Promise<string | null>}
 */
async function readCacheFileContents(home) {
  for (const filePath of [cachePath(home), legacyCachePath(home)]) {
    try {
      const content = await readBoundedCacheFile(filePath);
      if (content !== null) {
        return content;
      }
      return null;
    } catch (error) {
      const code = /** @type {NodeJS.ErrnoException} */ (error).code;
      if (code === "ENOENT" || code === "ELOOP") {
        continue;
      }
      throw error;
    }
  }
  return null;
}

/**
 * @param {string} home
 * @param {{ fresh?: boolean }} [options]
 * @returns {Promise<KeyStorageCacheEntry | null>}
 */
export async function readKeyStorageCacheEntry(home, { fresh = false } = {}) {
  if (!home) {
    return null;
  }
  if (reprobeKeyStorageEnvSet()) {
    return null;
  }
  if (fresh) processCache.delete(home);
  if (processCache.has(home)) {
    return processCache.get(home) ?? null;
  }
  const raw = await readCacheFileContents(home);
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    const storage = parsed?.storage ?? parsed?.backend;
    if (storage === "keychain" || storage === "file" || storage === "plaintext") {
      const entry = {
        storage,
        reason: typeof parsed?.reason === "string" ? parsed.reason.trim() : "",
      };
      processCache.set(home, entry);
      return entry;
    }
  } catch {
    // ignore corrupt cache
  }
  return null;
}

/**
 * @param {string} home
 * @returns {Promise<CachedKeyStorage | null>}
 */
export async function readKeyStorageCache(home) {
  const entry = await readKeyStorageCacheEntry(home);
  return entry?.storage ?? null;
}

/**
 * @param {string} home
 * @param {CachedKeyStorage} storage
 * @param {string} [reason]
 */
export async function writeKeyStorageCache(home, storage, reason = "") {
  if (!home) {
    return;
  }
  processCache.set(home, { storage, reason: reason.trim() });
  ensurePrivateParent(cachePath(home));
  await writeFileAtomic(
    cachePath(home),
    `${JSON.stringify({
      storage,
      reason: reason || undefined,
      updatedAt: new Date().toISOString(),
    })}\n`,
    { mode: 0o600 },
  );
  try {
    await unlink(legacyCachePath(home));
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") {
      throw error;
    }
  }
}

/**
 * @param {string} [home]
 */
export async function clearKeyStorageCache(home) {
  if (home) {
    processCache.delete(home);
    for (const filePath of [cachePath(home), legacyCachePath(home)]) {
      try {
        await unlink(filePath);
      } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") {
          throw error;
        }
      }
    }
    return;
  }
  processCache.clear();
}
