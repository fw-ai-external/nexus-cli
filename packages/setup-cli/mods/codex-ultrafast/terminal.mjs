import { execFile } from "node:child_process";
import * as systemFs from "node:fs";
import path from "node:path";

const SYSTEM_DIRS = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];

function systemUtility(name, fs) {
  for (const dir of SYSTEM_DIRS) {
    try {
      const file = fs.realpathSync(path.join(dir, name));
      if (!SYSTEM_DIRS.includes(path.dirname(file)) || path.basename(file) !== name) continue;
      const info = fs.lstatSync(file);
      if (!info.isFile() || info.uid !== 0 || (info.mode & 0o022)) continue;
      for (let parent = path.dirname(file); ; parent = path.dirname(parent)) {
        const info = fs.lstatSync(parent);
        if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022)) break;
        if (parent === "/") {
          fs.accessSync(file, systemFs.constants.X_OK);
          return file;
        }
      }
    } catch {}
  }
  return "";
}

function run(name, args, { exec, fs }) {
  const file = systemUtility(name, fs);
  if (!file) return Promise.resolve("");
  return new Promise((resolve) => {
    try {
      exec(file, args, { env: { LC_ALL: "C" }, timeout: 800, maxBuffer: 1 << 20 }, (error, stdout) => resolve(error ? "" : String(stdout)));
    } catch {
      resolve("");
    }
  });
}

/**
 * The width of the terminal Codex runs in: Codex doesn't pass it to a status
 * line provider. The Codex TUI is the `codex` process with a terminal; with
 * several, the one whose working directory is the displayed thread's.
 */
export async function probeColumns(cwd, { exec = execFile, fs = systemFs } = {}) {
  if (process.platform !== "linux" && process.platform !== "darwin") return 0;
  const deps = { exec, fs };
  const ps = await run("ps", ["-A", "-o", "pid=,tty=,comm="], deps);
  const tuis = ps.split("\n").map((line) => line.trim().split(/\s+/)).filter(([pid, tty, comm]) =>
    /^\d+$/.test(pid ?? "") && /^[A-Za-z0-9/]+$/.test(tty ?? "") && tty !== "??" && tty !== "?" && path.basename(comm ?? "") === "codex");
  if (!tuis.length) return 0;
  let pick = tuis[0];
  if (tuis.length > 1 && cwd) {
    const out = await run("lsof", ["-a", "-d", "cwd", "-Fpn", "-p", tuis.map(([pid]) => pid).join(",")], deps);
    let pid = "";
    for (const line of out.split("\n")) {
      if (line.startsWith("p")) pid = line.slice(1);
      else if (line.startsWith("n") && line.slice(1) === cwd) pick = tuis.find(([p]) => p === pid) ?? pick;
    }
  }
  const flag = process.platform === "darwin" ? "-f" : "-F";
  const size = (await run("stty", [flag, `/dev/${pick[1]}`, "size"], deps)).trim().split(/\s+/).map(Number);
  return size[1] > 0 ? size[1] : 0;
}
