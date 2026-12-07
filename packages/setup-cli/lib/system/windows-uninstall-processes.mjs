import { execFile } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { promisify } from "node:util";
import { listProcesses } from "./process-inspect.mjs";
import { windowsSystem32 } from "./win-command.mjs";

const execFileAsync = promisify(execFile);

/**
 * Loaded-module inspection for candidate PIDs: list every module whose file
 * lives under the CLI install root. Kept separate from the process scan
 * (process-inspect.mjs) because only this step needs per-module detail.
 */
function moduleQuery(root, pids) {
  const config = Buffer.from(JSON.stringify({ root, pids }), "utf8").toString("base64");
  return `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$config = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${config}')) | ConvertFrom-Json
$root = $config.root.TrimEnd('\\') + '\\'
$native = @{}
try {
  Get-Process -Id @($config.pids) -ErrorAction SilentlyContinue | ForEach-Object { $native[$_.Id] = $_ }
} catch {}
$rows = @()
foreach ($procId in @($config.pids)) {
  $modules = @()
  $failed = $false
  try {
    $live = $native[[int]$procId]
    if ($null -eq $live) { throw 'Candidate process unavailable' }
    $loaded = $live.Modules
    if ($null -eq $loaded) { throw 'Candidate modules unavailable' }
    $modules = @($loaded |
      Where-Object { $_.FileName -and $_.FileName.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) } |
      ForEach-Object { $_.FileName })
  } catch {
    $failed = $true
  }
  $rows += [PSCustomObject]@{ ProcessId = $procId; ModulePaths = @($modules); ModuleInspectionFailed = $failed }
}
ConvertTo-Json -InputObject $rows -Depth 4 -Compress
`;
}

function normalized(value) {
  return value.replaceAll("/", "\\").toLowerCase();
}

function commandPathPattern(root) {
  const escaped = normalized(root).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return `(?:^|[\\s"'=])${escaped}(?=\\\\|[\\s"']|$)`;
}

function processName(value) {
  return value.replace(/[\x00-\x1f\x7f]/g, "?").slice(0, 160);
}

function managedCliReference(row, root, commandPath, ppid) {
  const executable = normalized(row.ExecutablePath ?? "");
  return executable === root || executable.startsWith(root + "\\")
    || (row.ProcessId !== ppid && commandPath.test(normalized(row.CommandLine ?? "")));
}

function desktopProcess(row, byPid) {
  return /^nexus-desktop(?:\.exe)?$/i.test(row.Name)
    || /^nexus-desktop(?:\.exe)?$/i.test(byPid.get(row.ParentProcessId)?.Name ?? "");
}

/**
 * A process is worth a loaded-module check when it looks related to Nexus:
 * desktop parent/name, an executable or command line under the install root,
 * or a plain node host.
 */
function candidateProcess(row, byPid, root, commandPath, ppid) {
  const executable = normalized(row.ExecutablePath ?? "");
  const managedExecutable = executable === root || executable.startsWith(root + "\\");
  const managedCommand = commandPath.test(normalized(row.CommandLine ?? ""));
  const suspect = desktopProcess(row, byPid) || managedExecutable
    || (row.ProcessId !== ppid && managedCommand);
  return suspect || managedCommand || /^node(?:\.exe)?$/i.test(row.Name);
}

export function findManagedCliProcesses(home, rows, { pid = process.pid, ppid = process.ppid } = {}) {
  const root = normalized(path.win32.normalize(path.join(home, ".nexus", "cli")));
  const commandPath = new RegExp(commandPathPattern(root), "i");
  const byPid = new Map(rows.map((row) => [row.ProcessId, row]));
  return rows.filter((row) => {
    if (row.ProcessId === pid) return false;
    return managedCliReference(row, root, commandPath, ppid)
      || row.ModulePaths.some((file) => normalized(file).startsWith(root + "\\"));
  }).map((row) => ({
    pid: row.ProcessId,
    name: processName(row.Name),
    parentPid: row.ParentProcessId,
    desktop: desktopProcess(row, byPid),
  }));
}

/**
 * Managed image names: the desktop app and the executable running the CLI.
 * With tasklist alone these names are the provable set.
 */
function managedImageNames() {
  const names = new Set(["nexus-desktop.exe"]);
  const cliImage = path.win32.basename(process.execPath).toLowerCase();
  // A generic Node host is not a CLI-specific image: counting it would make
  // every Node process a proven blocker. Packaged CLI images (nexus.exe) count.
  if (cliImage !== "node.exe" && cliImage !== "node") names.add(cliImage);
  return names;
}

/**
 * Fail closed before uninstalling on Windows: every other process that uses
 * ~/.nexus/cli (loaded modules, managed image name, desktop parentage) must
 * stop first. Returns { moduleInspection } — false means only tasklist
 * worked, so loaded modules could not be checked. Throws on any proven
 * blocker; when no inspection tool works the error carries .failures (or
 * .tool) so callers can name the failed tools.
 */
export async function assertWindowsUninstallSafe(home, {
  platform = process.platform,
  pid = process.pid,
  ppid = process.ppid,
  env = process.env,
  run = execFileAsync,
  list = listProcesses,
} = {}) {
  if (platform !== "win32") return { moduleInspection: true };
  const root = path.win32.normalize(path.join(home, ".nexus", "cli"));
  const rootNorm = normalized(root);
  const commandPath = new RegExp(commandPathPattern(rootNorm), "i");
  let listed;
  try {
    listed = await list();
  } catch (error) {
    // Every inspection tool failed or timed out: stay fail-closed and let the
    // caller name the failed tools.
    if (error && (Array.isArray(error.failures) || error.tool)) throw error;
    throw new Error("Cannot safely uninstall Nexus CLI: Windows process inspection failed or timed out. Quit Nexus Desktop and any other Nexus CLI processes, then rerun `nexus uninstall`. Uninstall stopped before file cleanup.");
  }
  // tasklist rows are flagged moduleInspection:false; PowerShell rows omit it.
  const moduleInspectionAvailable = !listed.some((proc) => proc.moduleInspection === false);
  const rows = listed.map((proc) => ({
    ProcessId: Number(proc.pid),
    ParentProcessId: proc.parentPid == null ? -1 : Number(proc.parentPid),
    Name: proc.name ?? "",
    ExecutablePath: proc.executablePath ?? null,
    CommandLine: proc.commandLine ?? null,
    ModulePaths: [],
    ModuleInspectionFailed: false,
  }));
  const byPid = new Map(rows.map((row) => [row.ProcessId, row]));

  if (moduleInspectionAvailable) {
    const candidateIds = rows
      .filter((row) => row.ProcessId !== pid && candidateProcess(row, byPid, rootNorm, commandPath, ppid))
      .map((row) => row.ProcessId);
    if (candidateIds.length > 0) {
      try {
        const powershell = path.win32.join(windowsSystem32({ env }), "WindowsPowerShell", "v1.0", "powershell.exe");
        const { stdout } = await run(powershell, [
          "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(moduleQuery(root, candidateIds), "utf16le").toString("base64"),
        ], { encoding: "utf8", windowsHide: true, timeout: 15000, maxBuffer: 4 * 1024 * 1024, cwd: path.win32.dirname(windowsSystem32({ env })) });
        const parsed = JSON.parse(stdout.replace(/^\uFEFF/, ""));
        const inspected = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === "object" ? [parsed] : []);
        const byId = new Map(inspected.map((entry) => [entry.ProcessId, entry]));
        for (const row of rows) {
          const entry = byId.get(row.ProcessId);
          if (!entry) continue;
          if (Array.isArray(entry.ModulePaths)) row.ModulePaths = entry.ModulePaths;
          if (typeof entry.ModuleInspectionFailed === "boolean") row.ModuleInspectionFailed = entry.ModuleInspectionFailed;
        }
      } catch {
        for (const row of rows) {
          if (candidateIds.includes(row.ProcessId)) row.ModuleInspectionFailed = true;
        }
      }
    }
  }

  const blockers = findManagedCliProcesses(home, rows, { pid, ppid });
  if (!moduleInspectionAvailable) {
    // Tasklist-only: loaded modules are invisible, so managed image names
    // (desktop app, CLI executable) are the provable set — any match refuses.
    const managedImages = managedImageNames();
    const blocked = new Set(blockers.map((row) => row.pid));
    for (const row of rows) {
      if (row.ProcessId === pid || row.ProcessId === ppid) continue;
      if (!managedImages.has((row.Name ?? "").toLowerCase())) continue;
      if (blocked.has(row.ProcessId)) continue;
      blocked.add(row.ProcessId);
      blockers.push({
        pid: row.ProcessId,
        name: processName(row.Name),
        parentPid: row.ParentProcessId,
        desktop: desktopProcess(row, byPid),
      });
    }
  }

  if (blockers.length === 0) {
    if (!moduleInspectionAvailable) return { moduleInspection: false };
    if (rows.some((row) => row.ProcessId !== pid && row.ModuleInspectionFailed
      && (desktopProcess(row, byPid) || managedCliReference(row, rootNorm, commandPath, ppid)))) {
      const error = new Error("Cannot safely uninstall Nexus CLI: Windows could not inspect a candidate process's loaded modules. Quit Nexus Desktop and other Nexus CLI processes, then rerun `nexus uninstall`.");
      error.code = "MODULE_INSPECTION_UNAVAILABLE";
      throw error;
    }
    return { moduleInspection: true };
  }
  const details = blockers.map((row) => `  ${row.name} (PID ${row.pid}${row.desktop ? "; Nexus Desktop" : ""})`).join("\n");
  const action = blockers.some((row) => row.desktop)
    ? "Quit Nexus Desktop and any other listed processes"
    : "Stop the listed processes";
  throw new Error(`Cannot uninstall Nexus CLI while other processes are using ~/.nexus/cli:\n${details}\n${action}, then rerun \`nexus uninstall\`.`);
}
