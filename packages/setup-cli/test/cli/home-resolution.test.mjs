import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

/**
 * Command-level home resolution. Each case runs the real CLI in a throwaway
 * current directory so a regression that writes a relative `.nexus` shows up.
 */

const CLI = fileURLToPath(new URL("../../bin/nexus.mjs", import.meta.url));
const IS_WINDOWS = process.platform === "win32";

function runCli(args, { cwd, env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/**
 * A child environment with HOME removed so the test can choose the sources.
 * The per-user Windows/XDG roots are scoped to the same temp home so no case
 * touches the developer's profile.
 */
function childEnv(home, overrides = {}) {
  const env = { ...process.env };
  for (const key of [
    "HOME",
    "FIREWORKS_API_KEY",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_CACHE_HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "SHELL",
    "ZSH_VERSION",
    "BASH_VERSION",
  ]) {
    delete env[key];
  }
  if (home) {
    env.USERPROFILE = home;
    env.APPDATA = path.join(home, "AppData", "Roaming");
    env.LOCALAPPDATA = path.join(home, "AppData", "Local");
    env.XDG_CACHE_HOME = path.join(home, ".cache");
    env.XDG_CONFIG_HOME = path.join(home, ".config");
    env.XDG_DATA_HOME = path.join(home, ".local", "share");
    env.NEXUS_CACHE_DIR = path.join(home, "cache");
  }
  env.NEXUS_TEST = "1";
  env.NEXUS_SECRET_STORE = "memory";
  env.NEXUS_TEST_CLAUDE_KEYCHAIN = "";
  return Object.assign(env, overrides);
}

async function withDirs(prefix, fn) {
  const base = await mkdtemp(path.join(os.tmpdir(), `nexus-${prefix}-`));
  const home = path.join(base, "home");
  const cwd = path.join(base, "cwd");
  await mkdir(home, { recursive: true });
  await mkdir(cwd, { recursive: true });
  try {
    return await fn({ base, home, cwd });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

function parseJson(result) {
  return JSON.parse(result.stdout);
}

test("win32: HOME unset resolves USERPROFILE and leaves no .nexus in cwd", { skip: !IS_WINDOWS }, async () => {
  await withDirs("home-resolution-profile", async ({ home, cwd }) => {
    const result = await runCli(["status", "--json"], { cwd, env: childEnv(home) });
    const json = parseJson(result);
    assert.equal(json.environment.fireconnect.home.toLowerCase(), path.win32.resolve(home).toLowerCase());
    assert.ok(result.code === 0 || result.code === 1, `unexpected exit ${result.code}: ${result.stderr}`);
    assert.deepEqual(await readdir(cwd), [], "the current directory must stay free of .nexus");
  });
});

test("win32: HOME wins over USERPROFILE", { skip: !IS_WINDOWS }, async () => {
  await withDirs("home-resolution-home", async ({ base, home }) => {
    const profile = path.join(base, "profile");
    await mkdir(profile, { recursive: true });
    const env = childEnv(profile);
    env.HOME = home;
    const result = await runCli(["status", "--json"], { cwd: base, env });
    const json = parseJson(result);
    assert.equal(json.environment.fireconnect.home.toLowerCase(), path.win32.resolve(home).toLowerCase());
  });
});

test("win32: an MSYS HOME is normalized (M2.A7)", { skip: !IS_WINDOWS }, async () => {
  await withDirs("home-resolution-msys", async ({ base, home }) => {
    const root = path.parse(home).root;
    if (!/^[A-Za-z]:[\\/]$/.test(root)) {
      return; // UNC temp path: no drive letter to convert.
    }
    const msys = `/${root[0].toLowerCase()}${home.slice(2).replace(/\\/g, "/")}`;
    const env = childEnv(home);
    env.HOME = msys;
    const result = await runCli(["status", "--json"], { cwd: base, env });
    const json = parseJson(result);
    assert.equal(json.environment.fireconnect.home.toLowerCase(), path.win32.resolve(home).toLowerCase());
  });
});

test("--home wins over HOME and USERPROFILE (M2.A9)", { skip: !IS_WINDOWS }, async () => {
  await withDirs("home-resolution-flag", async ({ base, home, cwd }) => {
    const profile = path.join(base, "profile");
    const explicit = path.join(base, "sandbox");
    await mkdir(profile, { recursive: true });
    await mkdir(explicit, { recursive: true });
    const env = childEnv(profile);
    env.HOME = home;
    const result = await runCli(["--home", explicit, "status", "--json"], { cwd, env });
    const json = parseJson(result);
    assert.equal(json.environment.fireconnect.home.toLowerCase(), path.win32.resolve(explicit).toLowerCase());
  });
});

test("a relative --home is rejected before any write (M2.A5)", async () => {
  await withDirs("home-resolution-relative", async ({ home, cwd }) => {
    const env = childEnv(home);
    env.HOME = home;
    const result = await runCli(["--home", ".", "status"], { cwd, env });
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.code, 1);
    assert.match(output, /--home/);
    assert.match(output, /absolute/i);
    assert.deepEqual(await readdir(cwd), [], "a rejected --home must not create .nexus");
  });
});

test("linux: HOME unset keeps the existing error (M2.A6)", { skip: IS_WINDOWS }, async () => {
  await withDirs("home-resolution-linux", async ({ base, home, cwd }) => {
    // USERPROFILE is set to prove the win32 fallback is not used on linux.
    const env = childEnv(home);
    const result = await runCli(["status"], { cwd, env });
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.code, 1);
    assert.match(output, /HOME is not set/);
    assert.deepEqual(await readdir(cwd), [], "no .nexus in cwd after the error");
    assert.deepEqual(await readdir(base).then((entries) => entries.filter((name) => name === ".nexus")), []);
  });
});