import { lstat, readFile, readlink, realpath } from "node:fs/promises";
import * as nodeModule from "node:module";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { commandFallbackDirs } from "../../harness/detect.mjs";
import { assertPrivateDeepseekWindowsAcl, deepseekWindowsSystemDir } from "./windows-acl.mjs";
import { assertNoDeepseekMacAclGrants } from "./macos-acl.mjs";
import { trustedDeepseekLaunchTree } from "./launch-tree.mjs";
import { createDeepseekPosixPermissionCheck } from "./posix-permissions.mjs";

async function trustedLaunchPath(file, { directory = false, executable = false, queueWindowsAcl, directories = new Map(), aclChecked = new Set(), permissions, onRejectedDirectory } = {}) {
  const chain = [file];
  while (path.dirname(chain[0]) !== chain[0]) chain.unshift(path.dirname(chain[0]));
  const windows = process.platform === "win32";
  const check = permissions ?? createDeepseekPosixPermissionCheck();
  try {
    for (const entry of chain) {
      const dir = entry !== file || directory;
      if (dir && directories.get(entry)?.has(entry === file)) continue;
      const info = await lstat(entry);
      if (dir ? !info.isDirectory() : !info.isFile()) return false;
      if (!windows) {
        if (info.uid !== 0 && info.uid !== process.geteuid()) {
          if (dir) onRejectedDirectory?.(entry, { reason: "owned by another user" });
          return false;
        }
        if (!(dir && entry !== file && (info.mode & 0o1000)) && check.writableByOthers(info, entry)) {
          if (dir) onRejectedDirectory?.(entry, writableDirectoryReason(info));
          return false;
        }
        if (entry === file && executable && !(info.mode & 0o111)) return false;
      }
      if (dir) {
        if (!directories.has(entry)) directories.set(entry, new Set());
        directories.get(entry).add(entry === file);
      }
    }
    if (windows) {
      const targets = chain.map((entry) => ({
        path: entry, kind: entry === file ? "shared" : "ancestor",
      }));
      if (queueWindowsAcl) queueWindowsAcl(targets);
      else await assertPrivateDeepseekWindowsAcl(targets);
    } else if (process.platform === "darwin") {
      const targets = chain.filter((entry) => !aclChecked.has(entry));
      if (targets.length) await assertNoDeepseekMacAclGrants(targets);
      for (const entry of targets) aclChecked.add(entry);
    }
    return permissions ? true : check.flush();
  } catch {
    return false;
  }
}

function writableDirectoryReason({ mode, gid }) {
  return mode & 0o002
    ? { reason: "writable by everyone", removeWrite: mode & 0o020 ? "go-w" : "o-w" }
    : { reason: `group-writable (group ID ${gid})`, removeWrite: "g-w" };
}

async function resolveTrustedExecutable(file, { allowMissing = false, onRejectedDirectory } = {}) {
  for (let hop = 0; hop < 40; hop++) {
    if (!await trustedLaunchPath(path.dirname(file), { directory: true, onRejectedDirectory })) return "";
    const info = await lstat(file).catch((error) => {
      if (hop === 0 && error.code === "ENOENT") return null;
      throw error;
    });
    if (!info) return allowMissing ? file : "";
    if (!info.isSymbolicLink()) return await trustedLaunchPath(file, { executable: true, onRejectedDirectory }) ? file : "";
    if (info.uid !== 0 && info.uid !== process.geteuid()) return "";
    const target = await readlink(file);
    const parts = target.split(path.sep).filter((part) => part && part !== ".");
    const firstChild = parts.findIndex((part) => part !== "..");
    if ((path.isAbsolute(target) ? parts : parts.slice(firstChild < 0 ? parts.length : firstChild)).includes("..")) return "";
    file = path.resolve(path.dirname(file), target);
  }
  return "";
}

async function verifyPackage(entrypoint, { queueWindowsAcl, onRejectedDirectory } = {}) {
  const suffix = path.join("node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
  if (!entrypoint.endsWith(path.sep + suffix)) return false;
  const root = path.resolve(entrypoint, "../../../..");
  for (let dir = path.dirname(root); ; dir = path.dirname(dir)) {
    if (dir !== path.dirname(root)) {
      const exists = await lstat(path.join(dir, "node_modules")).then(() => true, (error) => {
        if (error.code === "ENOENT") return false;
        throw error;
      });
      if (exists) return false;
    }
    if (path.dirname(dir) === dir) break;
  }
  const packageRoot = path.resolve(entrypoint, "../..");
  const packages = new Set();
  const permissions = createDeepseekPosixPermissionCheck();
  const pass = { directory: true, directories: new Map(), aclChecked: new Set(), permissions, queueWindowsAcl, onRejectedDirectory };
  const deadline = performance.now() + 10_000;
  const exists = (file) => lstat(file).then(() => true, (error) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  async function verifyLookup(modules, name) {
    const candidate = path.join(modules, name);
    for (const dir of new Set([modules, path.dirname(candidate)])) {
      if (await exists(dir) && !await trustedLaunchPath(dir, pass)) {
        throw new Error("Untrusted DeepSeek dependency lookup path");
      }
    }
    for (const extension of [".js", ".json", ".node"]) {
      if (await exists(candidate + extension)) throw new Error("Ambiguous DeepSeek dependency lookup");
    }
    return await exists(candidate) ? candidate : "";
  }
  async function verifyDependencyTree(dir) {
    if (packages.has(dir)) return true;
    if (packages.size >= 1024 || performance.now() > deadline
      || !await trustedLaunchPath(dir, pass)
      || !await trustedDeepseekLaunchTree(dir, { deadline, queueWindowsAcl, permissions })) return false;
    packages.add(dir);
    const manifest = path.join(dir, "package.json");
    const info = await lstat(manifest).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (!info?.isFile() || info.size > 1024 * 1024) return false;
    const { dependencies, optionalDependencies, peerDependencies, peerDependenciesMeta } = JSON.parse(await readFile(manifest, "utf8"));
    const names = new Set([...Object.keys(dependencies ?? {}), ...Object.keys(optionalDependencies ?? {}), ...Object.keys(peerDependencies ?? {})]);
    for (const name of names) {
      if (!/^(?:@[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*$/i.test(name)) return false;
      let candidate;
      for (let parent = dir; parent !== path.dirname(root); parent = path.dirname(parent)) {
        if (path.basename(parent) === "node_modules") continue;
        candidate = await verifyLookup(path.join(parent, "node_modules"), name);
        if (candidate) break;
      }
      candidate ||= await verifyLookup(root, name);
      const optional = Object.hasOwn(optionalDependencies ?? {}, name)
        || (!Object.hasOwn(dependencies ?? {}, name) && Object.hasOwn(peerDependencies ?? {}, name)
          && (peerDependenciesMeta?.[name] === undefined || peerDependenciesMeta[name]?.optional === true));
      if (candidate ? !await verifyDependencyTree(candidate) : !optional) return false;
    }
    return true;
  }
  return await verifyDependencyTree(packageRoot) && permissions.flush() && performance.now() <= deadline;
}

function windowsDependencyBoundary(modules) {
  return `data:text/javascript,${encodeURIComponent(`
    import { registerHooks } from "node:module";
    import { fileURLToPath } from "node:url";
    import { realpathSync } from "node:fs";
    const prefix = ${JSON.stringify(modules + path.sep)};
    const foldedPrefix = prefix.toLowerCase();
    registerHooks({
      resolve(specifier, context, nextResolve) {
        const result = nextResolve(specifier, context);
        if (result.url.startsWith("file:")) {
          const file = fileURLToPath(result.url);
          if (!file.startsWith(prefix) && (!file.toLowerCase().startsWith(foldedPrefix)
            || realpathSync.native(file.slice(0, prefix.length - 1)) !== prefix.slice(0, -1))) {
            throw new Error("DeepSeek cannot load modules outside its verified npm directory");
          }
        }
        return result;
      },
    });
  `)}`;
}

export async function resolveDeepseekLaunchCommand({ root = "/", onRejectedDirectory } = {}) {
  if (process.platform === "win32" && typeof nodeModule.registerHooks !== "function") {
    throw new Error("DeepSeek Windows launch requires Node >=22.15.");
  }
  let installHome;
  try {
    const accountHome = os.userInfo().homedir;
    if (!path.isAbsolute(accountHome)) return null;
    installHome = await realpath(accountHome);
  } catch {
    return null;
  }
  if (!await trustedLaunchPath(installHome, { directory: true, onRejectedDirectory })) return null;
  const dirs = commandFallbackDirs(installHome, { env: {}, root });
  const nodeDir = path.dirname(process.execPath);
  const trustedNode = await trustedLaunchPath(process.execPath, { executable: true });
  if (process.platform === "win32") {
    const [bin] = dirs;
    const shim = path.join(bin, "dsh.cmd");
    const script = path.join(bin, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
    const targets = new Map();
    let pathBytes = 0;
    const queueWindowsAcl = (paths) => {
      for (const target of paths) {
        const key = target.path;
        if (!targets.has(key)) pathBytes += Buffer.byteLength(target.path, "utf8");
        if (targets.size >= 50_000 || pathBytes > 12 * 1024 * 1024) throw new Error("DeepSeek dependency tree is too large");
        if (targets.get(key)?.kind !== "shared") targets.set(key, target);
      }
    };
    const verified = async () => {
      if (!trustedNode || !await trustedLaunchPath(shim, { queueWindowsAcl })
        || !await trustedLaunchPath(script, { queueWindowsAcl })
        || !await verifyPackage(script, { queueWindowsAcl })) return false;
      await assertPrivateDeepseekWindowsAcl([...targets.values()], { launchTree: true });
      return verifyPackage(script, { queueWindowsAcl: (paths) => {
        for (const target of paths) {
          const checked = targets.get(target.path);
          if (!checked || (target.kind === "shared" && checked.kind !== "shared")) {
            throw new Error("DeepSeek dependency tree changed during verification");
          }
        }
      } });
    };
    if (await verified().catch(() => false)) {
      const dirs = [nodeDir, bin, deepseekWindowsSystemDir()].filter((dir) => !dir.includes(path.delimiter));
      const [modules, entry] = await Promise.all([
        realpath(path.join(bin, "node_modules")).catch(() => ""),
        realpath(script).catch(() => ""),
      ]);
      if (!modules || !entry) return null;
      return { command: process.execPath, args: ["--no-global-search-paths", "--import", windowsDependencyBoundary(modules), entry], dirs };
    }
  } else {
    const candidates = process.env.NEXUS_TEST === "1"
      ? dirs.filter((dir) => dir.startsWith(`${installHome}${path.sep}`))
      : dirs;
    for (const bin of new Set(candidates)) {
      const command = await resolveTrustedExecutable(path.join(bin, "dsh"), { onRejectedDirectory }).catch(() => "");
      if (command && await verifyPackage(command, { onRejectedDirectory }).catch(() => false)) {
        const childDirs = [];
        let node = trustedNode ? process.execPath : "";
        for (const dir of new Set([...(trustedNode ? [nodeDir] : []), bin, "/usr/bin", "/bin"])) {
          if (dir === nodeDir && !trustedNode) continue;
          const resolved = await realpath(dir).catch(() => "");
          if (!resolved || resolved.includes(path.delimiter) || (!trustedNode && resolved === nodeDir)
            || !await trustedLaunchPath(resolved, { directory: true })) continue;
          try {
            const childNode = await resolveTrustedExecutable(path.join(resolved, "node"), { allowMissing: true });
            if (!childNode) continue;
            if (!node && await lstat(childNode).catch(() => null)) node = childNode;
          } catch {
            continue;
          }
          if (!childDirs.includes(resolved)) childDirs.push(resolved);
        }
        if (node && childDirs.length) return { command: node, args: ["--no-global-search-paths", command], dirs: childDirs };
      }
    }
  }
  return null;
}
