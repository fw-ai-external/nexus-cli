import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const scriptPath = path.join(repoRoot, "install.ps1");

let pwshAvailable = false;
try {
  execFileSync("pwsh", ["-NoProfile", "-Command", "'ok'"], { encoding: "utf8", timeout: 60_000 });
  pwshAvailable = true;
} catch {
  pwshAvailable = false;
}
const skipNoPwsh = pwshAvailable ? false : "pwsh is not installed on this machine";

function setEnv(env, name, value) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase()) ?? name;
  env[key] = value;
  return env;
}

function runInstall(args, opts = {}) {
  try {
    const out = execFileSync("pwsh", ["-NoProfile", "-File", scriptPath, ...args], {
      encoding: "utf8",
      timeout: 120_000,
      ...opts,
    });
    return { code: 0, out };
  } catch (err) {
    return {
      code: typeof err.status === "number" ? err.status : 1,
      out: `${err.stdout ?? ""}${err.stderr ?? ""}`,
    };
  }
}

test("fake node with major < 22 fails clearly with non-zero exit", { skip: skipNoPwsh }, () => {
  const fakeDir = mkdtempSync(path.join(tmpdir(), "nexus-fake-node-"));
  try {
    writeFileSync(path.join(fakeDir, "node.cmd"), "@echo off\r\necho 20.11.0\r\n", "ascii");
    const env = { ...process.env };
    setEnv(env, "PATH", `${fakeDir};${env.PATH ?? env.Path ?? ""}`);
    const res = runInstall(["-DryRun", "-NoPath", "-NoProfile"], { env });
    assert.notEqual(res.code, 0);
    assert.match(res.out, /Node\.js 22 or newer is required/);
  } finally {
    rmSync(fakeDir, { recursive: true, force: true });
  }
});

test("empty LOCALAPPDATA, USERPROFILE, or APPDATA stops preflight", { skip: skipNoPwsh }, () => {
  const root = mkdtempSync(path.join(tmpdir(), "nexus-emptyenv-"));
  try {
    for (const name of ["LOCALAPPDATA", "USERPROFILE", "APPDATA"]) {
      const env = { ...process.env };
      setEnv(env, name, "");
      const res = runInstall(
        ["-DryRun", "-NoPath", "-NoProfile", "-LauncherDir", path.join(root, "launcher")],
        { env },
      );
      assert.notEqual(res.code, 0, `${name} empty must fail`);
      assert.match(res.out, /must not be empty/i);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("install root >= 260 chars reports LongPathsEnabled; -AllowLongPath continues", { skip: skipNoPwsh }, () => {
  const base = mkdtempSync(path.join(tmpdir(), "nexus-longpath-"));
  try {
    let deep = base;
    for (let i = 0; i < 6; i += 1) {
      deep = path.join(deep, `longpath-segment-${"0".repeat(40)}-${i}`);
    }
    const installRoot = path.join(deep, ".nexus", "cli");
    assert.ok(installRoot.length >= 260, `test setup: install root must be >= 260 chars, got ${installRoot.length}`);

    const strict = runInstall(["-DryRun", "-NoPath", "-NoProfile", "-Home", deep]);
    assert.notEqual(strict.code, 0);
    assert.match(strict.out, /LongPathsEnabled/);
    assert.match(strict.out, /260/);

    const relaxed = runInstall(["-DryRun", "-NoPath", "-NoProfile", "-AllowLongPath", "-Home", deep]);
    assert.equal(relaxed.code, 0, relaxed.out);
    assert.match(relaxed.out, /Planned commands/);
    assert.ok(!existsSync(installRoot), "-AllowLongPath -DryRun must still write nothing");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("wrong SHA256SUMS line exits 1 and leaves the sentinel install untouched", { skip: skipNoPwsh }, () => {
  const root = mkdtempSync(path.join(tmpdir(), "nexus-badsha-"));
  try {
    const home = path.join(root, "home");
    mkdirSync(home, { recursive: true });
    const installRoot = path.join(home, ".nexus", "cli");
    mkdirSync(installRoot, { recursive: true });
    const sentinel = path.join(installRoot, "sentinel.txt");
    writeFileSync(sentinel, "keep-me");
    const launcher = path.join(root, "launcher");

    // Build a fixture archive with packages\setup-cli\bin\nexus.mjs inside.
    const pkgRoot = path.join(root, "pkg");
    const binDir = path.join(pkgRoot, "packages", "setup-cli", "bin");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(path.join(binDir, "nexus.mjs"), "console.log('nexus');\n");
    const archive = path.join(root, "nexus-test.zip");
    execFileSync(
      "pwsh",
      ["-NoProfile", "-Command", `Compress-Archive -Path '${pkgRoot}\\*' -DestinationPath '${archive}' -Force`],
      { encoding: "utf8", timeout: 120_000 },
    );
    writeFileSync(
      path.join(root, "SHA256SUMS"),
      `${"0".repeat(64)}  nexus-test.zip\n`,
    );

    const tempBefore = new Set(readdirSync(process.env.TEMP ?? tmpdir()));
    const res = runInstall([
      "-ArchivePath", archive,
      "-Home", home,
      "-LauncherDir", launcher,
      "-NoPath", "-NoProfile",
    ]);
    assert.equal(res.code, 1);
    assert.match(res.out, /SHA-256 mismatch/i);

    assert.equal(readFileSync(sentinel, "utf8"), "keep-me", "sentinel must be untouched");
    assert.ok(!existsSync(path.join(installRoot, "packages")), "must not extract on mismatch");
    assert.ok(!existsSync(installRoot + ".new"), "must not leave a staged tree");
    assert.ok(!existsSync(launcher), "launcher directory must not be created");
    for (const entry of readdirSync(process.env.TEMP ?? tmpdir())) {
      // Only judge entries this installer could create; other processes share TEMP.
      if (!entry.startsWith("nexus-install-")) continue;
      assert.ok(tempBefore.has(entry), `leftover download dir: ${entry}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Creates a fake Node install that reports v22 to the version probe and exits 0
// for every other call, plus a placeholder npm-cli.js beside it. This keeps the
// dependency-install step hermetic: no real npm run during tests.
function makeFakeNode(root) {
  const fakeDir = path.join(root, "fake-node");
  mkdirSync(path.join(fakeDir, "node_modules", "npm", "bin"), { recursive: true });
  writeFileSync(
    path.join(fakeDir, "node.cmd"),
    '@echo off\r\nif "%~1"=="-p" (echo 22.1.0) else (exit /b 0)\r\n',
    "ascii",
  );
  writeFileSync(path.join(fakeDir, "node_modules", "npm", "bin", "npm-cli.js"), "// fake npm\n");
  return fakeDir;
}

function makeArchiveFixture(root, name = "nexus-test.zip") {
  const pkgRoot = path.join(root, "pkg");
  const binDir = path.join(pkgRoot, "packages", "setup-cli", "bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(path.join(binDir, "nexus.mjs"), "console.log('nexus');\n");
  const archive = path.join(root, name);
  execFileSync(
    "pwsh",
    ["-NoProfile", "-Command", `Compress-Archive -Path '${pkgRoot}\\*' -DestinationPath '${archive}' -Force`],
    { encoding: "utf8", timeout: 120_000 },
  );
  const hash = createHash("sha256").update(readFileSync(archive)).digest("hex");
  writeFileSync(path.join(root, "SHA256SUMS"), `${hash}  ${name}\n`);
  return archive;
}

test("swap failure restores the previous install tree", { skip: skipNoPwsh }, () => {
  const root = mkdtempSync(path.join(tmpdir(), "nexus-rollback-"));
  try {
    const home = path.join(root, "home");
    const installRoot = path.join(home, ".nexus", "cli");
    mkdirSync(installRoot, { recursive: true });
    writeFileSync(path.join(installRoot, "sentinel.txt"), "keep-me");
    const launcher = path.join(root, "launcher");
    const archive = makeArchiveFixture(root);
    const fakeDir = makeFakeNode(root);

    const env = { ...process.env };
    setEnv(env, "PATH", `${fakeDir};${env.PATH ?? env.Path ?? ""}`);
    env.NEXUS_TEST_FAIL_SWAP_AFTER_BACKUP = "1";
    const res = runInstall([
      "-ArchivePath", archive,
      "-Home", home,
      "-LauncherDir", launcher,
      "-NoPath", "-NoProfile",
    ], { env });

    assert.notEqual(res.code, 0, "swap failure must exit non-zero");
    assert.match(res.out, /Simulated swap failure/);
    assert.equal(
      readFileSync(path.join(installRoot, "sentinel.txt"), "utf8"),
      "keep-me",
      "the previous tree must be restored after a swap failure",
    );
    assert.ok(!existsSync(installRoot + ".previous"), ".previous must be removed after rollback");
    assert.ok(!existsSync(installRoot + ".new"), "the staged tree must be cleaned up");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("-DryRun with -ArchivePath prints the plan and writes nothing", { skip: skipNoPwsh }, () => {
  const root = mkdtempSync(path.join(tmpdir(), "nexus-dryrun-archive-"));
  try {
    const home = path.join(root, "home");
    mkdirSync(home, { recursive: true });
    const launcher = path.join(root, "launcher");
    const archive = makeArchiveFixture(root);
    const fakeDir = makeFakeNode(root);

    const env = { ...process.env };
    setEnv(env, "PATH", `${fakeDir};${env.PATH ?? env.Path ?? ""}`);
    const tempBefore = new Set(readdirSync(process.env.TEMP ?? tmpdir()));
    const res = runInstall([
      "-DryRun",
      "-ArchivePath", archive,
      "-Home", home,
      "-LauncherDir", launcher,
      "-NoPath", "-NoProfile",
    ], { env });

    assert.equal(res.code, 0, res.out);
    assert.match(res.out, /Planned commands/);
    assert.match(res.out, /npm-cli\.js/);
    assert.match(res.out, /install --omit=dev --no-fund --no-audit --ignore-scripts/);
    assert.match(res.out, /\.previous/);
    assert.ok(!existsSync(path.join(home, ".nexus")), "DryRun must not create the install root");
    assert.ok(!existsSync(path.join(home, ".nexus", "cli.new")), "DryRun must not stage a tree");
    assert.ok(!existsSync(launcher), "DryRun must not create the launcher directory");
    for (const entry of readdirSync(process.env.TEMP ?? tmpdir())) {
      // Only judge entries this installer could create; other processes share TEMP.
      if (!entry.startsWith("nexus-install-")) continue;
      assert.ok(tempBefore.has(entry), `leftover temp entry: ${entry}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});