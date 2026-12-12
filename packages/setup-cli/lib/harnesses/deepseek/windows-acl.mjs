import childProcess from "node:child_process";
import path from "node:path";

const SYSTEM_SID = "S-1-5-18";
const ADMINISTRATORS_SID = "S-1-5-32-544";
const TRUSTED_INSTALLER_SID = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
const CREATOR_OWNER_SID = "S-1-3-0";
const SID_PATTERN = /^S-1-(?:\d+-)*\d+$/;
const MUTATION_RIGHTS = 0x50000000 | 0x000d0000 | 0x00000152;
const ADD_SUBDIRECTORY = 0x00000004;
const INHERIT_ONLY = 0x08;
const UNSAFE_ACL = "Cannot verify private Windows ACLs for the Nexus DeepSeek profile. Use a private local DeepSeek home or restrict its permissions to your user, SYSTEM, and Administrators.";

const aclScript = (launchTree) => `
$ErrorActionPreference = 'Stop'
${launchTree ? "$stdin = [System.IO.StreamReader]::new([Console]::OpenStandardInput(), [System.Text.Encoding]::UTF8)" : ""}
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$acl = @(& {
$files = ConvertFrom-Json -InputObject ${launchTree ? "($stdin.ReadToEnd())" : "$env:NEXUS_DEEPSEEK_ACL_PATHS"}
foreach ($file in $files) {
  $root = [System.IO.Path]::GetPathRoot($file)
  if ($root -notmatch '^[A-Za-z]:\\\\$' -or ([System.IO.DriveInfo]::new($root)).DriveType.ToString() -notin @('Fixed', 'Removable', 'Ram')) {
    throw 'DeepSeek requires a local Windows volume'
  }
  ${launchTree ? `if ((Get-Item -Force -LiteralPath $file).Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
    throw 'DeepSeek launch trees cannot contain reparse points'
  }` : ""}
  $item = Get-Acl -LiteralPath $file
  $sddl = $item.GetSecurityDescriptorSddlForm('Owner, Access')
  $descriptor = [System.Security.AccessControl.RawSecurityDescriptor]::new($sddl)
  if ($null -eq $descriptor.DiscretionaryAcl) { throw 'Missing discretionary ACL' }
  $aces = @()
  foreach ($ace in $descriptor.DiscretionaryAcl) {
    if ($ace.AceType -ne 'AccessAllowed' -and $ace.AceType -ne 'AccessDenied') { throw 'Unsupported ACL entry' }
    $aces += @{ allow = ($ace.AceType -eq 'AccessAllowed'); sid = $ace.SecurityIdentifier.Value; mask = $ace.AccessMask; flags = [int]$ace.AceFlags }
  }
  @{ owner = $descriptor.Owner.Value; aces = $aces }
}
})
@{ sid = $sid; acl = $acl } | ConvertTo-Json -Compress -Depth 5
`;

export function deepseekWindowsSystemDir() {
  const { sharedObjects } = process.report.getReport();
  const ntdll = sharedObjects.find((file) => path.win32.basename(file).toLowerCase() === "ntdll.dll");
  const dir = ntdll && path.win32.dirname(ntdll);
  if (!dir || !/^[a-z]:\\/i.test(dir) || !/^(System32|SysWOW64)$/i.test(path.win32.basename(dir))) {
    throw new Error(UNSAFE_ACL);
  }
  return dir;
}

export async function assertPrivateDeepseekWindowsAcl(targets, { launchTree = false } = {}) {
  if (!targets.length) return;
  try {
    const systemDir = deepseekWindowsSystemDir();
    const powerShellDir = path.win32.join(systemDir, "WindowsPowerShell", "v1.0");
    const powershell = path.win32.join(powerShellDir, "powershell.exe");
    const files = JSON.stringify(targets.map(({ path }) => path));
    const stdout = await new Promise((resolve, reject) => {
      const child = childProcess.execFile(powershell, [
        "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", aclScript(launchTree),
      ], {
        env: {
          SystemRoot: path.win32.dirname(systemDir),
          WINDIR: path.win32.dirname(systemDir),
          PATH: systemDir,
          PSModulePath: path.win32.join(powerShellDir, "Modules"),
          ...(!launchTree && { NEXUS_DEEPSEEK_ACL_PATHS: files }),
        },
        windowsHide: true,
        timeout: launchTree ? 30_000 : 5000,
        maxBuffer: launchTree ? 24 * 1024 * 1024 : 256 * 1024,
      }, (error, output) => error ? reject(error) : resolve(output));
      if (launchTree) {
        child.stdin.on("error", reject);
        child.stdin.end(files, "utf8");
      }
    });
    const { sid, acl } = JSON.parse(stdout);
    if (typeof sid !== "string" || !SID_PATTERN.test(sid) || !Array.isArray(acl) || acl.length !== targets.length) {
      throw new Error(UNSAFE_ACL);
    }
    const trusted = new Set([sid, SYSTEM_SID, ADMINISTRATORS_SID]);
    for (const [index, { owner, aces }] of acl.entries()) {
      const { kind, path: file } = targets[index];
      const isTrusted = (principal) => trusted.has(principal)
        || (kind !== "private" && principal === TRUSTED_INSTALLER_SID);
      if (!isTrusted(owner) || !Array.isArray(aces)) throw new Error(UNSAFE_ACL);
      for (const ace of aces) {
        if (typeof ace.allow !== "boolean" || typeof ace.sid !== "string" || !SID_PATTERN.test(ace.sid)
          || !Number.isInteger(ace.mask) || !Number.isInteger(ace.flags)) throw new Error(UNSAFE_ACL);
        if (!ace.allow || isTrusted(ace.sid)) continue;
        if (ace.sid === CREATOR_OWNER_SID && (ace.flags & INHERIT_ONLY)) continue;
        if (kind === "private") throw new Error(UNSAFE_ACL);
        if (ace.flags & INHERIT_ONLY) continue;
        const volumeRoot = /^[a-z]:\\$/i.test(file);
        const unsafe = MUTATION_RIGHTS | (kind === "shared" || (launchTree && !volumeRoot) ? ADD_SUBDIRECTORY : 0);
        if (ace.mask & unsafe) throw new Error(UNSAFE_ACL);
      }
    }
  } catch {
    throw new Error(UNSAFE_ACL);
  }
}
