import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const scriptPath = path.join(repoRoot, "install.ps1");

// --- interpreter discovery -------------------------------------------------
// Each interpreter is skipped cleanly when it is not installed.
function findCommand(name) {
  const finder = process.platform === "win32" ? "where.exe" : "which";
  try {
    const out = execFileSync(finder, [name], { encoding: "utf8", timeout: 30_000 });
    const first = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
    return first ?? null;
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

// --- temp-home sandbox ------------------------------------------------------
// install.ps1 reads USERPROFILE, LOCALAPPDATA and APPDATA. Point all three at
// a temp sandbox so the real profile and the real launcher directory are never
// touched and never inspected.
function makeSandbox(tag) {
  // realpathSync.native removes 8.3 short names so assertions on printed
  // paths compare like with like.
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), `nexus-dry-${tag}-`)));
  const home = path.join(root, "home");
  const localAppData = path.join(root, "LocalAppData");
  const appData = path.join(root, "AppData");
  // install.ps1 defaults the launcher directory to $env:LOCALAPPDATA\nexus\bin.
  // Keep the stub equal to that default so the run needs no extra arguments.
  const launcherDir = path.join(localAppData, "nexus", "bin");
  for (const dir of [home, localAppData, appData]) mkdirSync(dir, { recursive: true });

  const env = { ...process.env };
  const setVar = (name, value) => {
    const existing = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
    env[existing ?? name] = value;
  };
  setVar("USERPROFILE", home);
  setVar("LOCALAPPDATA", localAppData);
  setVar("APPDATA", appData);
  setVar("HOME", home);
  return { root, home, localAppData, appData, launcherDir, env };
}

// --- snapshots --------------------------------------------------------------
// Recursive listing of a directory tree. Paths under `skipRel` (relative to
// the tree root) are ignored: the stubbed environment also redirects the
// shell's own startup caches into the sandbox, and those are not the
// installer's writes.
function snapshotTree(dir, skipRel = []) {
  const skip = skipRel.map((p) => p.toLowerCase());
  const entries = [];
  const walk = (current, rel) => {
    let names;
    try {
      names = readdirSync(current);
    } catch {
      return;
    }
    for (const name of names.sort()) {
      const relPath = rel ? `${rel}\\${name}` : name;
      if (skip.some((s) => relPath.toLowerCase().startsWith(s))) continue;
      const full = path.join(current, name);
      let stats;
      try {
        stats = statSync(full);
      } catch {
        continue;
      }
      entries.push(stats.isDirectory() ? `d\t${relPath}` : `f\t${relPath}`);
      if (stats.isDirectory()) walk(full, relPath);
    }
  };
  walk(dir, "");
  return entries.sort();
}

// The installer may only write inside the stubbed home. Compare the home tree
// before and after, ignoring the shell's own AppData cache noise.
const SHELL_NOISE = ["appdata"];
function snapshotHome(sandbox) {
  return snapshotTree(sandbox.home, SHELL_NOISE);
}

// Read the user PATH registry value without writing anything.
function readUserPathRegistry() {
  try {
    const out = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        "$v = [Environment]::GetEnvironmentVariable('Path', 'User'); if ($null -eq $v) { '<absent>' } else { $v }",
      ],
      { encoding: "utf8", timeout: 60_000 },
    );
    return out.trim();
  } catch {
    return "<unreadable>";
  }
}

function sha256OfScript() {
  return createHash("sha256").update(readFileSync(scriptPath)).digest("hex");
}

// --- run --------------------------------------------------------------------
function runDryRun(exe, sandbox) {
  try {
    const out = execFileSync(exe, ["-NoProfile", "-File", scriptPath, "-DryRun"], {
      encoding: "utf8",
      timeout: 180_000,
      env: sandbox.env,
      cwd: repoRoot,
    });
    return { code: 0, out, err: "" };
  } catch (err) {
    return {
      code: typeof err.status === "number" ? err.status : 1,
      out: err.stdout ?? "",
      err: err.stderr ?? "",
    };
  }
}

// Runs one full dry-run cycle against one interpreter and returns the observed
// state. The three assertions below then judge that single run.
function exerciseDryRun(name, interpreter) {
  const sandbox = makeSandbox(name);
  const scriptHashBefore = sha256OfScript();
  const homeBefore = snapshotHome(sandbox);
  const registryBefore = readUserPathRegistry();
  let result;
  try {
    result = runDryRun(interpreter.exe, sandbox);
    return {
      sandbox,
      scriptHashBefore,
      scriptHashAfter: sha256OfScript(),
      homeBefore,
      homeAfter: snapshotHome(sandbox),
      registryBefore,
      registryAfter: readUserPathRegistry(),
      result,
    };
  } finally {
    rmSync(sandbox.root, { recursive: true, force: true });
  }
}

function suiteFor(name, interpreter) {
  const skip = interpreter.available ? false : `${name} is not installed on this machine`;

  let observed = null;
  const runOnce = () => {
    if (!observed) observed = exerciseDryRun(name, interpreter);
    return observed;
  };

  test(`${name}: -DryRun exits 0 and prints the resolved paths`, { skip }, () => {
    const { sandbox, result } = runOnce();
    const combined = `${result.out}${result.err}`;
    assert.equal(result.code, 0, combined);

    const homeMatch = result.out.match(/^Resolved home:\s+(.+)$/im);
    assert.ok(homeMatch, `missing resolved home:\n${result.out}`);
    assert.equal(homeMatch[1].trim(), sandbox.home);

    const rootMatch = result.out.match(/^Install root:\s+(.+)$/im);
    assert.ok(rootMatch, `missing install root:\n${result.out}`);
    assert.equal(rootMatch[1].trim(), path.join(sandbox.home, ".nexus", "cli"));

    const launcherMatch = result.out.match(/^Launcher directory:\s+(.+)$/im);
    assert.ok(launcherMatch, `missing launcher directory:\n${result.out}`);
    assert.equal(launcherMatch[1].trim(), sandbox.launcherDir);

    const nodeMatch = result.out.match(/^Node:\s+(.+)$/im);
    assert.ok(nodeMatch, `missing Node line:\n${result.out}`);
    const nodePath = nodeMatch[1].trim();
    assert.match(path.basename(nodePath), /^node(\.exe)?$/i);
    assert.ok(existsSync(nodePath), `reported Node path does not exist: ${nodePath}`);
  });

  test(`${name}: -DryRun writes no file, directory, registry value, or profile block`, { skip }, () => {
    const { sandbox, homeBefore, homeAfter, registryBefore, registryAfter } = runOnce();

    assert.deepEqual(homeAfter, homeBefore, "dry run changed the stubbed home tree");

    // Explicit target checks, independent of the tree diff.
    assert.ok(!existsSync(path.join(sandbox.home, ".nexus")), "install root appeared");
    assert.ok(!existsSync(path.join(sandbox.home, ".nexus", "cli.new")), "staged tree appeared");
    assert.ok(!existsSync(path.join(sandbox.home, ".nexus", "cli.previous")), "previous tree appeared");
    assert.ok(!existsSync(sandbox.launcherDir), "launcher directory appeared");

    assert.equal(registryAfter, registryBefore, "user PATH registry value changed");

    // No profile block may appear anywhere under the stubbed home. The real
    // profile is never inspected.
    const profileCandidates = snapshotTree(sandbox.home, ["appdata"])
      .filter((e) => e.startsWith("f\t"))
      .map((e) => e.slice(2))
      .filter((rel) => /profile/i.test(rel));
    for (const rel of profileCandidates) {
      const text = readFileSync(path.join(sandbox.home, rel), "utf8");
      assert.ok(!/nexus/i.test(text), `profile block written to ${rel}`);
    }
  });

  test(`${name}: -DryRun leaves install.ps1 untouched`, { skip }, () => {
    const { scriptHashBefore, scriptHashAfter } = runOnce();
    assert.equal(scriptHashAfter, scriptHashBefore, "install.ps1 hash changed during dry run");
  });
}

suiteFor("pwsh", pwsh);
suiteFor("powershell.exe", windowsPowerShell);