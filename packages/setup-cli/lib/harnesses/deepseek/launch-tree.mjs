import { lstat, opendir, readlink } from "node:fs/promises";
import path from "node:path";
import { assertNoDeepseekMacAclGrants } from "./macos-acl.mjs";
import { assertPrivateDeepseekWindowsAcl } from "./windows-acl.mjs";
import { createDeepseekPosixPermissionCheck } from "./posix-permissions.mjs";

const MAX_ENTRIES = 50_000;
const MAX_PATH_BYTES = 12 * 1024 * 1024;
const MAX_DEPTH = 64;
const SCAN_TIMEOUT_MS = 10_000;
const DIRECTORY = Symbol("directory");

function resolvesInsideTree(root, link, entries) {
  let dir = path.dirname(link);
  let parts = entries.get(link).split(path.sep);
  let hops = 0;
  while (parts.length) {
    const part = parts.shift();
    if (!part || part === ".") continue;
    if (part === "..") {
      if (dir === root) return false;
      dir = path.dirname(dir);
      continue;
    }
    const file = path.join(dir, part);
    const entry = entries.get(file);
    if (entry === DIRECTORY) dir = file;
    else if (entry === null) return parts.length === 0;
    else if (entry !== undefined && ++hops <= 40) parts.unshift(...entry.split(path.sep));
    else return false;
  }
  return true;
}

export async function trustedDeepseekLaunchTree(root, { deadline = performance.now() + SCAN_TIMEOUT_MS, queueWindowsAcl, permissions } = {}) {
  const windows = process.platform === "win32";
  const check = permissions ?? createDeepseekPosixPermissionCheck();
  const entries = new Map();
  const links = [];
  let pathBytes = 0;

  async function scan(file, depth) {
    pathBytes += Buffer.byteLength(file, "utf8");
    if (entries.size >= MAX_ENTRIES || pathBytes > MAX_PATH_BYTES || depth > MAX_DEPTH
      || performance.now() > deadline) return false;
    const info = await lstat(file);
    if (!windows && (info.uid !== 0 && info.uid !== process.geteuid())) return false;
    if (info.isSymbolicLink()) {
      if (windows || depth === 0) return false;
      const target = await readlink(file);
      if (!target || path.isAbsolute(target)) return false;
      entries.set(file, target);
      links.push(file);
      return true;
    }
    if (!windows && check.writableByOthers(info, file)) return false;
    if (info.isDirectory()) {
      entries.set(file, DIRECTORY);
      for await (const entry of await opendir(file)) {
        if (!await scan(path.join(file, entry.name), depth + 1)) return false;
      }
      return true;
    }
    if (!info.isFile() || depth === 0) return false;
    entries.set(file, null);
    return true;
  }

  try {
    if (!await scan(root, 0) || links.some((link) =>
      performance.now() > deadline || !resolvesInsideTree(root, link, entries))) return false;
    const files = [...entries.keys()];
    if (windows) {
      const targets = files.map((file) => ({ path: file, kind: "shared" }));
      if (queueWindowsAcl) queueWindowsAcl(targets);
      else await assertPrivateDeepseekWindowsAcl(targets, { launchTree: true });
    }
    if (process.platform === "darwin") {
      for (let i = 0; i < files.length; i += 64) {
        if (performance.now() > deadline) return false;
        await assertNoDeepseekMacAclGrants(files.slice(i, i + 64));
      }
    }
    return (!permissions ? check.flush() : true) && performance.now() <= deadline;
  } catch {
    return false;
  }
}
