/**
 * Platform capabilities for specs. Side-effect free apart from one symlink
 * probe in a temp dir, so any spec can import it (helpers.mjs re-exports it).
 */
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { it } from "node:test";

/** Windows: no POSIX file modes, uid, or `/` paths, and symlinks need a privilege. */
export const IS_WINDOWS = process.platform === "win32";

/**
 * Whether this process may create file and directory symlinks. Windows allows
 * them only with Developer Mode or an elevated shell; without it `symlink`
 * fails with EPERM, so specs that plant symlinks skip instead of failing.
 */
export const CAN_SYMLINK = (() => {
  if (!IS_WINDOWS) return true;
  let dir = "";
  try {
    dir = mkdtempSync(path.join(os.tmpdir(), "nexus-symlink-probe-"));
    writeFileSync(path.join(dir, "target"), "");
    symlinkSync(path.join(dir, "target"), path.join(dir, "file-link"), "file");
    symlinkSync(dir, path.join(dir, "dir-link"), "dir");
    return true;
  } catch {
    return false;
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
})();

/** `it` when symlinks can be created, else `it.skip`. */
export const itIfSymlinks = CAN_SYMLINK ? it : it.skip;

/** `it` off Windows: for POSIX-only behavior (file modes, uid, macOS/Linux-only harnesses). */
export const itIfPosix = IS_WINDOWS ? it.skip : it;

/** An absolute path as an `import()` specifier; raw `C:\...` paths are not valid ESM URLs on Windows. */
export function importSpecifier(file) {
  return pathToFileURL(file).href;
}

/** Normalize `\` to `/` so path assertions written with `/` hold on Windows. */
export function slashes(p) {
  return String(p).replaceAll("\\", "/");
}

/** `{ APPDATA, LOCALAPPDATA }` under `home`, the per-user roots Windows code reads instead of HOME. */
export function windowsAppData(home) {
  return { APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local") };
}

/**
 * Git Bash's directory on Windows (MSYS `bash.exe`, ideally beside `tar.exe`).
 * Node can't spawn `/bin/bash` there, so specs locate it from PATH: a
 * directory holding bash itself, else the Git install a `git.exe` on PATH
 * belongs to (the installer's default puts only `<Git>\cmd` on PATH), else
 * Git's default location, else "" when there is no Git Bash.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function gitBashDir(env = process.env) {
  const entries = String(env.PATH ?? env.Path ?? "").split(";")
    .map((dir) => dir.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
  const withBash = entries.filter((dir) => !/system32/i.test(dir) && existsSync(path.join(dir, "bash.exe")));
  // A bash with the coreutils beside it is complete as it is.
  const complete = withBash.find((dir) => existsSync(path.join(dir, "tar.exe")));
  if (complete) return complete;
  // Otherwise look in the Git installs PATH points into, from a bash dir
  // (`<Git>\bin`) or a git.exe dir (`<Git>\cmd`, `<Git>\mingw64\bin`), and
  // prefer `usr\bin`, where the coreutils (tar, gzip, grep) live beside bash,
  // over `bin`, which holds only bash and git.
  const gitDirs = entries.filter((dir) => existsSync(path.join(dir, "git.exe")));
  const roots = [...withBash, ...gitDirs].flatMap((dir) => [path.dirname(dir), path.dirname(path.dirname(dir))]);
  const inRoots = (sub) => roots.map((root) => path.join(root, sub)).find((dir) => existsSync(path.join(dir, "bash.exe")));
  const found = inRoots(path.join("usr", "bin")) ?? withBash[0] ?? inRoots("bin");
  if (found) return found;
  return existsSync(path.join(GIT_BASH_DEFAULT, "bash.exe")) ? GIT_BASH_DEFAULT : "";
}

/** Where Git for Windows puts its bash by default. */
export const GIT_BASH_DEFAULT = "C:/Program Files/Git/usr/bin";

/**
 * A skip reason for specs that run install.sh under bash, set only on a
 * Windows machine with no Git Bash to run them with.
 */
export const GIT_BASH_SKIP = IS_WINDOWS && !gitBashDir()
  && "Git Bash isn't installed (no bash.exe on PATH, beside git.exe, or under C:\\Program Files\\Git)";
