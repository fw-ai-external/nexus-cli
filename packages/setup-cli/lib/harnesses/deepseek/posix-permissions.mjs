import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

function hasPrivatePrimaryGroup(gid) {
  if (process.platform !== "linux" || gid === 0 || gid !== process.getgid()
    || gid !== process.getegid() || process.getuid() !== process.geteuid()) return false;
  try {
    const sources = readFileSync("/etc/nsswitch.conf", "utf8");
    for (const database of ["passwd", "group", "initgroups"]) {
      const definitions = sources.split("\n").map((line) => line.split("#", 1)[0].trim())
        .filter((line) => line.split(":", 1)[0].trim() === database);
      if (database === "initgroups" && !definitions.length) continue;
      if (definitions.length !== 1 || !/^files(?:\s+systemd)?$/.test(definitions[0].split(":").slice(1).join(":").trim())) return false;
    }
    const entries = (database) => execFileSync("/usr/bin/getent", [database], {
      encoding: "utf8", timeout: 1000, maxBuffer: 1024 * 1024,
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"],
    }).trim().split("\n").map((line) => line.split(":"));
    const users = entries("passwd");
    const groups = entries("group");
    if (users.some((row) => row.length !== 7 || !/^\d+$/.test(row[2]) || !/^\d+$/.test(row[3]))
      || groups.some((row) => row.length !== 4 || !/^\d+$/.test(row[2]))) return false;
    const members = users.filter((row) => Number(row[3]) === gid);
    const group = groups.filter((row) => Number(row[2]) === gid);
    return members.length === 1 && Number(members[0][2]) === process.getuid()
      && users.filter((row) => Number(row[2]) === process.getuid()).length === 1
      && group.length === 1 && group[0][3].split(",").every((name) => !name || name === members[0][0]);
  } catch {
    return false;
  }
}

function hasNoExtendedAcl(files) {
  try {
    const permissions = execFileSync("/bin/ls", ["-ldb", "--", ...files], {
      encoding: "utf8", timeout: 1000, maxBuffer: 1024 * 1024,
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"],
    });
    const lines = permissions.trimEnd().split("\n");
    return lines.length === files.length && lines.every((line) => /^[d-][rwxstST-]{9}\.? /.test(line));
  } catch {
    return false;
  }
}

export function deepseekPosixWritableByOthers({ mode, uid, gid }, file, { hasPrivateGroup = hasPrivatePrimaryGroup, verifyAcl = (file) => hasNoExtendedAcl([file]) } = {}) {
  if (mode & 0o002) return true;
  if (!(mode & 0o020)) return false;
  return ![0o775, 0o664].includes(mode & 0o7777) || uid !== process.geteuid()
    || !hasPrivateGroup(gid) || !verifyAcl(file);
}

export function createDeepseekPosixPermissionCheck() {
  const groups = new Map();
  const pending = new Set();
  const hasPrivateGroup = (gid) => {
    if (!groups.has(gid)) groups.set(gid, hasPrivatePrimaryGroup(gid));
    return groups.get(gid);
  };
  const flush = () => {
    const files = [...pending];
    pending.clear();
    return !files.length || hasNoExtendedAcl(files);
  };
  const verifyAcl = (file) => {
    pending.add(file);
    return pending.size < 64 || flush();
  };
  return {
    writableByOthers: (info, file) => deepseekPosixWritableByOthers(info, file, { hasPrivateGroup, verifyAcl }),
    flush,
  };
}
