import { lstat, open } from "node:fs/promises";
import process from "node:process";
import { writeFileAtomic } from "./atomic-write.mjs";

/** @typedef {{ existed: boolean, raw: string, mode?: number, gid?: number }} RawSnapshot */

/** @returns {Promise<RawSnapshot>} */
export async function readRawSnapshotIfExists(filePath) {
  let handle;
  try {
    handle = await open(filePath, "r");
  } catch (error) {
    if (error.code === "ENOENT") return { existed: false, raw: "" };
    throw error;
  }
  try {
    const raw = await handle.readFile("utf8");
    if (process.platform === "win32") return { existed: true, raw };
    const { mode, gid, dev, ino } = await handle.stat();
    const entry = await lstat(filePath).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (!entry || entry.isSymbolicLink() || entry.dev !== dev || entry.ino !== ino) {
      return { existed: true, raw, mode: mode & 0o700 };
    }
    return { existed: true, raw, mode: mode & 0o777, gid };
  } finally {
    await handle.close();
  }
}

export function writeRawSnapshot(filePath, { raw, mode, gid }) {
  if (process.platform === "win32") return writeFileAtomic(filePath, raw);
  const fileMode = Number.isInteger(mode) && mode >= 0 && mode <= 0o777 ? mode : 0o600;
  const savedGid = Number.isInteger(gid) && gid >= 0 && gid < 0xffffffff ? gid : undefined;
  return writeFileAtomic(filePath, raw, {
    mode: savedGid === undefined ? fileMode & 0o700 : fileMode,
    dirMode: 0o700,
    gid: savedGid,
  });
}
