// Shared fixtures for the pi-project-trust*.test.mjs suites.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {
  chmod,
  mkdtemp,
  mkdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runHarnessForwardMigrations } from "../../../lib/system/forward-migrations.mjs";
import { runFireconnect, seedOnCommandCatalog, withIsolatedProfileEnv } from "../../helpers.mjs";

export const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../bin/nexus.mjs");
export const TEST_KEY = "fw_test_pi_project_trust_key_12345";
export const AZURE_ENDPOINT = "https://example-resource.services.ai.azure.com/openai/v1";
export const AZURE_KEY = "azure-test-key-1234567890";

export function runIsolatedCliWithoutNexusTest(args, { home, cwd, env = {} }) {
  return new Promise((resolve, reject) => {
    const cacheDir = path.join(home, "cache");
    if (args.includes("on")) {
      const previousCacheDir = process.env.NEXUS_CACHE_DIR;
      process.env.NEXUS_CACHE_DIR = cacheDir;
      try {
        seedOnCommandCatalog(home, args);
      } finally {
        if (previousCacheDir === undefined) delete process.env.NEXUS_CACHE_DIR;
        else process.env.NEXUS_CACHE_DIR = previousCacheDir;
      }
    }
    const childEnv = { ...process.env, ...env };
    delete childEnv.NEXUS_TEST;
    delete childEnv.NEXUS_TEST_PI_VERSION;
    childEnv.HOME = home;
    childEnv.NEXUS_CACHE_DIR = cacheDir;
    childEnv.NEXUS_SECRET_STORE = "memory";
    childEnv.NEXUS_NO_UPDATE_CHECK = "1";
    childEnv.NEXUS_NO_TELEMETRY = "1";
    childEnv.FIREWORKS_API_KEY = env.FIREWORKS_API_KEY ?? "";
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

export async function withTempDir(prefix, fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function createPiPackageFixture(root, { scope = "@earendil-works", version = "1.8.0", label = version } = {}) {
  const base = path.join(root, `pi-fixture-${label.replace(/[^0-9A-Za-z.-]/g, "_")}`);
  const binDir = path.join(base, "bin");
  const pkgDir = process.platform === "win32"
    ? path.join(binDir, "node_modules", scope, "pi-coding-agent")
    : path.join(base, "lib", "node_modules", scope, "pi-coding-agent");
  await mkdir(path.join(pkgDir, "dist"), { recursive: true });
  await mkdir(binDir, { recursive: true });
  await writeFile(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: `${scope}/pi-coding-agent`, version, bin: { pi: "dist/cli.js" } }),
  );
  await writeFile(path.join(pkgDir, "dist", "cli.js"), "#!/bin/sh\nexit 1\n");
  if (process.platform === "win32") {
    await writeFile(
      path.join(binDir, "pi.cmd"),
      `@echo off\r\nnode "%~dp0\\node_modules\\${scope}\\pi-coding-agent\\dist\\cli.js" %*\r\n`,
    );
  } else {
    await chmod(pkgDir, 0o755);
    await chmod(path.join(pkgDir, "package.json"), 0o644);
    await chmod(path.join(pkgDir, "dist", "cli.js"), 0o755);
    await symlink(path.join(pkgDir, "dist", "cli.js"), path.join(binDir, "pi"));
  }
  return binDir;
}

/**
 * The PATH entry every spec ends with: `node` plus a `pi` stub that has no
 * package metadata. Node's own bin directory can hold a developer's real
 * global `pi` (nvm), and when PATH has no `pi` the resolver falls back to
 * system dirs such as /opt/homebrew/bin. The stub ends the search here, so a
 * spec without a fixture Pi sees an unknown version, never the machine's Pi.
 */
export function baseBinDir() {
  const root = mkdtempSync(path.join(os.tmpdir(), "fc-pi-node-"));
  process.once("exit", () => rmSync(root, { recursive: true, force: true }));
  // Pi discovery reads package.json up to six levels above a binary; nest
  // the stub deep enough that the walk never leaves this temp dir.
  const dir = path.join(root, "a", "b", "c", "d", "e", "bin");
  mkdirSync(dir, { recursive: true });
  if (process.platform === "win32") {
    // An unprivileged symlink to node.exe can fail, so node's own dir follows
    // the stub dir instead. Stubs for each extension a PATHEXT may list come
    // first, so a global `pi` next to node.exe is never the one found.
    writeFileSync(path.join(dir, "pi.cmd"), "@exit /b 1\r\n");
    writeFileSync(path.join(dir, "pi.exe"), "");
    writeFileSync(path.join(dir, "pi.bat"), "@exit /b 1\r\n");
    return `${dir}${path.delimiter}${path.dirname(process.execPath)}`;
  }
  symlinkSync(process.execPath, path.join(dir, "node"));
  writeFileSync(path.join(dir, "pi"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  return dir;
}

/**
 * A Pi 1.10.0 install as Pi's own installer lays it out under `home`. By
 * default `~/.local/bin/pi` links to the launcher; with `script`, the launcher
 * in `~/.pi/agent/bin` is the entrypoint itself, which is what the installer
 * does when no user bin directory is on PATH.
 */
export async function createManagedPiInstall(home, { script = false } = {}) {
  const agent = path.join(home, ".pi", "agent");
  const launcher = path.join(agent, "bin", "pi");
  const binDir = script ? path.dirname(launcher) : path.join(home, ".local", "bin");
  const bin = path.join(binDir, "pi");
  const install = path.join(agent, "install");
  const pointer = path.join(install, "current-version");
  const manifest = path.join(install, "managed-install.json");
  const release = path.join(install, "releases", "1.10.0");
  const pkgDir = path.join(release, "node_modules", "@earendil-works", "pi-coding-agent");
  const releaseBin = path.join(release, "node_modules", ".bin", "pi");
  const executable = path.join(pkgDir, "dist", "cli.js");
  for (const dir of [binDir, path.dirname(launcher), path.dirname(executable), path.dirname(releaseBin)]) {
    await mkdir(dir, { recursive: true, mode: 0o755 });
  }
  const launcherSource = [
    "#!/bin/sh",
    "case \"$0\" in",
    "  */*) pi_launcher=\"$0\" ;;",
    "  *) pi_launcher=$(command -v \"$0\") || exit 127 ;;",
    "esac",
    "while [ -L \"$pi_launcher\" ]; do",
    "  pi_link=$(readlink \"$pi_launcher\") || exit 1",
    "  case \"$pi_link\" in",
    "    /*) pi_launcher=\"$pi_link\" ;;",
    "    *) pi_launcher=${pi_launcher%/*}/$pi_link ;;",
    "  esac",
    "done",
    "pi_bin_dir=${pi_launcher%/*}",
    "pi_agent_dir=${pi_bin_dir%/*}",
    "pi_current_file=$pi_agent_dir/install/current-version",
    "if ! IFS= read -r pi_current_version < \"$pi_current_file\"; then",
    "  printf 'Could not read managed Pi version from %s.\\n' \"$pi_current_file\" >&2",
    "  exit 1",
    "fi",
    "case \"$pi_current_version\" in",
    "  \"\"|.|..|*[!0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz._+-]*)",
    "    printf 'Managed Pi version file is invalid: %s\\n' \"$pi_current_file\" >&2",
    "    exit 1",
    "    ;;",
    "esac",
    "pi_release_dir=$pi_agent_dir/install/releases/$pi_current_version",
    "pi_release_bin=$pi_release_dir/node_modules/.bin/pi",
    "if [ ! -x \"$pi_release_bin\" ]; then",
    "  printf 'Managed Pi executable is missing: %s\\n' \"$pi_release_bin\" >&2",
    "  exit 1",
    "fi",
    "PI_MANAGED_INSTALL_ROOT=$pi_agent_dir/install",
    "export PI_MANAGED_INSTALL_ROOT",
    "exec \"$pi_release_bin\" \"$@\"",
    "",
  ].join("\n");
  await writeFile(launcher, launcherSource, { mode: 0o755 });
  await writeFile(executable, "#!/bin/sh\nexit 91\n", { mode: 0o755 });
  if (!script) await symlink(path.relative(binDir, launcher), bin);
  await symlink(path.relative(path.dirname(releaseBin), executable), releaseBin);
  await writeFile(path.join(release, "package.json"), JSON.stringify({ private: true }));
  await writeFile(path.join(pkgDir, "package.json"), JSON.stringify({
    name: "@earendil-works/pi-coding-agent", version: "1.10.0", bin: { pi: "dist/cli.js" },
  }), { mode: 0o644 });
  // The marker as Pi 1.10.0's install.sh writes it.
  const metadata = {
    kind: "pi-managed-install",
    schemaVersion: 1,
    layout: "releases-v1",
    entrypoint: { type: script ? "script" : "symlink", path: bin },
  };
  await writeFile(manifest, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o644 });
  await writeFile(pointer, "1.10.0\n", { mode: 0o644 });
  return { binDir, bin, agent, launcher, launcherSource, pointer, manifest, metadata, release, pkgDir, releaseBin };
}

export const BASE_BIN_DIR = baseBinDir();

export function pathWithFixture(binDir) {
  return binDir ? `${binDir}${path.delimiter}${BASE_BIN_DIR}` : BASE_BIN_DIR;
}

export function runIsolatedForwardMigrations(home, binDir) {
  const env = {
    PATH: pathWithFixture(binDir),
    XDG_CONFIG_DIRS: path.join(home, ".config"),
    XDG_DATA_DIRS: path.join(home, ".local", "share"),
    XDG_RUNTIME_DIR: path.join(home, ".run"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    NEXUS_CACHE_DIR: path.join(home, ".cache", "nexus"),
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    CODEX_HOME: path.join(home, ".codex"),
    COPILOT_HOME: path.join(home, ".copilot"),
    COPILOT_PROVIDERS_CONFIG: path.join(home, ".copilot", "providers.json"),
    HERMES_HOME: path.join(home, ".hermes"),
  };
  return withIsolatedProfileEnv(home, async () => {
    const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    try {
      return await runHarnessForwardMigrations(home);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
}

export async function loginHome(home, keyEnv = {}) {
  const server = createServer((req, res) => {
    if (req.url === "/verifyApiKey") {
      res.writeHead(200, {
        "x-fireworks-developer-email": "test@example.com",
        "x-fireworks-account-id": "acct-test",
      });
    } else {
      res.writeHead(404);
    }
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const gateway = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await runFireconnect(["login", "--api-key", TEST_KEY], {
      HOME: home,
      NEXUS_GATEWAY_URL: gateway,
      NEXUS_GATEWAY_GRPC_WEB_URL: `${gateway}/web/gateway.Gateway`,
      ...keyEnv,
    });
    assert.equal(res.code, 0, res.stderr || res.stdout);
  } finally {
    server.close();
  }
}
