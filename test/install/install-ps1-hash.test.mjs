import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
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

// The "verification was skipped" notice is written with PowerShell
// Write-Warning, which lands on stderr. spawnSync captures both streams so
// every assertion below can judge one combined transcript.
let pwshAvailable = false;
try {
  const probe = spawnSync("pwsh", ["-NoProfile", "-Command", "'ok'"], {
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
  });
  pwshAvailable = probe.status === 0;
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
  const res = spawnSync("pwsh", ["-NoProfile", "-File", scriptPath, ...args], {
    encoding: "utf8",
    timeout: 180_000,
    windowsHide: true,
    ...opts,
  });
  return {
    code: typeof res.status === "number" ? res.status : 1,
    out: `${res.stdout ?? ""}${res.stderr ?? ""}`,
  };
}

// A fake Node install that reports v22 to the version probe and exits 0 for
// every other call, plus a placeholder npm-cli.js beside it. This keeps the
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

function fakeNodeEnv(root) {
  const env = { ...process.env };
  setEnv(env, "PATH", `${makeFakeNode(root)};${env.PATH ?? env.Path ?? ""}`);
  return env;
}

// Builds packages\setup-cli\bin\nexus.mjs, zips it, and returns the archive
// path. No SHA256SUMS is written here; each test decides whether to add one.
function makeArchive(root, name = "nexus-test.zip") {
  const pkgRoot = path.join(root, "pkg");
  const binDir = path.join(pkgRoot, "packages", "setup-cli", "bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(path.join(binDir, "nexus.mjs"), "console.log('nexus');\n");
  const archive = path.join(root, name);
  const res = spawnSync(
    "pwsh",
    ["-NoProfile", "-Command", `Compress-Archive -Path '${pkgRoot}\\*' -DestinationPath '${archive}' -Force`],
    { encoding: "utf8", timeout: 120_000, windowsHide: true },
  );
  assert.equal(res.status, 0, `fixture zip failed: ${res.stdout ?? ""}${res.stderr ?? ""}`);
  return archive;
}

function archiveHash(archive) {
  return createHash("sha256").update(readFileSync(archive)).digest("hex");
}

// Only judge entries this installer could create; other processes share TEMP.
function leftoverDownloadDirs() {
  return readdirSync(process.env.TEMP ?? tmpdir()).filter((entry) => entry.startsWith("nexus-install-"));
}

function makeHome(root) {
  const home = path.join(root, "home");
  mkdirSync(home, { recursive: true });
  return home;
}

test("wrong SHA256SUMS exits 1 and leaves the sentinel install untouched", { skip: skipNoPwsh }, () => {
  const root = mkdtempSync(path.join(tmpdir(), "nexus-hash-bad-"));
  try {
    const home = makeHome(root);
    const installRoot = path.join(home, ".nexus", "cli");
    mkdirSync(installRoot, { recursive: true });
    const sentinel = path.join(installRoot, "sentinel.txt");
    writeFileSync(sentinel, "keep-me");
    const launcher = path.join(root, "launcher");

    const archive = makeArchive(root);
    writeFileSync(path.join(root, "SHA256SUMS"), `${"0".repeat(64)}  nexus-test.zip\n`);

    const before = new Set(leftoverDownloadDirs());
    const res = runInstall(
      [
        "-ArchivePath", archive,
        "-Home", home,
        "-LauncherDir", launcher,
        "-NoPath", "-NoProfile",
      ],
      { env: fakeNodeEnv(root) },
    );

    assert.equal(res.code, 1, `expected exit 1, got ${res.code}\n${res.out}`);
    assert.match(res.out, /SHA-256 mismatch/i);

    // The existing install must still work: nothing was extracted or swapped.
    assert.equal(readFileSync(sentinel, "utf8"), "keep-me", "sentinel must be untouched");
    assert.ok(existsSync(installRoot), "the existing install root must survive");
    assert.ok(!existsSync(path.join(installRoot, "packages")), "must not extract on mismatch");
    assert.ok(!existsSync(installRoot + ".new"), "must not leave a staged tree");
    assert.ok(!existsSync(installRoot + ".previous"), "must not leave a backup tree");
    assert.ok(!existsSync(launcher), "launcher directory must not be created");

    // The download directory must be deleted, not left behind.
    for (const entry of leftoverDownloadDirs()) {
      assert.ok(before.has(entry), `leftover download dir: ${entry}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("matching SHA256SUMS installs successfully", { skip: skipNoPwsh }, () => {
  const root = mkdtempSync(path.join(tmpdir(), "nexus-hash-good-"));
  try {
    const home = makeHome(root);
    const installRoot = path.join(home, ".nexus", "cli");
    const launcher = path.join(root, "launcher");

    const archive = makeArchive(root);
    writeFileSync(
      path.join(root, "SHA256SUMS"),
      `${archiveHash(archive)}  nexus-test.zip\n`,
    );

    const before = new Set(leftoverDownloadDirs());
    const res = runInstall(
      [
        "-ArchivePath", archive,
        "-Home", home,
        "-LauncherDir", launcher,
        "-NoPath", "-NoProfile",
      ],
      { env: fakeNodeEnv(root) },
    );

    assert.equal(res.code, 0, `expected exit 0\n${res.out}`);
    assert.match(res.out, /installed\./);
    assert.ok(
      existsSync(path.join(installRoot, "packages", "setup-cli", "bin", "nexus.mjs")),
      "the verified archive must be installed",
    );
    assert.ok(!existsSync(installRoot + ".new"), "the staged tree must be moved, not left");
    for (const entry of leftoverDownloadDirs()) {
      assert.ok(before.has(entry), `leftover download dir: ${entry}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("local archive without SHA256SUMS installs with a skip warning", { skip: skipNoPwsh }, () => {
  const root = mkdtempSync(path.join(tmpdir(), "nexus-hash-nosums-"));
  try {
    const home = makeHome(root);
    const installRoot = path.join(home, ".nexus", "cli");
    const launcher = path.join(root, "launcher");

    const archive = makeArchive(root);
    // M14.R16: an unsigned local build has no sums file beside the archive.
    assert.ok(!existsSync(path.join(root, "SHA256SUMS")), "fixture must have no SHA256SUMS");

    const before = new Set(leftoverDownloadDirs());
    const res = runInstall(
      [
        "-ArchivePath", archive,
        "-Home", home,
        "-LauncherDir", launcher,
        "-NoPath", "-NoProfile",
      ],
      { env: fakeNodeEnv(root) },
    );

    assert.equal(res.code, 0, `expected exit 0\n${res.out}`);
    assert.match(res.out, /SHA-256 verification was SKIPPED/i);
    assert.match(res.out, /no SHA256SUMS beside/i);
    assert.ok(
      existsSync(path.join(installRoot, "packages", "setup-cli", "bin", "nexus.mjs")),
      "the local archive must still install",
    );
    for (const entry of leftoverDownloadDirs()) {
      assert.ok(before.has(entry), `leftover download dir: ${entry}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});