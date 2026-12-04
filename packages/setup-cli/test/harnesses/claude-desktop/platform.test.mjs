import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";

import {
  EXPERIMENTAL_PLATFORM_ENV,
  SHIM_AGENT_LABEL,
  SHIM_RESTART_COUNT,
  SHIM_RESTART_INTERVAL,
  SHIM_TASK_NAME,
  SUPPORTED_PLATFORMS,
  assertDesktopPlatformSupported,
  buildLaunchAgentPlist,
  buildScheduledTaskXml,
  buildShimServiceFile,
  buildSystemdUnit,
  createScheduledTask,
  defaultWin32StartupDir,
  installShimServiceWin32,
  installStartupLauncher,
  isDesktopPlatformSupported,
  retireLegacyShimAgent,
  shimServiceFilePath,
  shimTrustOptions,
  startLaunchAgent,
  startScheduledTask,
  startShimService,
  startShimServiceWin32,
  startSystemdUnit,
  statusScheduledTask,
  statusShimServiceWin32,
  stopLaunchAgent,
  stopScheduledTask,
  stopShimService,
  stopShimServiceWin32,
  stopSystemdUnit,
  win32TaskXmlPath,
} from "../../../lib/harnesses/claude-desktop/platform.mjs";
import { desktopDataDir, firstPartyDir, thirdPartyDir } from "../../../lib/harnesses/claude-desktop/lineup.mjs";
import { IS_WINDOWS, slashes } from "../../platform.mjs";

// launchd/systemd targets are addressed by POSIX uid (`gui/<uid>`, /run/user/<uid>);
// Windows has no process.getuid and never runs the shim service.
const NEEDS_UID = { skip: IS_WINDOWS && "launchctl/systemctl helpers need a POSIX uid (macOS/Linux only)" };

/** Fake command runner: records invocations, replays scripted outputs. */
function fakeRunner(script = {}) {
  const calls = [];
  const argv = [];
  const run = async (cmd, args) => {
    const list = [cmd, ...args];
    calls.push(list.join(" "));
    argv.push(list);
    const key = list.slice(0, 2).join(" ");
    const reply = script[key] ?? script[list.join(" ")];
    if (reply instanceof Error) throw reply;
    return { stdout: typeof reply === "string" ? reply : "", stderr: "" };
  };
  return { run, calls, argv };
}

/** Fails when `promise` has not settled within `ms`: the start must not wait. */
function settlesWithin(promise, ms, message) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/**
 * The global test preload sets NEXUS_TEST=1, which correctly gates the
 * default runner. These tests use injected fakes, so the gate is lifted for
 * the duration while every real binary path stays unreached.
 */
function withoutTestGate(fn) {
  return async () => {
    const prev = process.env.NEXUS_TEST;
    delete process.env.NEXUS_TEST;
    try {
      await fn();
    } finally {
      if (prev !== undefined) process.env.NEXUS_TEST = prev;
    }
  };
}

test("launchd plist is deterministic, escaped, and owned by our label", () => {
  const plist = buildLaunchAgentPlist({
    nodeExec: "/usr/local/bin/node <&>",
    entry: "/tmp/shim <script>.mjs",
    home: "/Users/test <home>",
    logPath: "/tmp/log",
    errorPath: "/tmp/err",
  });
  assert.match(plist, new RegExp(`<string>${SHIM_AGENT_LABEL.replace(/\./g, "\\.")}</string>`));
  assert.ok(plist.includes("/usr/local/bin/node &lt;&amp;&gt;"));
  assert.ok(plist.includes("<key>RunAtLoad</key><true/>"));
  // The shim is stateless and never exits deliberately: always keep it alive
  // (launchd throttles respawns to 10s). `off` bootouts the job first, so a
  // removed lane never respawns.
  assert.ok(plist.includes("<key>KeepAlive</key><true/>"));
  assert.ok(!plist.includes("FIREWORKS"), "no credentials in the plist");
});

test("shim trusts the system CA store and an explicit extra CA bundle (TLS-inspecting proxies)", () => {
  const trust = shimTrustOptions(
    { NODE_EXTRA_CA_CERTS: "/Library/Zscaler <root>.pem", FIREWORKS_API_KEY: "fw_secret" },
    new Set(["--use-system-ca"]),
  );
  assert.deepEqual(trust, {
    nodeArgs: ["--use-system-ca"],
    env: { NODE_EXTRA_CA_CERTS: "/Library/Zscaler <root>.pem" },
  });
  const plist = buildLaunchAgentPlist({
    nodeExec: "/usr/local/bin/node", entry: "/tmp/shim.mjs", home: "/Users/test",
    logPath: "/tmp/log", errorPath: "/tmp/err", ...trust,
  });
  assert.match(plist, /<string>\/usr\/local\/bin\/node<\/string>\s*<string>--use-system-ca<\/string>\s*<string>\/tmp\/shim\.mjs<\/string>/);
  assert.ok(plist.includes("<key>NODE_EXTRA_CA_CERTS</key><string>/Library/Zscaler &lt;root&gt;.pem</string>"));
  assert.ok(plist.includes("<key>HOME</key><string>/Users/test</string>"));
  assert.ok(!plist.includes("fw_secret"), "only the CA path is carried over");
});

test("shim omits --use-system-ca on a Node that would reject it", () => {
  assert.deepEqual(shimTrustOptions({}, new Set()), { nodeArgs: [], env: {} });
});

test("startLaunchAgent reloads an already-loaded agent with the current plist", NEEDS_UID, withoutTestGate(async () => {
  const already = new Error("bootstrap failed");
  already.stderr = "5: Input/output error (bootstrap already done)";
  const calls = [];
  let bootstraps = 0;
  const run = async (cmd, args) => {
    const argv = [cmd, ...args];
    calls.push(argv.join(" "));
    if (argv[1] === "bootstrap") {
      bootstraps += 1;
      // First bootstrap hits the loaded job; the reload bootstrap succeeds.
      if (bootstraps === 1) throw already;
      return { stdout: "", stderr: "" };
    }
    return { stdout: "", stderr: "" };
  };
  await startLaunchAgent("/tmp/owned.plist", { run, allowSystemChanges: true });
  // Fresh load: bootstrap -> bootout (stale job) -> bootstrap -> kickstart.
  assert.equal(bootstraps, 2);
  assert.ok(calls.some((c) => c.includes("bootout") && c.includes(SHIM_AGENT_LABEL)));
  assert.ok(calls.some((c) => c.includes("kickstart") && c.includes(SHIM_AGENT_LABEL)));
}));

test("startLaunchAgent propagates real bootstrap failures", NEEDS_UID, withoutTestGate(async () => {
  const { run } = fakeRunner({ "/bin/launchctl bootstrap": new Error("bootstrap: no such file") });
  await assert.rejects(startLaunchAgent("/tmp/x.plist", { run, allowSystemChanges: true }), /no such file/);
}));

test("stopLaunchAgent treats an unloaded agent as success", NEEDS_UID, withoutTestGate(async () => {
  const gone = new Error("bootout failed");
  gone.stderr = "No such process";
  const { run, calls } = fakeRunner({ "/bin/launchctl bootout": gone });
  await stopLaunchAgent({ run, allowSystemChanges: true });
  assert.ok(calls.some((c) => c.includes("bootout")));
}));

test("launchd helpers refuse to run without the explicit opt-in", withoutTestGate(async () => {
  await assert.rejects(startLaunchAgent("/tmp/x.plist", {}), /explicit opt-in/);
  await assert.rejects(stopLaunchAgent({}), /explicit opt-in/);
}));

test("launchd helpers stay gated under NEXUS_TEST=1", async () => {
  const { run } = fakeRunner();
  await assert.rejects(startLaunchAgent("/tmp/x.plist", { run, allowSystemChanges: true }), /NEXUS_TEST=1/);
  await assert.rejects(stopLaunchAgent({ run, allowSystemChanges: true }), /NEXUS_TEST=1/);
});

// ---------------------------------------------------------------------------
// Linux: systemd user unit + platform-aware paths
// ---------------------------------------------------------------------------

test("desktop data dirs follow each platform's Electron userData layout", () => {
  const home = "/home/u";
  assert.equal(slashes(firstPartyDir(home, { platform: "darwin" })), "/home/u/Library/Application Support/Claude");
  assert.equal(slashes(thirdPartyDir(home, { platform: "darwin" })), "/home/u/Library/Application Support/Claude-3p");
  assert.equal(slashes(firstPartyDir(home, { platform: "linux", env: {} })), "/home/u/.config/Claude");
  assert.equal(slashes(thirdPartyDir(home, { platform: "linux", env: {} })), "/home/u/.config/Claude-3p");
  // XDG_CONFIG_HOME wins for the real home only; --home <dir> stays self-contained.
  const env = { XDG_CONFIG_HOME: "/xdg/cfg" };
  assert.equal(slashes(thirdPartyDir(home, { platform: "linux", env, realHome: home })), "/xdg/cfg/Claude-3p");
  assert.equal(slashes(thirdPartyDir("/tmp/other", { platform: "linux", env, realHome: home })), "/tmp/other/.config/Claude-3p");
  // A relative XDG value is ignored (the spec requires absolute paths).
  assert.equal(slashes(desktopDataDir(home, "Claude", { platform: "linux", env: { XDG_CONFIG_HOME: "rel" }, realHome: home })), "/home/u/.config/Claude");
});

test("shim service file lives in LaunchAgents on macOS and systemd/user on Linux", () => {
  assert.equal(slashes(shimServiceFilePath("/home/u", { platform: "darwin" })), `/home/u/Library/LaunchAgents/${SHIM_AGENT_LABEL}.plist`);
  assert.equal(slashes(shimServiceFilePath("/home/u", { platform: "linux" })), `/home/u/.config/systemd/user/${SHIM_AGENT_LABEL}.service`);
  // Same config-dir rule as Desktop's own data: XDG_CONFIG_HOME for the real home only.
  const xdg = { XDG_CONFIG_HOME: "/xdg/cfg" };
  assert.equal(slashes(shimServiceFilePath("/home/u", { platform: "linux", env: xdg, realHome: "/home/u" })), `/xdg/cfg/systemd/user/${SHIM_AGENT_LABEL}.service`);
  assert.equal(slashes(shimServiceFilePath("/tmp/box", { platform: "linux", env: xdg, realHome: "/home/u" })), `/tmp/box/.config/systemd/user/${SHIM_AGENT_LABEL}.service`);
  assert.deepEqual(SUPPORTED_PLATFORMS, ["darwin", "linux"]);
});

test("systemd unit is deterministic, quoted, restarts always, and carries no credentials", () => {
  const unit = buildSystemdUnit({
    nodeExec: "/usr/local/bin/node",
    entry: '/home/u/.nexus/cli/lib/harnesses/claude-desktop/shim "x".mjs',
    home: "/home/u ser",
    logPath: "/home/u ser/.nexus/claude-desktop/shim.log",
    errorPath: "/home/u ser/.nexus/claude-desktop/shim.err.log",
    processEnv: { XDG_CONFIG_HOME: "/home/u ser/cfg%dir" },
    realHome: "/home/u ser",
  });
  assert.ok(unit.includes('ExecStart="/usr/local/bin/node" "/home/u/.nexus/cli/lib/harnesses/claude-desktop/shim \\"x\\".mjs" "--home" "/home/u ser"'));
  assert.ok(unit.includes('Environment="HOME=/home/u ser"'));
  // % is a specifier in unit files; it must be doubled to stay literal.
  assert.ok(unit.includes('Environment="XDG_CONFIG_HOME=/home/u ser/cfg%%dir"'));
  assert.ok(unit.includes("Restart=always"));
  assert.ok(unit.includes("StandardOutput=append:/home/u ser/.nexus/claude-desktop/shim.log"));
  assert.ok(unit.includes("WantedBy=default.target"));
  assert.ok(!unit.includes("FIREWORKS"), "no credentials in the unit");
  // Without XDG_CONFIG_HOME only HOME is exported.
  const plain = buildSystemdUnit({ nodeExec: "/n", entry: "/e", home: "/h", logPath: "/l", errorPath: "/x", processEnv: {} });
  assert.equal((plain.match(/^Environment=/gm) ?? []).length, 1);
});

test("systemd unit carries the shim trust options alongside XDG_CONFIG_HOME", () => {
  const unit = buildSystemdUnit({
    nodeExec: "/n",
    entry: "/e",
    home: "/home/u",
    logPath: "/l",
    errorPath: "/x",
    ...shimTrustOptions({ NODE_EXTRA_CA_CERTS: "/etc/ssl/corp root.pem" }, new Set(["--use-system-ca"])),
    processEnv: { XDG_CONFIG_HOME: "/xdg/cfg" },
    realHome: "/home/u",
  });
  assert.ok(unit.includes('ExecStart="/n" "--use-system-ca" "/e" "--home" "/home/u"'));
  assert.ok(unit.includes('Environment="NODE_EXTRA_CA_CERTS=/etc/ssl/corp root.pem"'));
  assert.ok(unit.includes('Environment="XDG_CONFIG_HOME=/xdg/cfg"'));
});

test("systemd unit skips XDG_CONFIG_HOME for a --home sandbox, matching thirdPartyDir", () => {
  const processEnv = { XDG_CONFIG_HOME: "/xdg/cfg" };
  const unit = buildSystemdUnit({ nodeExec: "/n", entry: "/e", home: "/tmp/sandbox", logPath: "/l", errorPath: "/x", processEnv, realHome: "/home/u" });
  assert.ok(!unit.includes("XDG_CONFIG_HOME"));
  assert.equal(slashes(thirdPartyDir("/tmp/sandbox", { platform: "linux", env: processEnv, realHome: "/home/u" })), "/tmp/sandbox/.config/Claude-3p");
});

test("buildShimServiceFile picks the plist on macOS and the unit on Linux", () => {
  const args = { nodeExec: "/n", entry: "/e", home: "/h", logPath: "/l", errorPath: "/x", env: {} };
  assert.ok(buildShimServiceFile(args, { platform: "darwin" }).startsWith("<?xml"));
  assert.ok(buildShimServiceFile(args, { platform: "linux" }).startsWith("[Unit]"));
});

test("startSystemdUnit reloads, enables, then restarts our unit only", withoutTestGate(async () => {
  const { run, calls } = fakeRunner();
  await startSystemdUnit("/home/u/.config/systemd/user/x.service", { run, allowSystemChanges: true });
  assert.deepEqual(calls, [
    "systemctl --user daemon-reload",
    "systemctl --user enable /home/u/.config/systemd/user/x.service",
    `systemctl --user restart ${SHIM_AGENT_LABEL}.service`,
  ]);
}));

test("startSystemdUnit explains a missing user manager instead of a raw bus error", withoutTestGate(async () => {
  const bus = new Error("systemctl failed");
  bus.stderr = "Failed to connect to bus: No medium found";
  const { run } = fakeRunner({ "systemctl --user": bus });
  await assert.rejects(startSystemdUnit("/x.service", { run, allowSystemChanges: true }), /No systemd user session/);
}));

test("startSystemdUnit propagates a real restart failure", withoutTestGate(async () => {
  const calls = [];
  const run = async (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    if (args[1] === "restart") { const e = new Error("restart failed"); e.stderr = "Job failed"; throw e; }
    return { stdout: "", stderr: "" };
  };
  await assert.rejects(startSystemdUnit("/x.service", { run, allowSystemChanges: true }), /restart failed/);
}));

test("stopSystemdUnit treats an unloaded unit as success, removes the file, and reloads", withoutTestGate(async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fc-unit-"));
  const unitPath = path.join(dir, "x.service");
  await writeFile(unitPath, "[Unit]\n");
  try {
    const gone = new Error("disable failed");
    gone.stderr = `Unit ${SHIM_AGENT_LABEL}.service does not exist.`;
    const calls = [];
    const run = async (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      if (args[1] === "disable") throw gone;
      return { stdout: "", stderr: "" };
    };
    await stopSystemdUnit({ run, allowSystemChanges: true, unitPath });
    assert.ok(calls[0].includes(`disable --now ${SHIM_AGENT_LABEL}.service`));
    assert.equal(calls.at(-1), "systemctl --user daemon-reload");
    await assert.rejects(stat(unitPath), /ENOENT/);
  } finally { await rm(dir, { recursive: true, force: true }); }
}));

test("stopSystemdUnit propagates unexpected failures", withoutTestGate(async () => {
  const bad = new Error("disable failed");
  bad.stderr = "Access denied";
  const { run } = fakeRunner({ "systemctl --user": bad });
  await assert.rejects(stopSystemdUnit({ run, allowSystemChanges: true }), /disable failed/);
}));

test("platform dispatchers route to launchctl on macOS and systemctl on Linux", NEEDS_UID, withoutTestGate(async () => {
  const mac = fakeRunner();
  await startShimService("/p.plist", { run: mac.run, allowSystemChanges: true, platform: "darwin" });
  await stopShimService({ run: mac.run, allowSystemChanges: true, platform: "darwin" });
  assert.ok(mac.calls.every((c) => c.startsWith("/bin/launchctl ")), mac.calls.join("\n"));
  const linux = fakeRunner();
  await startShimService("/u.service", { run: linux.run, allowSystemChanges: true, platform: "linux" });
  await stopShimService({ run: linux.run, allowSystemChanges: true, platform: "linux" });
  assert.ok(linux.calls.every((c) => c.startsWith("systemctl --user ")), linux.calls.join("\n"));
}));

test("systemd helpers refuse to run without the explicit opt-in and under NEXUS_TEST=1", async () => {
  const { run } = fakeRunner();
  await assert.rejects(startSystemdUnit("/x.service", { run, allowSystemChanges: true }), /NEXUS_TEST=1/);
  await assert.rejects(stopSystemdUnit({ run, allowSystemChanges: true }), /NEXUS_TEST=1/);
  await withoutTestGate(async () => {
    await assert.rejects(startSystemdUnit("/x.service", { run }), /explicit opt-in/);
    await assert.rejects(stopSystemdUnit({ run }), /explicit opt-in/);
  })();
});

test("systemd unit keeps a % in the log paths literal", () => {
  const unit = buildSystemdUnit({ nodeExec: "/n", entry: "/e", home: "/h", logPath: "/h/100%/shim.log", errorPath: "/h/100%/err.log", processEnv: {} });
  assert.ok(unit.includes("StandardOutput=append:/h/100%%/shim.log"));
  assert.ok(unit.includes("StandardError=append:/h/100%%/err.log"));
});

test("retiring the pre-rename shim job never runs launchctl on Linux", withoutTestGate(async () => {
  const { run, calls } = fakeRunner();
  await retireLegacyShimAgent("/home/u", { run, allowSystemChanges: true, platform: "linux" });
  assert.deepEqual(calls, []);
}));

// ---------------------------------------------------------------------------
// win32: MSIX package-family data dirs (%LOCALAPPDATA%), %APPDATA% fallback,
// Task Scheduler XML task, and /Create
// ---------------------------------------------------------------------------

/** The single `claude_*` directory found in a real Claude 18.19841.1.0 install. */
const FAMILY_DIR = "claude_pzs8sxrjxfjjc";

test("desktop data dirs use %LOCALAPPDATA% on win32 and keep the macOS/Linux layouts", () => {
  const home = path.join(tmpdir(), "fc-win32-home");
  const localappdata = path.join(home, "AppData", "Local");
  const appdata = path.join(home, "AppData", "Roaming");
  const env = { LOCALAPPDATA: localappdata, APPDATA: appdata };
  const opts = { platform: "win32", env, realHome: home };
  // 3p deployment lives directly under %LOCALAPPDATA%.
  assert.equal(slashes(thirdPartyDir(home, opts)), `${slashes(localappdata)}/Claude-3p`);
  // First-party deployment: the single claude_* dir under <LOCALAPPDATA>\Claude-Data.
  const listPackages = () => ["Temp", "Claude-Data", FAMILY_DIR];
  assert.equal(
    slashes(firstPartyDir(home, { ...opts, listPackages })),
    `${slashes(localappdata)}/Claude-Data/${FAMILY_DIR}`,
  );
  // Another name keeps the %APPDATA%\<name> layout.
  assert.equal(
    slashes(desktopDataDir(home, "Claude-Dev", opts)),
    `${slashes(appdata)}/Claude-Dev`,
  );
  // --home sandbox: inherited LOCALAPPDATA/APPDATA never escape the redirected home,
  // and listPackages is never called (no filesystem scan).
  let scanCalls = 0;
  const countScan = () => { scanCalls += 1; return []; };
  assert.equal(
    slashes(firstPartyDir("/sandbox/x", { ...opts, listPackages: countScan })),
    "/sandbox/x/AppData/Roaming/Claude",
  );
  assert.equal(
    slashes(thirdPartyDir("/sandbox/x", { ...opts, listPackages: countScan })),
    "/sandbox/x/AppData/Roaming/Claude-3p",
  );
  assert.equal(scanCalls, 0, "listPackages must not be called for a sandboxed home");
  // Relative APPDATA is ignored, like a relative XDG_CONFIG_HOME on Linux.
  assert.equal(
    slashes(desktopDataDir(home, "Claude", { platform: "win32", env: { APPDATA: "rel" }, realHome: home })),
    `${slashes(home)}/AppData/Roaming/Claude`,
  );
  // Missing or relative LOCALAPPDATA skips the whole win32 real-home branch.
  assert.equal(
    slashes(firstPartyDir(home, { platform: "win32", env: { APPDATA: appdata }, realHome: home })),
    `${slashes(home)}/AppData/Roaming/Claude`,
  );
  assert.equal(
    slashes(thirdPartyDir(home, { platform: "win32", env: { APPDATA: appdata }, realHome: home })),
    `${slashes(home)}/AppData/Roaming/Claude-3p`,
  );
  assert.equal(
    slashes(firstPartyDir(home, { platform: "win32", env: { LOCALAPPDATA: "rel", APPDATA: appdata }, realHome: home })),
    `${slashes(home)}/AppData/Roaming/Claude`,
  );
  // macOS and Linux layouts are unchanged.
  assert.equal(slashes(firstPartyDir(home, { platform: "darwin" })), `${slashes(home)}/Library/Application Support/Claude`);
  assert.equal(slashes(thirdPartyDir(home, { platform: "darwin" })), `${slashes(home)}/Library/Application Support/Claude-3p`);
  assert.equal(slashes(firstPartyDir(home, { platform: "linux", env: {} })), `${slashes(home)}/.config/Claude`);
  assert.equal(slashes(thirdPartyDir(home, { platform: "linux", env: {} })), `${slashes(home)}/.config/Claude-3p`);
  // win32 stays out of the supported-platform list.
  assert.ok(!SUPPORTED_PLATFORMS.includes("win32"));
});

test("firstPartyDir scans only <LOCALAPPDATA>\\Claude-Data and ignores non-claude_ entries", () => {
  const home = path.join(tmpdir(), "fc-win32-scan");
  const localappdata = path.join(home, "AppData", "Local");
  const env = { LOCALAPPDATA: localappdata, APPDATA: path.join(home, "AppData", "Roaming") };
  const scanned = [];
  // The fake returns noise plus one valid family dir; it must receive exactly
  // <LOCALAPPDATA>\Claude-Data as its argument.
  const listPackages = (dir) => {
    scanned.push(dir);
    return ["Temp", "Claude-Data", "not-a-package", FAMILY_DIR];
  };
  assert.equal(
    slashes(firstPartyDir(home, { platform: "win32", env, realHome: home, listPackages })),
    `${slashes(localappdata)}/Claude-Data/${FAMILY_DIR}`,
  );
  assert.deepEqual(scanned, [path.join(localappdata, "Claude-Data")]);
});

test("firstPartyDir falls back to %APPDATA%\\Claude when the package scan is ambiguous or empty", () => {
  const home = path.join(tmpdir(), "fc-win32-fallback-data");
  const appdata = path.join(home, "AppData", "Roaming");
  const env = { LOCALAPPDATA: path.join(home, "AppData", "Local"), APPDATA: appdata };
  const opts = { platform: "win32", env, realHome: home };
  // Two claude_* names -> ambiguous, fall back.
  assert.equal(
    slashes(firstPartyDir(home, { ...opts, listPackages: () => ["claude_aaa", "claude_bbb"] })),
    `${slashes(appdata)}/Claude`,
  );
  // No claude_* names at all -> fall back.
  assert.equal(
    slashes(firstPartyDir(home, { ...opts, listPackages: () => [] })),
    `${slashes(appdata)}/Claude`,
  );
  // Only non-claude_ names -> fall back.
  assert.equal(
    slashes(firstPartyDir(home, { ...opts, listPackages: () => ["Temp", "Other"] })),
    `${slashes(appdata)}/Claude`,
  );
});

test("firstPartyDir reads the real filesystem when listPackages is not injected", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fc-win32-readdir-"));
  try {
    const local = path.join(dir, "local");
    const appdata = path.join(dir, "roaming");
    const dataDir = path.join(local, "Claude-Data");
    await mkdir(dataDir, { recursive: true });
    await mkdir(path.join(dataDir, FAMILY_DIR));
    // A plain file named claude_notadir must be ignored by the default reader.
    await writeFile(path.join(dataDir, "claude_notadir"), "");
    const env = { LOCALAPPDATA: local, APPDATA: appdata };
    // No listPackages option: the default readdirSync-based reader runs.
    assert.equal(
      slashes(firstPartyDir(dir, { platform: "win32", env, realHome: dir })),
      `${slashes(dataDir)}/${FAMILY_DIR}`,
    );
    // A missing Claude-Data directory yields the %APPDATA%\Claude fallback.
    const emptyLocal = path.join(dir, "empty-local");
    await mkdir(emptyLocal);
    assert.equal(
      slashes(firstPartyDir(dir, { platform: "win32", env: { LOCALAPPDATA: emptyLocal, APPDATA: appdata }, realHome: dir })),
      `${slashes(appdata)}/Claude`,
    );
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("scheduled task XML is an ONLOGON, LeastPrivilege definition with a bounded restart", () => {
  const xml = buildScheduledTaskXml({
    executable: "C:\\node\\node.exe",
    arguments: ["C:\\shim dir\\shim.mjs", "--home", "C:\\Users\\u & <co>"],
    workingDirectory: "C:\\work & dir",
  });
  assert.ok(xml.includes("<LogonTrigger>"), "an ONLOGON trigger");
  assert.ok(xml.includes("<Enabled>true</Enabled>"));
  assert.ok(xml.includes("<RunLevel>LeastPrivilege</RunLevel>"));
  // Bounded restart-on-failure: a crash-looping shim must not restart forever.
  assert.ok(SHIM_RESTART_COUNT > 0, "the restart count is bounded");
  assert.ok(xml.includes(`<Interval>${SHIM_RESTART_INTERVAL}</Interval>`));
  assert.ok(xml.includes(`<Count>${SHIM_RESTART_COUNT}</Count>`));
  // Nothing is interpolated raw: a path can hold `&` and angle brackets.
  assert.ok(xml.includes("&amp;"));
  assert.ok(xml.includes("&lt;co&gt;"));
  assert.ok(xml.includes("<WorkingDirectory>C:\\work &amp; dir</WorkingDirectory>"));
  assert.ok(!xml.includes("FIREWORKS"), "no credentials in the task definition");
  assert.throws(() => buildScheduledTaskXml({}), /`executable` is required/);
  // Pinning the logon user is optional; overrides restate the restart policy.
  const pinned = buildScheduledTaskXml({
    executable: "C:\\node.exe", userId: "CORP\\user", restartCount: 5, restartInterval: "PT2M",
  });
  assert.ok(pinned.includes("<UserId>CORP\\user</UserId>"));
  assert.ok(pinned.includes("<Count>5</Count>"));
  assert.ok(pinned.includes("<Interval>PT2M</Interval>"));
});

test("createScheduledTask registers the XML definition with schtasks /Create /XML", withoutTestGate(async () => {
  const { run, calls } = fakeRunner();
  await createScheduledTask("C:\\tasks\\shim.xml", { run, allowSystemChanges: true });
  assert.deepEqual(calls, [`schtasks /Create /XML C:\\tasks\\shim.xml /TN ${SHIM_TASK_NAME} /F`]);
}));

// ---------------------------------------------------------------------------
// win32: /Run /End /Query, the Startup-folder fallback, and opt-in gating
// ---------------------------------------------------------------------------

test("start/stop/status map to schtasks /Run, /End, and /Query and report state", withoutTestGate(async () => {
  const query = [
    "Folder: \\",
    "TaskName: Fireworks Claude Desktop Shim",
    "Status: Running",
    "Last Run Time: 12/1/2026 9:00:00 AM",
    "Next Run Time: N/A",
    "Last Result: 267011",
  ].join("\r\n");
  const { run, calls } = fakeRunner({ "schtasks /Query": query });
  const status = await statusScheduledTask({ run });
  assert.equal(calls[0], `schtasks /Query /TN ${SHIM_TASK_NAME} /FO LIST /V`);
  assert.equal(status.registered, true);
  assert.equal(status.taskName, SHIM_TASK_NAME);
  assert.equal(status.status, "Running");
  assert.equal(status.running, true);
  assert.equal(status.lastRun, "12/1/2026 9:00:00 AM");
  assert.equal(status.lastResult, "267011");

  // An unregistered task is null, not an error.
  const absent = new Error("schtasks failed");
  absent.stderr = "ERROR: The task cannot be found.";
  assert.equal(await statusScheduledTask({ run: fakeRunner({ "schtasks /Query": absent }).run }), null);
  // The wording schtasks really prints for a task that is not registered.
  const fileGone = new Error("schtasks failed");
  fileGone.stderr = "ERROR: The system cannot find the file specified.";
  assert.equal(await statusScheduledTask({ run: fakeRunner({ "schtasks /Query": fileGone }).run }), null);

  const start = fakeRunner();
  await startScheduledTask({ run: start.run, allowSystemChanges: true });
  assert.deepEqual(start.calls, [`schtasks /Run /TN ${SHIM_TASK_NAME}`]);

  const stop = fakeRunner();
  await stopScheduledTask({ run: stop.run, allowSystemChanges: true });
  assert.deepEqual(stop.calls, [`schtasks /End /TN ${SHIM_TASK_NAME}`]);

  // A task that is not running, or not there at all, is a successful stop.
  const idle = new Error("schtasks failed");
  idle.stderr = "ERROR: The task is not running.";
  await stopScheduledTask({ run: fakeRunner({ "schtasks /End": idle }).run, allowSystemChanges: true });
  await stopScheduledTask({ run: fakeRunner({ "schtasks /End": fileGone }).run, allowSystemChanges: true });
}));

test("statusScheduledTask is read-only: it needs no opt-in even under NEXUS_TEST=1", async () => {
  const { run, calls } = fakeRunner({ "schtasks /Query": "Status: Running" });
  const status = await statusScheduledTask({ run });
  assert.equal(status.registered, true);
  assert.ok(calls[0].includes("/Query"));
});

test("the Startup-folder fallback is installed and reported when Task Scheduler is blocked", withoutTestGate(async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fc-win32-fallback-"));
  const startupDir = path.join(dir, "Startup");
  try {
    await mkdir(startupDir, { recursive: true });
    const blocked = new Error("Create failed");
    blocked.stderr = "Access is denied (5:).";
    const { run, calls } = fakeRunner({ "schtasks /Create": blocked });
    const result = await installShimServiceWin32({
      executable: path.join(dir, "node.exe"),
      arguments: [path.join(dir, "shim.mjs"), "--home", dir],
      xmlPath: path.join(dir, "task.xml"),
      startupDir,
      run,
      allowSystemChanges: true,
    });
    assert.equal(result.mechanism, "startup-folder");
    assert.match(result.reason, /Access is denied/);
    const launcher = path.join(startupDir, `${SHIM_TASK_NAME}.cmd`);
    assert.ok(await stat(launcher), "the launcher file exists");
    // status reports the fallback mechanism, never a phantom task.
    const absent = new Error("schtasks failed");
    absent.stderr = "ERROR: The task cannot be found.";
    const status = await statusShimServiceWin32({ startupDir, run: fakeRunner({ "schtasks /Query": absent }).run });
    assert.equal(status.registered, false);
    assert.equal(status.startupLauncher, true);
    assert.equal(status.mechanism, "startup-folder");
    assert.ok(calls.some((c) => c.startsWith("schtasks /Create /XML ")), calls.join("\n"));
    // Starting the fallback launches via powershell.exe and awaits the runner;
    // stopping removes it.
    const started = fakeRunner({ "schtasks /Query": absent });
    await startShimServiceWin32({ startupDir, run: started.run, allowSystemChanges: true });
    // Exactly one powershell.exe invocation with the expected arguments.
    const psCalls = started.argv.filter(([exe]) => exe === "powershell.exe");
    assert.equal(psCalls.length, 1, `expected exactly one powershell.exe call, got ${psCalls.length}`);
    assert.deepEqual(psCalls[0], [
      "powershell.exe", "-NoProfile", "-WindowStyle", "Hidden", "-Command",
      `Start-Process -FilePath '${launcher}' -WindowStyle Hidden`,
    ]);
    // No cmd.exe call at all: the old `start /b` path is gone.
    assert.ok(
      !started.argv.some(([exe]) => exe === "cmd.exe"),
      "no cmd.exe call in the startup-folder launch",
    );
    // The start awaits the runner and does not unref anything. Use a gate
    // promise to prove the start blocks until the runner resolves.
    let unrefCount = 0;
    let resolveGate;
    const gate = new Promise((r) => { resolveGate = r; });
    const innerScripted = fakeRunner({ "schtasks /Query": absent });
    const gatedRun = async (cmd, args) => {
      if (cmd === "powershell.exe") {
        await gate;
        return { child: { unref: () => { unrefCount += 1; }, stdout: { unref: () => { unrefCount += 1; } }, stderr: { unref: () => { unrefCount += 1; } } } };
      }
      return innerScripted.run(cmd, args);
    };
    const inflight = startShimServiceWin32({ startupDir, run: gatedRun, allowSystemChanges: true });
    const raceResult = await Promise.race([
      inflight.then(() => "settled", () => "failed"),
      Promise.resolve("pending"),
    ]);
    assert.equal(raceResult, "pending", "the start must await the runner before returning");
    resolveGate();
    const startedResult = await settlesWithin(inflight, 500, "the start did not settle after the gate resolved");
    assert.deepEqual(startedResult, { mechanism: "startup-folder" });
    assert.equal(unrefCount, 0, "the launch must not unref any child handle");
    await stopShimServiceWin32({ startupDir, run: fakeRunner({ "schtasks /Query": absent }).run, allowSystemChanges: true });
    await assert.rejects(stat(launcher), /ENOENT/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}));

test("the Startup-folder launch escapes an apostrophe in the launcher path", withoutTestGate(async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fc-win32-quote-"));
  const startupDir = path.join(dir, "O'Brien");
  try {
    await mkdir(startupDir, { recursive: true });
    // The fallback is only the live mechanism while its launcher is on disk.
    await installStartupLauncher({
      executable: path.join(dir, "node.exe"), startupDir, allowSystemChanges: true,
    });
    const absent = new Error("schtasks failed");
    absent.stderr = "ERROR: The task cannot be found.";
    const { run, argv } = fakeRunner({ "schtasks /Query": absent });
    await startShimServiceWin32({ startupDir, run, allowSystemChanges: true });
    const cmd = argv.find(([exe]) => exe === "powershell.exe");
    const file = path.join(startupDir, `${SHIM_TASK_NAME}.cmd`).replaceAll("'", "''");
    assert.deepEqual(cmd, [
      "powershell.exe", "-NoProfile", "-WindowStyle", "Hidden", "-Command",
      `Start-Process -FilePath '${file}' -WindowStyle Hidden`,
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}));

test("a successful task registration removes the Startup fallback and reports taskscheduler", withoutTestGate(async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fc-win32-task-"));
  try {
    const startupDir = path.join(dir, "Startup");
    await mkdir(startupDir, { recursive: true });
    // A launcher from an earlier blocked attempt must not survive the task.
    const stale = await installStartupLauncher({
      executable: path.join(dir, "node.exe"), startupDir, allowSystemChanges: true,
    });
    const { run, calls } = fakeRunner();
    const result = await installShimServiceWin32({
      executable: path.join(dir, "node.exe"),
      arguments: [path.join(dir, "shim.mjs")],
      xmlPath: path.join(dir, "task.xml"),
      startupDir,
      run,
      allowSystemChanges: true,
    });
    assert.equal(result.mechanism, "taskscheduler");
    assert.equal(calls.length, 1, "one schtasks call: the stale launcher is removed on disk");
    assert.ok(calls[0].startsWith("schtasks /Create /XML "), calls[0]);
    assert.ok(calls[0].includes(`/TN ${SHIM_TASK_NAME} /F`), calls[0]);
    await assert.rejects(stat(stale), /ENOENT/);
    assert.ok(await stat(path.join(dir, "task.xml")), "the task definition is written");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}));

test("shim start/stop follow the registered task with /Run and /End", withoutTestGate(async () => {
  const query = "Status: Running\r\nLast Run Time: 12/1/2026 9:00:00 AM";
  const { run, calls } = fakeRunner({ "schtasks /Query": query });
  await startShimServiceWin32({ run, allowSystemChanges: true });
  await stopShimServiceWin32({ run, allowSystemChanges: true });
  assert.ok(calls.some((c) => c.startsWith(`schtasks /Run /TN ${SHIM_TASK_NAME}`)), calls.join("\n"));
  assert.ok(calls.some((c) => c.startsWith(`schtasks /End /TN ${SHIM_TASK_NAME}`)), calls.join("\n"));
}));

test("starting the shim without any installed mechanism is an error", withoutTestGate(async () => {
  const absent = new Error("schtasks failed");
  absent.stderr = "ERROR: The task cannot be found.";
  const { run } = fakeRunner({ "schtasks /Query": absent });
  await assert.rejects(
    startShimServiceWin32({ startupDir: path.join(tmpdir(), "fc-win32-none"), run, allowSystemChanges: true }),
    /not installed for Windows logon/,
  );
}));

test("win32 task helpers refuse to run without the explicit opt-in", withoutTestGate(async () => {
  const { run } = fakeRunner();
  await assert.rejects(createScheduledTask("C:\\tasks\\shim.xml", { run }), /explicit opt-in/);
  await assert.rejects(startScheduledTask({ run }), /explicit opt-in/);
  await assert.rejects(stopScheduledTask({ run }), /explicit opt-in/);
  await assert.rejects(
    installShimServiceWin32({ executable: "C:\\node.exe", xmlPath: "C:\\x.xml", startupDir: "C:\\s", run }),
    /explicit opt-in/,
  );
}));

test("win32 task helpers stay gated under NEXUS_TEST=1", async () => {
  const { run } = fakeRunner();
  await assert.rejects(createScheduledTask("C:\\tasks\\shim.xml", { run, allowSystemChanges: true }), /NEXUS_TEST=1/);
  await assert.rejects(startScheduledTask({ run, allowSystemChanges: true }), /NEXUS_TEST=1/);
});

test("the platform gate rejects win32 and admits it only under the experimental env", () => {
  assert.throws(() => assertDesktopPlatformSupported({ platform: "win32", env: {} }), { message: "Claude Desktop support requires macOS or Linux." });
  assert.throws(() => assertDesktopPlatformSupported({ platform: "win32", env: { [EXPERIMENTAL_PLATFORM_ENV]: "0" } }), { message: "Claude Desktop support requires macOS or Linux." });
  assert.throws(() => assertDesktopPlatformSupported({ platform: "win32", env: { [EXPERIMENTAL_PLATFORM_ENV]: "" } }), { message: "Claude Desktop support requires macOS or Linux." });
  // The override is temporary and does not widen SUPPORTED_PLATFORMS.
  assert.equal(assertDesktopPlatformSupported({ platform: "win32", env: { [EXPERIMENTAL_PLATFORM_ENV]: "1" } }), undefined);
  assert.equal(isDesktopPlatformSupported({ platform: "win32", env: { [EXPERIMENTAL_PLATFORM_ENV]: "1" } }), true);
});

test("darwin and linux keep passing the platform gate without the override", () => {
  assert.equal(isDesktopPlatformSupported({ platform: "darwin", env: {} }), true);
  assert.equal(isDesktopPlatformSupported({ platform: "linux", env: {} }), true);
  assert.equal(assertDesktopPlatformSupported({ platform: "darwin", env: {} }), undefined);
  assert.equal(assertDesktopPlatformSupported({ platform: "linux", env: {} }), undefined);
  assert.throws(() => assertDesktopPlatformSupported({ platform: "freebsd", env: {} }), { message: "Claude Desktop support requires macOS or Linux." });
  assert.deepEqual(SUPPORTED_PLATFORMS, ["darwin", "linux"]);
});

test("win32 handlers default the Startup folder and the task definition path", () => {
  const startup = defaultWin32StartupDir({ APPDATA: "C:\\Users\\u\\AppData\\Roaming" });
  assert.equal(
    slashes(startup),
    slashes(path.join("C:\\Users\\u\\AppData\\Roaming", "Microsoft", "Windows", "Start Menu", "Programs", "Startup")),
  );
  // No %APPDATA%: the home-relative Roaming folder is the fallback.
  const fallback = defaultWin32StartupDir({}, path.join("C:", "Users", "u"));
  assert.ok(slashes(fallback).includes("AppData/Roaming"), fallback);
  const xml = slashes(win32TaskXmlPath(path.join("C:", "home")));
  assert.ok(xml.endsWith("/.nexus/claude-desktop/shim-task.xml"), xml);
});

test("startShimService and stopShimService dispatch win32 to schtasks, never launchctl", withoutTestGate(async () => {
  const query = "Status: Running";
  const start = fakeRunner({ "schtasks /Query": query });
  await startShimService(undefined, { platform: "win32", run: start.run, allowSystemChanges: true });
  assert.ok(start.calls.some((c) => c.startsWith(`schtasks /Run /TN ${SHIM_TASK_NAME}`)), start.calls.join("\n"));
  assert.ok(!start.calls.some((c) => /launchctl/.test(c)), "launchctl is never reached on win32");

  const stop = fakeRunner({ "schtasks /Query": query });
  await stopShimService({ platform: "win32", run: stop.run, allowSystemChanges: true });
  assert.ok(stop.calls.some((c) => c.startsWith(`schtasks /End /TN ${SHIM_TASK_NAME}`)), stop.calls.join("\n"));
  assert.ok(!stop.calls.some((c) => /launchctl/.test(c)), "launchctl is never reached on win32");
}));
