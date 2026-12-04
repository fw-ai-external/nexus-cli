import os from "node:os";
import path from "node:path";
import process from "node:process";
import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import { promisify } from "node:util";

import { desktopDataDir } from "./lineup.mjs";
import { claudeDesktopDataDir } from "./core.mjs";
import { stableNodeExec } from "../../system/node-exec.mjs";

export { stableNodeExec } from "../../system/node-exec.mjs";

const runExec = promisify(execFile);

/** Agent/label for the profile-lane shim service (launchd label / systemd unit stem). */
export const SHIM_AGENT_LABEL = "ai.fireworks.nexus.claude-desktop-shim";
/** Pre-rename label. A job still loaded under it holds the shim's port. */
export const LEGACY_SHIM_AGENT_LABEL = "ai.fireworks.fireconnect.claude-desktop-shim";
const LAUNCHCTL = "/bin/launchctl";
const SYSTEMCTL = "systemctl";
const COMMAND_TIMEOUT_MS = 20_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const SCHTASKS = "schtasks";
/** Task registered in the scheduler; also the stem of the Startup fallback. */
export const SHIM_TASK_NAME = "Fireworks Claude Desktop Shim";
/** A shim that crash-loops must not be restarted forever. */
export const SHIM_RESTART_COUNT = 3;
export const SHIM_RESTART_INTERVAL = "PT1M";

/** Platforms the shim service can be installed on. */
export const SUPPORTED_PLATFORMS = ["darwin", "linux"];

/**
 * Temporary probe override: admits win32 without widening SUPPORTED_PLATFORMS.
 */
export const EXPERIMENTAL_PLATFORM_ENV = "NEXUS_CLAUDE_DESKTOP_EXPERIMENTAL";

/**
 * Returns true when the platform is supported, either directly or via the
 * experimental env override for win32.
 * @param {{ platform?: string, env?: Record<string, string | undefined> }} [opts]
 * @returns {boolean}
 */
export function isDesktopPlatformSupported({ platform = process.platform, env = process.env } = {}) {
  if (SUPPORTED_PLATFORMS.includes(platform)) return true;
  if (platform === "win32" && env[EXPERIMENTAL_PLATFORM_ENV] === "1") return true;
  return false;
}

/**
 * Throws when the platform is not supported.
 * @param {{ platform?: string, env?: Record<string, string | undefined> }} [opts]
 * @returns {void}
 */
export function assertDesktopPlatformSupported({ platform = process.platform, env = process.env } = {}) {
  if (!isDesktopPlatformSupported({ platform, env })) {
    throw new Error("Claude Desktop support requires macOS or Linux.");
  }
}

/**
 * Every privileged/system-mutating helper is gated on BOTH an explicit opt-in
 * from the calling command AND the NEXUS_TEST kill switch. Tests never
 * pass a real `allowSystemChanges: true` with the default runner.
 */
function systemChangesAllowed({ allowSystemChanges = false } = {}) {
  if (process.env.NEXUS_TEST === "1") {
    throw new Error("NEXUS_TEST=1: Desktop system changes (services) are disabled.");
  }
  if (!allowSystemChanges) {
    throw new Error("Desktop system changes require explicit opt-in.");
  }
}

/**
 * TLS trust for the shim's upstream calls. launchd and the systemd user
 * manager start it with a bare environment, so behind a TLS-inspecting proxy
 * (Zscaler and the like) its fetch would reject the corporate root. Trust the
 * system store (macOS keychain, Linux CA bundle) when this Node supports it
 * (22.15+/23.8+; an unknown flag would make node exit), and carry over an
 * explicit NODE_EXTRA_CA_CERTS bundle.
 */
export function shimTrustOptions(env = process.env, allowedFlags = process.allowedNodeEnvironmentFlags) {
  return {
    nodeArgs: allowedFlags.has("--use-system-ca") ? ["--use-system-ca"] : [],
    env: env.NODE_EXTRA_CA_CERTS ? { NODE_EXTRA_CA_CERTS: env.NODE_EXTRA_CA_CERTS } : {},
  };
}

/**
 * Where the owned service definition lives:
 * - macOS: ~/Library/LaunchAgents/<label>.plist
 * - Linux: <config dir>/systemd/user/<label>.service, the config dir chosen
 *   like Desktop's own ($XDG_CONFIG_HOME for the real home, else ~/.config)
 * @param {string} home
 * @param {{ platform?: string, label?: string, env?: NodeJS.ProcessEnv, realHome?: string }} [options]
 */
export function shimServiceFilePath(home, {
  platform = process.platform, label = SHIM_AGENT_LABEL, env = process.env, realHome = os.homedir(),
} = {}) {
  if (platform === "linux") {
    return path.join(desktopDataDir(home, "systemd", { platform, env, realHome }), "user", `${label}.service`);
  }
  return launchAgentPlistPath(home, label);
}

/**
 * Launchd plist builder, preferring an upgrade-stable Homebrew Node path.
 * @param {{ nodeExec: string, nodeArgs?: string[], entry: string, home: string, env?: Record<string, string>, logPath: string, errorPath: string, label?: string }} args
 */
export function buildLaunchAgentPlist({ nodeExec, nodeArgs = [], entry, home, env = {}, logPath, errorPath, label = SHIM_AGENT_LABEL }) {
  const escape = (value) => String(value)
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;");
  const args = [stableNodeExec(nodeExec), ...nodeArgs, entry, "--home", home]
    .map((arg) => `    <string>${escape(arg)}</string>`).join("\n");
  const vars = Object.entries({ ...env, HOME: home })
    .map(([name, value]) => `    <key>${escape(name)}</key><string>${escape(value)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${escape(label)}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${vars}
  </dict>
  <key>StandardOutPath</key><string>${escape(logPath)}</string>
  <key>StandardErrorPath</key><string>${escape(errorPath)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
</dict>
</plist>
`;
}

/**
 * Quote one word for a systemd unit `ExecStart=` / `Environment=` line:
 * double quotes with backslash-escaped `\\` and `"` (systemd.service(5),
 * "Command lines"). Always quoted so spaces and `%` specifiers in paths
 * are literal.
 */
function unitQuote(value) {
  const escaped = unitSpecifierSafe(String(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"'));
  return `"${escaped}"`;
}

/** `%` starts a systemd specifier everywhere in a unit file; double it to keep it literal. */
function unitSpecifierSafe(value) {
  return String(value).replaceAll("%", "%%");
}

/**
 * Pure systemd user-unit builder (the Linux counterpart of the plist).
 * Restart=always mirrors KeepAlive; the unit is enabled under default.target
 * so it comes up at login. XDG_CONFIG_HOME is baked in under the same rule
 * thirdPartyDir applies (set, absolute, and `home` is the real home): the
 * user manager's environment need not carry it, and the shim must find the
 * same Claude-3p directory `on` wrote.
 * @param {{ nodeExec: string, nodeArgs?: string[], entry: string, home: string, env?: Record<string, string>, logPath: string, errorPath: string, processEnv?: NodeJS.ProcessEnv, realHome?: string }} args
 */
export function buildSystemdUnit({
  nodeExec, nodeArgs = [], entry, home, env = {}, logPath, errorPath,
  processEnv = process.env, realHome = os.homedir(),
}) {
  const xdg = processEnv.XDG_CONFIG_HOME;
  const vars = { ...env, HOME: home };
  if (xdg && path.isAbsolute(xdg) && path.resolve(home) === path.resolve(realHome)) {
    vars.XDG_CONFIG_HOME = xdg;
  }
  const environment = Object.entries(vars).map(([name, value]) => `Environment=${unitQuote(`${name}=${value}`)}`);
  const exec = [nodeExec, ...nodeArgs, entry, "--home", home].map(unitQuote).join(" ");
  return `[Unit]
Description=Nexus Claude Desktop shim (Fireworks gateway on 127.0.0.1)
# Owned by nexus: \`nexus claude-desktop off\` removes it.

[Service]
Type=simple
ExecStart=${exec}
${environment.join("\n")}
Restart=always
RestartSec=2
StandardOutput=append:${unitSpecifierSafe(logPath)}
StandardError=append:${unitSpecifierSafe(errorPath)}

[Install]
WantedBy=default.target
`;
}

/**
 * Start the owned LaunchAgent (bootstrap under the invoking user's GUI
 * domain). Never kills or labels anything it does not own.
 * @param {string} plistPath
 * @param {{ run?: typeof runExec, allowSystemChanges?: boolean, label?: string }} [options]
 */
export async function startLaunchAgent(plistPath, options = {}) {
  const label = options.label ?? SHIM_AGENT_LABEL;
  systemChangesAllowed(options);
  const run = options.run ?? runExec;
  const uid = process.getuid();
  await run(LAUNCHCTL, ["bootstrap", `gui/${uid}`, plistPath], {
    timeout: COMMAND_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES,
  }).catch(async (error) => {
    // "Bootstrapped already" (5: Input/output error) means an owned agent is
    // loaded from a previous `on` — with the plist as it was THEN. bootstrap
    // never reloads a loaded job, so boot it out and load the current plist;
    // otherwise a config change on upgrade silently never takes effect.
    const message = String(error?.stderr ?? error?.message ?? "");
    if (!/already bootstrapped|5:/i.test(message)) throw error;
    await run(LAUNCHCTL, ["bootout", `gui/${uid}/${label}`], {
      timeout: COMMAND_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES,
    }).catch(() => {});
    await run(LAUNCHCTL, ["bootstrap", `gui/${uid}`, plistPath], {
      timeout: COMMAND_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES,
    });
  });
  await run(LAUNCHCTL, ["kickstart", `-k`, `gui/${uid}/${label}`], {
    timeout: COMMAND_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES,
  }).catch(() => {});
}

/**
 * Stop and unload the owned LaunchAgent.
 * @param {{ run?: typeof runExec, allowSystemChanges?: boolean, label?: string }} [options]
 */
export async function stopLaunchAgent(options = {}) {
  const label = options.label ?? SHIM_AGENT_LABEL;
  systemChangesAllowed(options);
  const run = options.run ?? runExec;
  const uid = process.getuid();
  await run(LAUNCHCTL, ["bootout", `gui/${uid}/${label}`], {
    timeout: COMMAND_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES,
  }).catch((error) => {
    const message = String(error?.stderr ?? error?.message ?? "");
    if (/No such process|not loaded|Could not find/i.test(message)) return;
    throw error;
  });
}

function systemctlUser(run, args) {
  return run(SYSTEMCTL, ["--user", ...args], { timeout: COMMAND_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES });
}

/** True for the errors a `systemctl --user` call makes when there is no user manager to talk to. */
function noUserManager(error) {
  const message = String(error?.stderr ?? error?.message ?? "");
  return /Failed to connect to bus|not been booted with systemd|\$XDG_RUNTIME_DIR|No medium found/i.test(message)
    || error?.code === "ENOENT";
}

/**
 * Start the owned systemd user unit. The unit file is already written at
 * `unitPath`; daemon-reload picks up a changed definition (upgrade), enable
 * makes it come back at login (and links it in when it is outside the search
 * path), and restart (not `enable --now`, which leaves
 * a running service on its old definition) applies the current one. Only
 * ever addresses our own unit name.
 * @param {string} unitPath
 * @param {{ run?: typeof runExec, allowSystemChanges?: boolean, label?: string }} [options]
 */
export async function startSystemdUnit(unitPath, options = {}) {
  const label = options.label ?? SHIM_AGENT_LABEL;
  const unit = `${label}.service`;
  systemChangesAllowed(options);
  const run = options.run ?? runExec;
  try {
    await systemctlUser(run, ["daemon-reload"]);
  } catch (error) {
    if (!noUserManager(error)) throw error;
    throw new Error(
      "No systemd user session is available (systemctl --user cannot reach the user manager). "
      + "Run this from a logged-in desktop session, or check `loginctl user-status`.",
      { cause: error },
    );
  }
  // By path: a unit outside the manager's search path (a --home sandbox, or
  // a manager started without the shell's XDG_CONFIG_HOME) is linked in.
  await systemctlUser(run, ["enable", unitPath]);
  await systemctlUser(run, ["restart", unit]);
}

/**
 * Stop and disable the owned systemd user unit, remove its file, and
 * reload so the manager forgets it. A unit that was never loaded is success.
 * @param {{ run?: typeof runExec, allowSystemChanges?: boolean, label?: string, unitPath?: string }} [options]
 */
export async function stopSystemdUnit(options = {}) {
  const label = options.label ?? SHIM_AGENT_LABEL;
  const unit = `${label}.service`;
  systemChangesAllowed(options);
  const run = options.run ?? runExec;
  const ignorable = (error) => {
    const message = String(error?.stderr ?? error?.message ?? "");
    if (/not loaded|does not exist|No such file|not found|Unit .* is not loaded/i.test(message)) return;
    if (noUserManager(error)) return; // nothing is running without a manager
    throw error;
  };
  await systemctlUser(run, ["disable", "--now", unit]).catch(ignorable);
  await systemctlUser(run, ["reset-failed", unit]).catch(() => {});
  if (options.unitPath) await rm(options.unitPath, { force: true });
  await systemctlUser(run, ["daemon-reload"]).catch(() => {});
}

/**
 * Windows Task Scheduler support for the shim.
 *
 * `schtasks /Create /SC ONLOGON /TN <name> /TR <command>` is the obvious
 * shortcut and it is not usable here: the /SC form cannot express a bounded
 * restart-on-failure, cannot ask for a LeastPrivilege run level, and picks its
 * logon mode by accident. A shim that dies at logon would then stay dead, so
 * the XML definition is the primary path and /SC is not used at all.
 */

/** Nothing in a task definition is ever interpolated raw: a path can hold `&`. */
function xmlText(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** One argument, quoted the way CreateProcess wants to see it. */
function quoteArgument(value) {
  const text = String(value);
  if (/^[\w:.=@\\\/+-]+$/.test(text)) return text;
  return `"${text.replace(/"/g, '\\"')}"`;
}

function argumentList(taskArguments) {
  const list = Array.isArray(taskArguments) ? taskArguments : [taskArguments];
  return list.filter((arg) => arg !== undefined && arg !== null && arg !== "");
}

/** The shim's command line, already quoted, as one string. */
function shimCommandLine(options = {}) {
  return argumentList(options.arguments).map(quoteArgument).join(" ");
}

/**
 * The ONLOGON definition for the shim.
 * @param {{ executable: string, arguments?: string[], workingDirectory?: string,
 *   userId?: string, restartCount?: number, restartInterval?: string }} options
 * @returns {string} the task XML
 */
export function buildScheduledTaskXml(options = {}) {
  const {
    executable,
    arguments: taskArguments,
    workingDirectory,
    userId,
    restartCount = SHIM_RESTART_COUNT,
    restartInterval = SHIM_RESTART_INTERVAL,
  } = options;
  if (!executable) throw new Error("buildScheduledTaskXml: `executable` is required.");
  const args = shimCommandLine(options);
  // A logon trigger without <UserId> fires for whoever owns the task; pinning
  // the user is optional and needs the account name of the invoking user.
  const logon = userId
    ? `      <LogonTrigger>\n        <Enabled>true</Enabled>\n        <UserId>${xmlText(userId)}</UserId>\n      </LogonTrigger>`
    : "      <LogonTrigger>\n        <Enabled>true</Enabled>\n      </LogonTrigger>";
  const workdir = workingDirectory
    ? `      <WorkingDirectory>${xmlText(workingDirectory)}</WorkingDirectory>\n`
    : "";
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers>
${logon}
  </Triggers>
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure>
      <Interval>${xmlText(restartInterval)}</Interval>
      <Count>${Number.parseInt(restartCount, 10) || 0}</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xmlText(executable)}</Command>
      <Arguments>${xmlText(args)}</Arguments>
${workdir}    </Exec>
  </Actions>
</Task>
`;
}

/** fs/promises is loaded lazily: only this win32 path writes files. */
function fsPromises() {
  return import("node:fs/promises");
}

/**
 * Write the task definition. `schtasks /Create /XML` reads the file as UTF-16
 * and refuses plain UTF-8, so the byte-order mark is load-bearing, not
 * decoration.
 * @param {string} file
 * @param {string} xml
 */
async function writeTaskDefinition(file, xml) {
  const { writeFile } = await fsPromises();
  await writeFile(file, `\uFEFF${xml}`, "utf16le");
}

/** Where the Startup-folder fallback lives for this shim. */
async function startupLauncherPath(startupDir, taskName = SHIM_TASK_NAME) {
  const { join } = await import("node:path");
  return join(startupDir, `${taskName}.cmd`);
}

/**
 * The fallback's payload: the same command line the task would have run,
 * launched at logon by the shell instead of by the scheduler.
 */
function launcherScript(options = {}) {
  if (!options.executable) throw new Error("launcherScript: `executable` is required.");
  const command = [quoteArgument(options.executable), shimCommandLine(options)].filter(Boolean).join(" ");
  const cd = options.workingDirectory ? `cd /d ${quoteArgument(options.workingDirectory)}\r\n` : "";
  return "@echo off\r\n"
    + "rem Installed by `nexus claude-desktop on` as the Startup-folder fallback for\r\n"
    + "rem the profile-lane shim: Task Scheduler is blocked on this machine, so the\r\n"
    + "rem command line runs at the next logon instead of under a registered task.\r\n"
    + `${cd}${command}\r\n`;
}

/**
 * True when the scheduler refuses the task because of policy or permissions
 * (a corporate GPO, or a locked-down host) rather than because the definition
 * is bad. Only those failures can be answered by the Startup fallback; a
 * malformed definition must stay visible as an error.
 */
function schedulerBlocked(error) {
  const message = String(error?.stderr ?? error?.stdout ?? error?.message ?? "");
  return /Access is denied|restrictions in effect|group policy|0x80070005|\(5:|not recognized as an internal/i.test(message)
    || error?.code === "ENOENT";
}

function firstLine(error) {
  return String(error?.stderr ?? error?.message ?? "").split(/\r?\n/)[0].trim();
}

/** True for "that task is not registered", which every mutation treats as done. */
function taskAbsent(error) {
  const message = String(error?.stderr ?? error?.message ?? "");
  // schtasks prints "ERROR: The system cannot find the file specified." for a
  // task that is not registered (older wording: "The task cannot be found.").
  return /cannot (be )?(found|find)|not found|does not (exist|reference)|0x80070001|\(1:/i.test(message);
}

/**
 * Register the shim as an ONLOGON task from its XML definition. `/F` replaces
 * whatever an earlier `on` left registered, so an upgrade takes effect.
 * @param {string} xmlPath
 * @param {{ taskName?: string, run?: typeof runExec, allowSystemChanges?: boolean }} [options]
 */
export async function createScheduledTask(xmlPath, options = {}) {
  const name = options.taskName ?? SHIM_TASK_NAME;
  systemChangesAllowed(options);
  const run = options.run ?? runExec;
  await run(SCHTASKS, ["/Create", "/XML", xmlPath, "/TN", name, "/F"], {
    timeout: COMMAND_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES,
  });
}

/** Drop a registered task. A task that is not there is success. */
export async function removeScheduledTask(options = {}) {
  const name = options.taskName ?? SHIM_TASK_NAME;
  systemChangesAllowed(options);
  const run = options.run ?? runExec;
  await run(SCHTASKS, ["/Delete", "/TN", name, "/F"], {
    timeout: COMMAND_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES,
  }).catch((error) => {
    const message = String(error?.stderr ?? error?.message ?? "");
    if (taskAbsent(error)) return;
    throw error;
  });
}

/**
 * Write the Startup-folder launcher. Used when the scheduler is blocked, and
 * it is the only mechanism that survives a policy that forbids /Create.
 * @param {{ executable: string, arguments?: string[], workingDirectory?: string,
 *   startupDir: string, taskName?: string, allowSystemChanges?: boolean }} options
 */
export async function installStartupLauncher(options = {}) {
  systemChangesAllowed(options);
  if (!options.startupDir) throw new Error("installStartupLauncher: `startupDir` is required.");
  const file = await startupLauncherPath(options.startupDir, options.taskName);
  const { writeFile } = await fsPromises();
  await writeFile(file, launcherScript(options), "utf8");
  return file;
}

/** Remove a Startup-folder launcher. An absent file is success. */
export async function removeStartupLauncher(options = {}) {
  systemChangesAllowed(options);
  if (!options.startupDir) return null;
  const file = await startupLauncherPath(options.startupDir, options.taskName);
  const { rm } = await fsPromises();
  await rm(file, { force: true });
  return file;
}

/** Default location of the Startup-folder fallback: the user's Startup folder. */
export function defaultWin32StartupDir(env = process.env, home = os.homedir()) {
  const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
  return path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
}

/** Default task definition path: under the Claude Desktop data directory. */
export function win32TaskXmlPath(home = os.homedir()) {
  return path.join(claudeDesktopDataDir(home), "shim-task.xml");
}

/**
 * Make the shim come back at logon. Task Scheduler is tried first; when policy
 * blocks it, the same command line goes into the user's Startup folder. The
 * returned `mechanism` is what every other win32 handler reads back, so
 * `status` can never report a mechanism that is not installed.
 * @param {Parameters<typeof buildScheduledTaskXml>[0] & { xmlPath?: string,
 *   startupDir?: string, taskName?: string, run?: typeof runExec,
 *   allowSystemChanges?: boolean }} options
 *   `xmlPath` and `startupDir` are optional; they default to win32TaskXmlPath()
 *   and defaultWin32StartupDir().
 * @returns {Promise<{ mechanism: "taskscheduler" | "startup-folder", reason?: string }>}
 */
export async function installShimServiceWin32(options = {}) {
  const taskName = options.taskName ?? SHIM_TASK_NAME;
  const opts = {
    ...options,
    startupDir: options.startupDir ?? defaultWin32StartupDir(),
    xmlPath: options.xmlPath ?? win32TaskXmlPath(),
  };
  systemChangesAllowed(opts);
  const xml = buildScheduledTaskXml(opts);
  try {
    await writeTaskDefinition(opts.xmlPath, xml);
    await createScheduledTask(opts.xmlPath, { ...opts, taskName });
    // Both mechanisms live: the logon would start the shim twice.
    await removeStartupLauncher({ ...opts, taskName }).catch(() => {});
    return { mechanism: "taskscheduler" };
  } catch (error) {
    if (!schedulerBlocked(error)) throw error;
    await installStartupLauncher({ ...opts, taskName });
    await removeScheduledTask({ ...opts, taskName }).catch(() => {});
    return { mechanism: "startup-folder", reason: firstLine(error) };
  }
}

/** Start the registered task now. */
export async function startScheduledTask(options = {}) {
  const name = options.taskName ?? SHIM_TASK_NAME;
  systemChangesAllowed(options);
  const run = options.run ?? runExec;
  await run(SCHTASKS, ["/Run", "/TN", name], {
    timeout: COMMAND_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES,
  });
}

/** End the running instance of the task. A task that is idle is success. */
export async function stopScheduledTask(options = {}) {
  const name = options.taskName ?? SHIM_TASK_NAME;
  systemChangesAllowed(options);
  const run = options.run ?? runExec;
  await run(SCHTASKS, ["/End", "/TN", name], {
    timeout: COMMAND_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES,
  }).catch((error) => {
    const message = String(error?.stderr ?? error?.message ?? "");
    if (/not running|did not run|no task to end/i.test(message)) return;
    if (taskAbsent(error)) return;
    throw error;
  });
}

function parseTaskQuery(stdout) {
  const fields = {};
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    const match = /^([^:]+):\s*(.*)$/.exec(line);
    if (match) fields[match[1].trim().toLowerCase()] = match[2].trim();
  }
  return fields;
}

/**
 * Query the registered task, or null when it is not registered. Read-only, so
 * it needs no opt-in: `status` must work on a machine where /Create does not.
 * @param {{ taskName?: string, run?: typeof runExec }} [options]
 */
export async function statusScheduledTask(options = {}) {
  const name = options.taskName ?? SHIM_TASK_NAME;
  const run = options.run ?? runExec;
  let stdout;
  try {
    ({ stdout } = await run(SCHTASKS, ["/Query", "/TN", name, "/FO", "LIST", "/V"], {
      timeout: COMMAND_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES,
    }));
  } catch (error) {
    const message = String(error?.stderr ?? error?.message ?? "");
    if (taskAbsent(error)) return null;
    throw error;
  }
  const fields = parseTaskQuery(stdout);
  return {
    registered: true,
    taskName: name,
    status: fields.status ?? "",
    running: /running/i.test(fields.status ?? ""),
    lastRun: fields["last run time"] ?? "",
    nextRun: fields["next run time"] ?? "",
    lastResult: fields["last result"] ?? "",
    fields,
  };
}

/** Startup launcher present for this shim? */
async function hasStartupLauncher(options = {}) {
  if (!options.startupDir) return false;
  const { stat } = await fsPromises();
  const file = await startupLauncherPath(options.startupDir, options.taskName);
  return Boolean(await stat(file).catch(() => null));
}

/**
 * Which mechanism is live, and how the shim is doing under it.
 * @param {{ taskName?: string, startupDir?: string, run?: typeof runExec }} [options]
 */
export async function statusShimServiceWin32(options = {}) {
  const opts = { ...options, startupDir: options.startupDir ?? defaultWin32StartupDir() };
  const task = await statusScheduledTask(opts);
  const startupLauncher = await hasStartupLauncher(opts);
  return {
    ...(task ?? {}),
    registered: Boolean(task?.registered),
    running: Boolean(task?.running),
    startupLauncher,
    mechanism: task?.registered ? "taskscheduler" : startupLauncher ? "startup-folder" : "none",
  };
}

/** Start the shim through whichever mechanism `on` installed. */
export async function startShimServiceWin32(options = {}) {
  const opts = { ...options, startupDir: options.startupDir ?? defaultWin32StartupDir() };
  const status = await statusShimServiceWin32(opts);
  if (status.mechanism === "taskscheduler") return startScheduledTask(opts);
  if (status.mechanism === "startup-folder") {
    systemChangesAllowed(opts);
    const run = opts.run ?? runExec;
    const file = await startupLauncherPath(opts.startupDir, opts.taskName);
    // `start /b` returns while the console that called it is still open, but
    // the shim dies with that console as soon as it closes. `Start-Process`
    // asks PowerShell to create the process in its own window group, so the
    // shim outlives the shell that launched it. The command returns as soon as
    // the process exists, so the runner is awaited and this call still returns
    // at once. Inside a PowerShell single-quoted string a single quote is
    // escaped by doubling it, which keeps a launcher under a path such as
    // C:\Users\O'Brien\ intact. The launcher path stays one bare argument: the
    // runner quotes it for the child process.
    const command = `Start-Process -FilePath '${file.replaceAll("'", "''")}' -WindowStyle Hidden`;
    await run("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", command], {
      timeout: COMMAND_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true,
    });
    return { mechanism: status.mechanism };
  }
  throw new Error(
    "The Claude Desktop shim is not installed for Windows logon. Run `nexus claude-desktop on` first.",
  );
}

/**
 * Stop the shim. Under Task Scheduler the instance is ended; under the
 * Startup fallback there is no instance to end, so the launcher is removed to
 * stop it coming back at the next logon.
 * @param {{ taskName?: string, startupDir?: string, run?: typeof runExec,
 *   allowSystemChanges?: boolean }} [options]
 */
export async function stopShimServiceWin32(options = {}) {
  const opts = { ...options, startupDir: options.startupDir ?? defaultWin32StartupDir() };
  const status = await statusShimServiceWin32(opts);
  if (status.mechanism === "taskscheduler") {
    await stopScheduledTask(opts);
    return { mechanism: status.mechanism };
  }
  if (status.mechanism === "startup-folder") {
    await removeStartupLauncher(opts);
    return { mechanism: status.mechanism };
  }
  return { mechanism: "none" };
}

/**
 * Platform dispatchers: the profile lane calls these and never branches on
 * the OS itself.
 */
export function buildShimServiceFile(args, { platform = process.platform } = {}) {
  return platform === "linux" ? buildSystemdUnit(args) : buildLaunchAgentPlist(args);
}

export async function startShimService(servicePath, options = {}) {
  const platform = options.platform ?? process.platform;
  // Windows has no POSIX uid and no launchd/systemd: the win32 handlers run
  // schtasks instead, so process.getuid is never reached on that platform.
  if (platform === "win32") return startShimServiceWin32(options);
  return platform === "linux"
    ? startSystemdUnit(servicePath, options)
    : startLaunchAgent(servicePath, options);
}

export async function stopShimService(options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") return stopShimServiceWin32(options);
  return platform === "linux"
    ? stopSystemdUnit(options)
    : stopLaunchAgent(options);
}

/**
 * @param {string} home
 * @param {string} label
 */
export function launchAgentPlistPath(home, label) {
  return path.join(home, "Library", "LaunchAgents", `${label}.plist`);
}

/**
 * Unload and delete a shim job left under the pre-rename label, so it cannot
 * keep the port while the current job starts.
 * @param {string} home
 * @param {{ run?: typeof runExec, allowSystemChanges?: boolean, platform?: string }} [options]
 */
export async function retireLegacyShimAgent(home, options = {}) {
  // Only launchd ever ran a pre-rename shim; Linux support shipped as Nexus.
  if ((options.platform ?? process.platform) !== "darwin") return;
  await stopLaunchAgent({ ...options, label: LEGACY_SHIM_AGENT_LABEL });
  await rm(launchAgentPlistPath(home, LEGACY_SHIM_AGENT_LABEL), { force: true });
}
