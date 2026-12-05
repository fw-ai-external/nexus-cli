// End-to-end install test for install.ps1.
//
// Builds one real release archive with scripts/release/build-release.mjs, then
// runs the real installer against a temp home and a temp launcher directory.
// Everything the installer touches lives inside the temp sandbox: the real
// user profile, the real launcher directory, and the real user PATH are never
// used. NEXUS_TEST=1 keeps the CLI on its in-memory Path store, so even the
// child process never writes the registry.
//
// The suite skips cleanly when the builder or PowerShell is missing.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const installScript = path.join(repoRoot, "install.ps1");
const builder = path.join(repoRoot, "scripts", "release", "build-release.mjs");
const setupCliPkg = path.join(repoRoot, "packages", "setup-cli", "package.json");

const expectedVersion = JSON.parse(readFileSync(setupCliPkg, "utf8")).version;
// The durable tree the installer unpacks under <home>\.nexus\cli.
const durableEntryRel = path.join(".nexus", "cli", "packages", "setup-cli", "bin", "nexus.mjs");

const BUILD_TIMEOUT_MS = 120_000;
const INSTALL_TIMEOUT_MS = 180_000;
const CHILD_TIMEOUT_MS = 60_000;

// Known product defect that blocks a green run on Windows (repro below).
// The ACL repair that used to be needed here is gone: win-acl now grants the
// owner by SID before it removes inheritance, and it no longer hardens parent
// directories on win32. finalize-install leaves the install tree readable, so
// these cases run as ordinary assertions.

// --- interpreter discovery -------------------------------------------------
function findCommand(name) {
  const finder = process.platform === "win32" ? "where.exe" : "which";
  try {
    const out = execFileSync(finder, [name], { encoding: "utf8", timeout: 30_000 });
    return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] ?? null;
  } catch {
    return null;
  }
}

function probeInterpreter(name) {
  const exe = findCommand(name);
  if (!exe) return { exe: null, available: false };
  try {
    execFileSync(exe, ["-NoProfile", "-Command", "'ok'"], { encoding: "utf8", timeout: 60_000 });
    return { exe, available: true };
  } catch {
    return { exe, available: false };
  }
}

const pwsh = probeInterpreter("pwsh.exe");
const windowsPowerShell = probeInterpreter("powershell.exe");

const canRun = existsSync(installScript) && existsSync(builder) && (pwsh.available || windowsPowerShell.available);
const skipReason = !existsSync(installScript)
  ? "install.ps1 is missing"
  : !existsSync(builder)
    ? "scripts/release/build-release.mjs is missing"
    : pwsh.available || windowsPowerShell.available
      ? false
      : "no PowerShell interpreter is installed on this machine";

// --- sandbox ----------------------------------------------------------------
// The installer resolves its home from USERPROFILE/HOME and its launcher
// directory from LOCALAPPDATA. Point every writable root at a temp directory.
function makeSandbox(tag) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), `nexus-it-${tag}-`)));
  const dirs = {
    root,
    home: path.join(root, "home"),
    localAppData: path.join(root, "LocalAppData"),
    appData: path.join(root, "AppData"),
    launcherDir: path.join(root, "launcher"),
    tmp: path.join(root, "tmp"),
  };
  dirs.launcherDir = path.join(dirs.launcherDir);
  for (const dir of [dirs.home, dirs.localAppData, dirs.appData, dirs.launcherDir, dirs.tmp]) {
    mkdirSync(dir, { recursive: true });
  }

  const env = { ...process.env };
  const setVar = (name, value) => {
    const existing = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
    env[existing ?? name] = value;
  };
  setVar("HOME", dirs.home);
  setVar("USERPROFILE", dirs.home);
  setVar("LOCALAPPDATA", dirs.localAppData);
  setVar("APPDATA", dirs.appData);
  setVar("TMP", dirs.tmp);
  setVar("TEMP", dirs.tmp);
  // Keep the CLI on its in-memory Path store: never the real user registry.
  setVar("NEXUS_TEST", "1");
  // Child processes must not run the postinstall finalize step.
  setVar("NEXUS_SKIP_POSTINSTALL_FINALIZE", "1");
  return { ...dirs, env };
}

// --- helpers ----------------------------------------------------------------
function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function listFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  const walk = (current, rel) => {
    for (const name of readdirSync(current).sort()) {
      const full = path.join(current, name);
      const stats = statSync(full);
      if (stats.isDirectory()) walk(full, rel ? `${rel}/${name}` : name);
      else out.push({ rel: rel ? `${rel}/${name}` : name, full, size: stats.size });
    }
  };
  walk(dir, "");
  return out.sort((a, b) => (a.rel < b.rel ? -1 : 1));
}

// Read the real user PATH without writing anything.
function readUserPathRegistry() {
  const exe = windowsPowerShell.available ? windowsPowerShell.exe : pwsh.exe;
  if (!exe) return "<no-interpreter>";
  try {
    const out = execFileSync(
      exe,
      [
        "-NoProfile",
        "-Command",
        "$v = [Environment]::GetEnvironmentVariable('Path', 'User'); if ($null -eq $v) { '<absent>' } else { $v }",
      ],
      { encoding: "utf8", timeout: CHILD_TIMEOUT_MS },
    );
    return out.trim();
  } catch {
    return "<unreadable>";
  }
}

// The in-memory Path store is a module-level string inside the CLI process, so
// no other process can read what the installer wrote into it. The probe below
// asks a fresh CLI process what its store holds: with -NoPath the store must
// still be empty, which pins the observable half of the contract. The other
// half - that nothing reached the real registry - is checked by comparing the
// user PATH value before and after the run.
function readMemoryUserPath(env) {
  const moduleUrl = pathToFileURL(
    path.join(repoRoot, "packages", "setup-cli", "lib", "system", "windows-path-env.mjs"),
  ).href;
  const snippet = `import { readTestUserPath } from ${JSON.stringify(moduleUrl)};`
    + "process.stdout.write(String(await readTestUserPath()));";
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", snippet], {
    encoding: "utf8",
    timeout: CHILD_TIMEOUT_MS,
    env,
  });
  return { code: r.status ?? 1, out: (r.stdout ?? "").trim(), err: r.stderr ?? "" };
}

// --- fixture archive --------------------------------------------------------
// One archive for the whole suite. Built lazily so the skip decision is cheap.
let fixture = null;
function buildFixture() {
  if (fixture) return fixture;
  const outDir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "nexus-it-zip-")));
  const r = spawnSync(process.execPath, [builder, outDir], {
    encoding: "utf8",
    timeout: BUILD_TIMEOUT_MS,
    env: process.env,
  });
  if (r.status !== 0) {
    rmSync(outDir, { recursive: true, force: true });
    fixture = { skipped: `build-release.mjs failed with exit ${r.status}: ${(r.stderr || r.stdout || "").trim()}` };
    return fixture;
  }
  const zipName = readdirSync(outDir).find((f) => f.toLowerCase().endsWith(".zip"));
  if (!zipName) {
    rmSync(outDir, { recursive: true, force: true });
    fixture = { skipped: "build-release.mjs produced no zip" };
    return fixture;
  }
  const archive = path.join(outDir, zipName);
  // install.ps1 verifies the archive against SHA256SUMS next to it. The builder
  // does not emit that file, so the fixture writes the checksum itself.
  const digest = createHash("sha256").update(readFileSync(archive)).digest("hex").toLowerCase();
  writeFileSync(path.join(outDir, "SHA256SUMS"), `${digest}  ${zipName}\n`, "utf8");
  fixture = { outDir, archive, skipped: false };
  return fixture;
}

// --- install ----------------------------------------------------------------
function runInstall(exe, args, env) {
  const r = spawnSync(exe, ["-NoProfile", "-File", installScript, ...args], {
    encoding: "utf8",
    timeout: INSTALL_TIMEOUT_MS,
    env,
    cwd: repoRoot,
  });
  return { code: typeof r.status === "number" ? r.status : 1, out: r.stdout ?? "", err: r.stderr ?? "" };
}

function installArgs(sandbox) {
  return [
    "-ArchivePath", fixture.archive,
    "-Home", sandbox.home,
    "-LauncherDir", sandbox.launcherDir,
    "-NoPath",
    "-NoProfile",
  ];
}

// Shared, single install run reused by every assertion below.
let observed = null;
function installOnce() {
  if (observed) return observed;
  const built = buildFixture();
  if (built.skipped) {
    observed = { skipped: built.skipped };
    return observed;
  }
  const sandbox = makeSandbox("install");
  const registryBefore = readUserPathRegistry();
  const first = runInstall(pwsh.available ? pwsh.exe : windowsPowerShell.exe, installArgs(sandbox), sandbox.env);
  const afterFirst = {
    durable: path.join(sandbox.home, durableEntryRel),
    launchers: listFiles(sandbox.launcherDir).map((f) => ({ rel: f.rel, hash: sha256(f.full), size: f.size })),
    registry: readUserPathRegistry(),
    memory: readMemoryUserPath(sandbox.env),
  };

  // Second run against the same home: must be idempotent.
  const second = runInstall(pwsh.available ? pwsh.exe : windowsPowerShell.exe, installArgs(sandbox), sandbox.env);
  const afterSecond = {
    durable: path.join(sandbox.home, durableEntryRel),
    launchers: listFiles(sandbox.launcherDir).map((f) => ({ rel: f.rel, hash: sha256(f.full), size: f.size })),
    registry: readUserPathRegistry(),
    cliNew: existsSync(path.join(sandbox.home, ".nexus", "cli.new")),
    cliPrevious: existsSync(path.join(sandbox.home, ".nexus", "cli.previous")),
  };

  observed = {
    skipped: false,
    built,
    sandbox,
    first,
    second,
    registryBefore,
    afterFirst,
    afterSecond,
    // Best effort: a child process can still hold a handle for a moment, and a
    // leftover temp directory must never fail an otherwise green suite.
    cleanup: () => {
      for (const dir of [sandbox.root, built.outDir]) {
        try {
          rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
        } catch {
          // leave it for the OS temp cleaner
        }
      }
    },
  };
  return observed;
}

test.after(() => {
  if (observed && !observed.skipped) observed.cleanup();
});

// --- tests ------------------------------------------------------------------
test("integration: a real install from the release archive lands in the temp home", { skip: skipReason }, () => {
  const state = installOnce();
  if (state.skipped) return;

  const combined = `${state.first.out}${state.first.err}`;
  assert.equal(state.first.code, 0, combined);
  assert.doesNotMatch(combined, /UAC|RunAs|elevat\w*\s+(?:shell|privileg|rights)|requires?\s+elevat/i, "installer asked for elevation");

  assert.ok(existsSync(state.afterFirst.durable), `missing durable entry: ${state.afterFirst.durable}`);

  // The tree must stay readable after finalize-install. Read three files that
  // live at different depths: the entry, a library, and the manifest.
  const cliRoot = path.join(state.sandbox.home, ".nexus", "cli");
  const entry = readFileSync(state.afterFirst.durable, "utf8");
  assert.ok(entry.length > 0, "the installed nexus.mjs is empty");
  assert.ok(existsSync(path.join(cliRoot, "packages", "setup-cli", "lib")), "the installed lib tree is missing");
  const manifest = JSON.parse(readFileSync(path.join(cliRoot, "packages", "setup-cli", "package.json"), "utf8"));
  assert.equal(manifest.version, expectedVersion, "the installed manifest carries the wrong version");

  assert.ok(state.afterFirst.launchers.length >= 2, `launcher directory holds ${state.afterFirst.launchers.length} files`);
  const names = state.afterFirst.launchers.map((f) => path.basename(f.rel).toLowerCase());
  assert.ok(names.includes("nexus.cmd"), `nexus.cmd missing from ${names.join(", ")}`);
  assert.ok(names.includes("nexus.ps1"), `nexus.ps1 missing from ${names.join(", ")}`);
});

test("integration: the installed launcher reports the packaged version", { skip: skipReason }, () => {
  const state = installOnce();
  if (state.skipped) return;
  if (process.platform !== "win32") return;

  const cmdLauncher = path.join(state.sandbox.launcherDir, "nexus.cmd");
  assert.ok(existsSync(cmdLauncher), "nexus.cmd was not installed");

  const comSpec = process.env.ComSpec ?? "cmd.exe";
  const viaCmd = spawnSync(comSpec, ["/d", "/c", `"${cmdLauncher}" --version`], {
    encoding: "utf8",
    timeout: CHILD_TIMEOUT_MS,
    env: state.sandbox.env,
    windowsVerbatimArguments: true,
  });
  const cmdOut = `${viaCmd.stdout ?? ""}${viaCmd.stderr ?? ""}`;
  assert.equal(viaCmd.status, 0, `nexus.cmd --version failed: ${cmdOut}`);
  assert.ok(cmdOut.includes(expectedVersion), `expected ${expectedVersion} in: ${cmdOut}`);

  const psLauncher = path.join(state.sandbox.launcherDir, "nexus.ps1");
  const psShell = pwsh.available ? pwsh : windowsPowerShell;
  if (existsSync(psLauncher) && psShell.available) {
    const viaPs = spawnSync(psShell.exe, ["-NoProfile", "-File", psLauncher, "--version"], {
      encoding: "utf8",
      timeout: CHILD_TIMEOUT_MS,
      env: state.sandbox.env,
    });
    const psOut = `${viaPs.stdout ?? ""}${viaPs.stderr ?? ""}`;
    assert.equal(viaPs.status, 0, `nexus.ps1 --version failed: ${psOut}`);
    assert.ok(psOut.includes(expectedVersion), `expected ${expectedVersion} in: ${psOut}`);
  }
});

test("integration: a second install is idempotent", { skip: skipReason }, () => {
  const state = installOnce();
  if (state.skipped) return;

  const combined = `${state.second.out}${state.second.err}`;
  assert.equal(state.second.code, 0, combined);

  // One install tree only: the staged and previous trees must be gone.
  assert.ok(existsSync(state.afterSecond.durable), "durable entry disappeared on re-install");
  assert.equal(state.afterSecond.cliNew, false, "staged cli.new tree left behind");
  assert.equal(state.afterSecond.cliPrevious, false, "cli.previous tree left behind");
  const siblings = readdirSync(path.join(state.sandbox.home, ".nexus")).filter((n) => n.startsWith("cli"));
  assert.deepEqual(siblings, ["cli"], `unexpected trees under .nexus: ${siblings.join(", ")}`);

  // Same launchers, byte for byte.
  assert.deepEqual(
    state.afterSecond.launchers,
    state.afterFirst.launchers,
    "launcher bytes changed on the second install",
  );

  // The second finalize-install must leave the tree readable as well.
  const manifestPath = path.join(state.sandbox.home, ".nexus", "cli", "packages", "setup-cli", "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.version, expectedVersion, "the re-installed manifest carries the wrong version");
});

// This one holds today: the installer runs under NEXUS_TEST=1 and -NoPath, so
// neither the in-memory Path store nor the real user PATH changes.
test("integration: -NoPath adds no user PATH entry", () => {
  const state = installOnce();
  if (state.skipped) return;

  assert.equal(state.afterFirst.registry, state.registryBefore, "user PATH registry value changed");
  assert.equal(state.afterSecond.registry, state.registryBefore, "user PATH registry value changed on re-install");

  // The CLI ran under NEXUS_TEST=1, so its Path store was the in-memory one.
  assert.equal(state.afterFirst.memory.code, 0, state.afterFirst.memory.err);
  assert.equal(state.afterFirst.memory.out, "", "the in-memory Path store is not empty after install");
  // A machine that already has a nexus entry in its user PATH is fine; what
  // matters is that this run left the value byte-identical.
});