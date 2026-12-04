/**
 * process-inspect.mjs
 *
 * Lists running processes on Windows with a fallback chain of tools:
 *   1. pwsh.exe        (Get-CimInstance Win32_Process)
 *   2. powershell.exe  (%SystemRoot%\System32\WindowsPowerShell\v1.0)
 *   3. tasklist.exe    (%SystemRoot%\System32)
 *
 * Non-win32 platforms return an empty list. pgrep/ps/pidof/lsof are never
 * run, and no shell command is ever built by interpolating a path.
 */

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';

const PER_TOOL_TIMEOUT_MS = 3000;
const CHAIN_TIMEOUT_MS = 15000;

const CIM_FIELDS = 'ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine';

function inspectTimeoutError(tool, command, timeoutMs) {
  const err = new Error(`Process inspection timed out after ${timeoutMs} ms: ${tool}`);
  err.code = 'INSPECT_TIMEOUT';
  err.tool = tool;
  err.command = command;
  err.timeoutMs = timeoutMs;
  return err;
}

function unavailableError(failures) {
  const err = new Error('No process inspection tool succeeded');
  err.code = 'INSPECT_UNAVAILABLE';
  err.failures = failures;
  return err;
}

function system32Path(rel) {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  return path.join(root, 'System32', rel);
}

function truncate(text, max) {
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function psQuoteSingle(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function encodePowerShellCommand(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function buildCimScript(user) {
  if (!user) {
    return (
      `$ErrorActionPreference = 'Stop'; ` +
      `Get-CimInstance Win32_Process | Select-Object ${CIM_FIELDS} | ConvertTo-Json -Compress -Depth 2`
    );
  }
  const target = psQuoteSingle(user);
  return (
    `$ErrorActionPreference = 'Stop'; ` +
    `$target = ${target}; ` +
    `$results = @(); ` +
    `Get-CimInstance Win32_Process | ForEach-Object { ` +
    `  $owner = $null; ` +
    `  try { $owner = $_.GetOwner() } catch { $owner = $null }; ` +
    `  if ($owner) { ` +
    `    $full = "$($owner.Domain)\\$($owner.User)"; ` +
    `    if ($owner.User -eq $target -or $full -eq $target) { ` +
    `      $results += [pscustomobject]@{ ProcessId = $_.ProcessId; ParentProcessId = $_.ParentProcessId; Name = $_.Name; ExecutablePath = $_.ExecutablePath; CommandLine = $_.CommandLine }; ` +
    `    } ` +
    `  } ` +
    `}; ` +
    `if ($results.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject $results -Compress -Depth 3 }`
  );
}

function parseCsvLine(line) {
  const fields = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

function parseProcessList(stdout) {
  const text = Buffer.from(stdout).toString('utf8').trim();
  if (!text) return [];
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows
    .filter((row) => row && row.ProcessId != null)
    .map((row) => ({
      pid: Number(row.ProcessId),
      parentPid: row.ParentProcessId != null ? Number(row.ParentProcessId) : null,
      name: row.Name ?? null,
      executablePath: row.ExecutablePath ?? null,
      commandLine: row.CommandLine ?? null,
    }));
}

function parseTasklistCsv(stdout) {
  const text = Buffer.from(stdout).toString('utf8');
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [image, pid, sessionName, sessionNum, memUsage, status] = parseCsvLine(line);
    if (!image || image.startsWith('INFO:')) continue;
    rows.push({
      pid: Number(pid),
      name: image,
      sessionName: sessionName ?? null,
      sessionNum: sessionNum != null && sessionNum !== '' ? Number(sessionNum) : null,
      memUsage: memUsage ?? null,
      status: status ?? null,
      moduleInspection: false,
    });
  }
  return rows;
}

function stderrText(result) {
  if (!result.stderr) return '';
  return Buffer.from(result.stderr).toString('utf8').trim().slice(0, 200);
}

function spawnArgs(timeoutMs) {
  return {
    encoding: 'buffer',
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  };
}

function runPsTool(toolName, exe, user, timeoutMs) {
  const attempts = user
    ? [
        { script: buildCimScript(user), filtered: true },
        { script: buildCimScript(null), filtered: false },
      ]
    : [{ script: buildCimScript(null), filtered: true }];
  let failure = null;
  for (const attempt of attempts) {
    const encoded = encodePowerShellCommand(attempt.script);
    const args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded];
    const command = truncate(`${exe} -NoProfile -NonInteractive -EncodedCommand ${encoded}`, 160);
    const result = spawnSync(exe, args, spawnArgs(timeoutMs));
    if (result.error && result.error.code === 'ENOENT') {
      return { ok: false, failure: { tool: toolName, reason: 'executable not found' } };
    }
    if (result.status === null) {
      throw inspectTimeoutError(toolName, command, timeoutMs);
    }
    if (result.status !== 0) {
      failure = {
        tool: toolName,
        reason: stderrText(result) || `exit code ${result.status}`,
      };
      continue;
    }
    let processes;
    try {
      processes = parseProcessList(result.stdout || Buffer.alloc(0));
    } catch (err) {
      failure = { tool: toolName, reason: `parse error: ${err.message}` };
      continue;
    }
    if (user && !attempt.filtered) {
      for (const proc of processes) proc.filtered = false;
    }
    return { ok: true, processes };
  }
  return { ok: false, failure };
}

function runTasklist(toolName, exe, user, timeoutMs) {
  const baseArgs = ['/FO', 'CSV', '/NH'];
  const attempts = user
    ? [
        { filtered: true, args: [...baseArgs, '/FI', `USERNAME eq ${user}`] },
        { filtered: false, args: baseArgs },
      ]
    : [{ filtered: true, args: baseArgs }];
  let failure = null;
  for (const attempt of attempts) {
    const command = truncate([exe, ...attempt.args].join(' '), 160);
    const result = spawnSync(exe, attempt.args, spawnArgs(timeoutMs));
    if (result.error && result.error.code === 'ENOENT') {
      return { ok: false, failure: { tool: toolName, reason: 'executable not found' } };
    }
    if (result.status === null) {
      throw inspectTimeoutError(toolName, command, timeoutMs);
    }
    if (result.status !== 0) {
      failure = {
        tool: toolName,
        reason: stderrText(result) || `exit code ${result.status}`,
      };
      continue;
    }
    let processes;
    try {
      processes = parseTasklistCsv(result.stdout || Buffer.alloc(0));
    } catch (err) {
      failure = { tool: toolName, reason: `parse error: ${err.message}` };
      continue;
    }
    if (user && !attempt.filtered) {
      for (const proc of processes) proc.filtered = false;
    }
    return { ok: true, processes };
  }
  return { ok: false, failure };
}

function inspectProcesses(options = {}) {
  if (process.platform !== 'win32') return [];

  const user = options.user || options.username || null;
  const perToolTimeout =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : PER_TOOL_TIMEOUT_MS;
  const chainTimeout =
    Number.isFinite(options.chainTimeoutMs) && options.chainTimeoutMs > 0
      ? options.chainTimeoutMs
      : CHAIN_TIMEOUT_MS;
  const deadline = Date.now() + chainTimeout;
  const failures = [];

  const tools = [
    { name: 'pwsh', exe: 'pwsh.exe', kind: 'ps' },
    {
      name: 'powershell',
      exe: system32Path(path.join('WindowsPowerShell', 'v1.0', 'powershell.exe')),
      kind: 'ps',
    },
    { name: 'tasklist', exe: system32Path('tasklist.exe'), kind: 'tasklist' },
  ];

  for (const tool of tools) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw inspectTimeoutError(tool.name, tool.exe, Math.max(remaining, 0));
    }
    const timeoutMs = Math.min(perToolTimeout, remaining);
    const outcome =
      tool.kind === 'ps'
        ? runPsTool(tool.name, tool.exe, user, timeoutMs)
        : runTasklist(tool.name, tool.exe, user, timeoutMs);
    if (outcome.ok) return outcome.processes;
    if (outcome.failure) failures.push(outcome.failure);
  }

  throw unavailableError(failures);
}

export function listProcesses(options = {}) {
  return inspectProcesses(options);
}

export function findProcesses(predicate, options = {}) {
  if (process.platform !== 'win32') return [];
  if (typeof predicate !== 'function') {
    throw new TypeError('findProcesses: predicate must be a function');
  }
  return inspectProcesses(options).filter((proc) => predicate(proc));
}