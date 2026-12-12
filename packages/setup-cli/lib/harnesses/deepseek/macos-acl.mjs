import childProcess from "node:child_process";

const ACL_ERROR = "Cannot verify private macOS ACLs for DeepSeek. Review access and inherited permissions before retrying.";

function verifyOutput(stdout, count) {
  let entries = 0;
  for (const line of stdout.trimEnd().split("\n")) {
    if (/^[dl-][rwxstST-]{9}(?:[+@])?\s/.test(line)) entries++;
    else if (!/^\s+\d+: \S+ (?:inherited )?deny [a-z_,]+$/.test(line)) throw new Error(ACL_ERROR);
  }
  if (entries !== count) throw new Error(ACL_ERROR);
}

export function verifyDeepseekMacAliasAcl(files) {
  try {
    verifyOutput(childProcess.execFileSync("/bin/ls", ["-lbde", ...files], {
      env: { LC_ALL: "C" }, timeout: 5000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }), files.length);
    return true;
  } catch {
    return false;
  }
}

export async function assertNoDeepseekMacAclGrants(files) {
  if (!files.length) return;
  try {
    const stdout = await new Promise((resolve, reject) => childProcess.execFile("/bin/ls", ["-lbde", ...files], {
      env: { LC_ALL: "C" }, timeout: 5000,
    }, (error, output) => error ? reject(error) : resolve(output)));
    verifyOutput(stdout, files.length);
  } catch {
    throw new Error(ACL_ERROR);
  }
}
