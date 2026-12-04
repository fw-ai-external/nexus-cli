import { randomBytes } from "node:crypto";
import { chmodSync, constants, closeSync, fchmodSync, fsyncSync, ftruncateSync, mkdirSync, openSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, open, stat, unlink } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

/**
 * Refuse a relative destination that lives under a `.nexus` path. Such a
 * write would create `.nexus` in the caller's current directory (B-02). Only
 * the async writer is guarded here; the sync writer keeps its historical
 * contract (M2.R12).
 * @param {string} filePath
 */
function assertNoRelativeNexusDestination(filePath) {
  if (path.isAbsolute(filePath)) {
    return;
  }
  const segments = String(filePath).split(/[\\/]+/);
  if (segments.includes(".nexus")) {
    throw new Error(
      `Refusing to write "${filePath}": a .nexus destination must be an absolute path. `
      + "Pass an absolute home directory with --home or set HOME.",
    );
  }
}

async function existingFileMode(filePath) {
  try {
    return (await stat(filePath)).mode & 0o777;
  } catch (error) {
    if (error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

const BUSY_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"]);
const BUSY_RETRY_DELAYS_MS = [20, 40, 80, 160];

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, Math.ceil(ms)));
}

function jitteredBusyDelay(baseMs) {
  return baseMs * (1 + Math.random() * 0.2);
}

function syncParentDir(dirPath) {
  if (process.platform === "win32") return;
  let fd;
  try {
    fd = openSync(dirPath, constants.O_RDONLY);
    fsyncSync(fd);
  } catch (error) {
    if (error?.code === "EINVAL" || error?.code === "EISDIR") return;
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function removeQuietly(filePath) {
  try {
    unlinkSync(filePath);
  } catch {
    // Best effort; the temp file may already be gone.
  }
}

function busyReplaceError(destPath) {
  return new Error(
    `Nexus could not replace ${destPath} because another program holds it open. `
    + "Close the program and retry.",
  );
}

function truncateInPlace(destPath, data) {
  const originalMode = statSync(destPath).mode & 0o777;
  const fd = openSync(destPath, "r+");
  try {
    ftruncateSync(fd, 0);
    writeFileSync(fd, data);
    fchmodSync(fd, originalMode);
  } finally {
    closeSync(fd);
  }
}

/**
 * Rename `tempPath` onto `destPath`, retrying transient Windows lock errors
 * (EPERM, EBUSY, EACCES, ENOTEMPTY) up to five attempts with jittered delays
 * of 20, 40, 80, 160 ms. Outside win32, or for any other error code, the first
 * error is rethrown unchanged. On the final win32 failure the destination
 * read-only flag is cleared and, when the destination exists, it is rewritten
 * in place; the temp file is then removed and a busy-file error is thrown when
 * the fallback cannot complete. On POSIX success the parent directory is
 * synced (EINVAL and EISDIR count as success).
 *
 * @param {string} tempPath
 * @param {string} destPath
 * @param {string|Buffer} data Content used by the truncate-in-place fallback.
 */
export function renameWithBusyRetry(tempPath, destPath, data) {
  const isWin32 = process.platform === "win32";
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      renameSync(tempPath, destPath);
    } catch (error) {
      if (!isWin32 || !BUSY_RETRY_CODES.has(error?.code)) {
        throw error;
      }
      if (attempt < BUSY_RETRY_DELAYS_MS.length) {
        sleepSync(jitteredBusyDelay(BUSY_RETRY_DELAYS_MS[attempt]));
      }
      continue;
    }
    syncParentDir(path.dirname(destPath));
    return;
  }
  // win32: five attempts exhausted on a transient lock error.
  try {
    chmodSync(destPath, statSync(destPath).mode | 0o600);
  } catch {
    // Best effort; the rewrite below reports hard failures.
  }
  let destExists = true;
  try {
    statSync(destPath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    destExists = false;
  }
  if (destExists) {
    try {
      truncateInPlace(destPath, data);
    } catch {
      removeQuietly(tempPath);
      throw busyReplaceError(destPath);
    }
  }
  removeQuietly(tempPath);
  if (!destExists) {
    throw busyReplaceError(destPath);
  }
}

/**
 * Write a file atomically: write to a temp file in the same directory, then
 * rename over the target. On POSIX the rename is atomic, so readers (e.g.
 * Claude Code loading settings.json) never observe a truncated file even if
 * this process is killed mid-write. When `mode` is omitted, an existing
 * target's permissions are preserved rather than replaced by the process
 * umask's default.
 *
 * @param {string} filePath
 * @param {string} data
 * @param {{ mode?: number }} [options]
 */
export async function writeFileAtomic(filePath, data, { mode } = {}) {
  assertNoRelativeNexusDestination(filePath);
  await mkdir(path.dirname(filePath), { recursive: true });
  const targetMode = mode ?? await existingFileMode(filePath) ?? (0o666 & ~process.umask());
  const tempPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${randomBytes(6).toString("hex")}.tmp`,
  );
  let handle;
  let created = false;
  try {
    handle = await open(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL
      | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW), 0o600);
    created = true;
    await handle.writeFile(data);
    if (targetMode !== undefined) await handle.chmod(targetMode);
    await handle.sync();
    await handle.close();
    handle = null;
    renameWithBusyRetry(tempPath, filePath, data);
  } catch (error) {
    await handle?.close();
    if (created) await unlink(tempPath).catch(() => {});
    throw error;
  }
}

function existingFileModeSync(filePath) {
  try {
    return statSync(filePath).mode & 0o777;
  } catch (error) {
    if (error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

/**
 * Write a file atomically from a synchronous caller.
 * @param {string} filePath
 * @param {string} data
 * @param {{ mode?: number }} [options]
 */
export function writeFileAtomicSync(filePath, data, { mode } = {}) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const targetMode = mode ?? existingFileModeSync(filePath) ?? (0o666 & ~process.umask());
  const tempPath = path.join(
    path.dirname(filePath),
    `${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  let fd;
  let created = false;
  try {
    fd = openSync(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL
      | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW), 0o600);
    created = true;
    writeFileSync(fd, data);
    if (targetMode !== undefined) fchmodSync(fd, targetMode);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameWithBusyRetry(tempPath, filePath, data);
  } catch (error) {
    try {
      if (fd !== undefined) closeSync(fd);
      if (created) unlinkSync(tempPath);
    } catch {
      // The temp file may not have been created.
    }
    throw error;
  }
}
