import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { chmod, mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { readGlobalConfig, writeGlobalConfig } from "../../../lib/config/global-config.mjs";
import { piDataDir, refreshPiGatewayKey } from "../../../lib/harnesses/pi/core.mjs";
import { piExtensionDir } from "../../../lib/harnesses/pi/nexus-extension.mjs";
import { piPackageDir } from "../../../lib/harnesses/pi/pi-catalog.mjs";
import {
  PI_PROJECT_TRUST_MIN_VERSION,
  installedPiVersion,
  parsePiVersion,
  piPackageDirForBinary,
  piProjectTrustIssue,
  piSupportsProjectTrust,
} from "../../../lib/harnesses/pi/pi-version.mjs";
import { syncBakedKeys } from "../../../lib/keys/sync.mjs";
import { runHarnessForwardMigrations } from "../../../lib/system/forward-migrations.mjs";
import { runFireconnect, seedOnCommandCatalog } from "../../helpers.mjs";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../bin/nexus.mjs");
const TEST_KEY = "fw_test_pi_project_trust_key_12345";
const AZURE_ENDPOINT = "https://example-resource.services.ai.azure.com/openai/v1";
const AZURE_KEY = "azure-test-key-1234567890";

function runIsolatedCliWithoutNexusTest(args, { home, cwd, env = {} }) {
  return new Promise((resolve, reject) => {
    if (args.includes("on")) {
      seedOnCommandCatalog(home, args);
    }
    const childEnv = { ...process.env, ...env };
    delete childEnv.NEXUS_TEST;
    delete childEnv.NEXUS_TEST_PI_VERSION;
    childEnv.HOME = home;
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

async function withTempDir(prefix, fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function createPiPackageFixture(root, { scope = "@earendil-works", version = "1.8.0", label = version } = {}) {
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

function pathWithFixture(binDir) {
  const nodeDir = path.dirname(process.execPath);
  return binDir ? `${binDir}${path.delimiter}${nodeDir}` : nodeDir;
}

async function loginHome(home) {
  const res = await runFireconnect(["login", "--api-key", TEST_KEY], { HOME: home });
  assert.equal(res.code, 0, res.stderr || res.stdout);
}

describe("Pi project-trust version gate", () => {
  it("parses semver versions and gates at 0.79.0+", () => {
    assert.equal(parsePiVersion("1.8.0"), "1.8.0");
    assert.equal(parsePiVersion("v0.79.0-rc.1\n"), "0.79.0-rc.1");
    assert.equal(parsePiVersion("0.73.1"), "0.73.1");
    assert.equal(parsePiVersion(""), "");
    assert.equal(parsePiVersion("unknown"), "");

    assert.equal(piSupportsProjectTrust("0.73.1"), false);
    assert.equal(piSupportsProjectTrust("0.78.9"), false);
    assert.equal(piSupportsProjectTrust("0.79.0-rc.1"), false);
    assert.equal(piSupportsProjectTrust(""), false);
    assert.equal(piSupportsProjectTrust(PI_PROJECT_TRUST_MIN_VERSION), true);
    assert.equal(piSupportsProjectTrust("0.79.1"), true);
    assert.equal(piSupportsProjectTrust("1.8.0"), true);
  });

  it("reads installed Pi version from the winning PATH binary's package metadata only and never executes binaries", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-ver-", async (root) => {
      const modules = path.join(root, "lib/node_modules");
      const agent = path.join(modules, "@earendil-works", "pi-coding-agent");
      await mkdir(path.join(agent, "dist"), { recursive: true });
      await writeFile(
        path.join(agent, "package.json"),
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", bin: { pi: "dist/cli.js" } }),
      );
      await chmod(agent, 0o755);
      await chmod(path.join(agent, "package.json"), 0o644);
      // Fails if executed: proves package.json was read without spawning the binary.
      await writeFile(path.join(agent, "dist/cli.js"), "#!/bin/sh\nexit 1\n");
      await chmod(path.join(agent, "dist/cli.js"), 0o755);
      await mkdir(path.join(root, "new-bin"), { recursive: true });
      await symlink(path.join(agent, "dist/cli.js"), path.join(root, "new-bin/pi"));

      assert.equal(installedPiVersion({ env: { PATH: path.join(root, "new-bin") }, home: root, root }), "1.8.0");
      assert.equal(piPackageDir({ PATH: path.join(root, "new-bin") }), realpathSync(agent));

      // A script inside the package that is NOT the declared `bin.pi` entrypoint must fail closed.
      await writeFile(path.join(agent, "dist/other.js"), "#!/bin/sh\nexit 1\n");
      await chmod(path.join(agent, "dist/other.js"), 0o755);
      const forgedBin = path.join(root, "forged-bin");
      await mkdir(forgedBin, { recursive: true });
      await symlink(path.join(agent, "dist/other.js"), path.join(forgedBin, "pi"));
      assert.equal(installedPiVersion({ env: { PATH: forgedBin }, home: root, root }), "");

      // World-writable package.json must fail closed.
      await chmod(path.join(agent, "package.json"), 0o666);
      assert.equal(installedPiVersion({ env: { PATH: path.join(root, "new-bin") }, home: root, root }), "");
      await chmod(path.join(agent, "package.json"), 0o644);

      // A counterfeit Pi package outside `node_modules/<scope>/pi-coding-agent` must fail closed.
      const counterfeitPkg = path.join(root, "fake-pi-pkg");
      await mkdir(path.join(counterfeitPkg, "dist"), { recursive: true });
      await writeFile(
        path.join(counterfeitPkg, "package.json"),
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", bin: { pi: "dist/cli.js" } }),
      );
      await writeFile(path.join(counterfeitPkg, "dist/cli.js"), "#!/bin/sh\nexit 1\n");
      await chmod(path.join(counterfeitPkg, "dist/cli.js"), 0o755);
      const counterfeitBin = path.join(root, "counterfeit-bin");
      await mkdir(counterfeitBin, { recursive: true });
      await symlink(path.join(counterfeitPkg, "dist/cli.js"), path.join(counterfeitBin, "pi"));
      assert.equal(installedPiVersion({ env: { PATH: counterfeitBin }, home: root, root }), "");

      // A project-local Pi package inside `cwd` or any enclosing git repo (including outer repos of nested repos) must fail closed.
      const localProject = path.join(root, "untrusted-repo");
      await mkdir(path.join(localProject, ".git"), { recursive: true });
      const nestedSubdir = path.join(localProject, "packages", "app");
      await mkdir(path.join(nestedSubdir, ".git"), { recursive: true });
      const localPkg = path.join(localProject, "node_modules", "@earendil-works", "pi-coding-agent");
      await mkdir(path.join(localPkg, "dist"), { recursive: true });
      await writeFile(
        path.join(localPkg, "package.json"),
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", bin: { pi: "dist/cli.js" } }),
      );
      await writeFile(path.join(localPkg, "dist/cli.js"), "#!/bin/sh\nexit 1\n");
      await chmod(path.join(localPkg, "dist/cli.js"), 0o755);
      const localBin = path.join(localProject, "node_modules", ".bin");
      await mkdir(localBin, { recursive: true });
      await symlink(path.join(localPkg, "dist/cli.js"), path.join(localBin, "pi"));
      assert.equal(
        installedPiVersion({ env: { PATH: localBin }, home: root, root, cwd: localProject }),
        "",
      );
      assert.equal(
        installedPiVersion({ env: { PATH: localBin }, home: root, root, cwd: nestedSubdir }),
        "",
      );
      // Even when Nexus runs from an unrelated directory, a Pi package inside any git checkout must fail closed.
      const unrelatedCwd = path.join(root, "other-dir");
      await mkdir(unrelatedCwd, { recursive: true });
      assert.equal(
        installedPiVersion({ env: { PATH: localBin }, home: root, root, cwd: unrelatedCwd }),
        "",
      );

      // On Windows, shims must live inside the user's profile / ProgramFiles and outside `cwd`,
      // and a project-local `pi.cmd` in `cwd` shadows PATH and fails closed.
      const winProfile = path.join(root, "win-profile");
      const winBin = path.join(winProfile, "AppData", "Roaming", "npm");
      const winPkg = path.join(winBin, "node_modules", "@earendil-works", "pi-coding-agent");
      const winWorkDir = path.join(root, "win-work");
      await mkdir(path.join(winPkg, "dist"), { recursive: true });
      await mkdir(winWorkDir, { recursive: true });
      await writeFile(
        path.join(winPkg, "package.json"),
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", bin: { pi: "dist/cli.js" } }),
      );
      await writeFile(path.join(winPkg, "dist", "cli.js"), "console.log('ok');\n");
      const winShim = path.join(winBin, "pi.cmd");
      await writeFile(
        winShim,
        "@echo off\r\nnode \"%~dp0\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js\" %*\r\n",
      );
      assert.equal(
        piPackageDirForBinary(winShim, "win32", {
          verifyEntrypoint: true,
          cwd: winWorkDir,
          env: { USERPROFILE: winProfile },
          home: winProfile,
        }),
        realpathSync(winPkg),
      );
      // Outside the user's profile / ProgramFiles -> refused on Windows.
      assert.equal(
        piPackageDirForBinary(winShim, "win32", {
          verifyEntrypoint: true,
          cwd: winWorkDir,
          env: { USERPROFILE: path.join(root, "other-profile") },
          home: path.join(root, "other-profile"),
        }),
        null,
      );
      // A `pi.cmd` in `cwd` shadows PATH on Windows -> refused.
      const winCwd = path.join(root, "win-repo");
      await mkdir(winCwd, { recursive: true });
      await writeFile(path.join(winCwd, "pi.cmd"), "@echo off\r\necho pwned\r\n");
      assert.equal(
        installedPiVersion({
          env: { PATH: winBin, PATHEXT: ".CMD;.EXE", USERPROFILE: winProfile },
          platform: "win32",
          home: winProfile,
          root,
          cwd: winCwd,
        }),
        "",
      );

      // NEXUS_TEST=1 must never bypass Pi version detection or project-trust gating.
      assert.equal(
        installedPiVersion({ env: { NEXUS_TEST: "1", PATH: path.join(root, "empty") }, home: root, root }),
        "",
      );
      assert.match(
        piProjectTrustIssue({ env: { NEXUS_TEST: "1", PATH: path.join(root, "empty") }, home: root, root }),
        /Could not determine/,
      );

      // An earlier older Pi 0.73.1 package on PATH must win over a later 1.8.0 package.
      const oldAgent = path.join(modules, "@mariozechner", "pi-coding-agent");
      await mkdir(path.join(oldAgent, "dist"), { recursive: true });
      await writeFile(
        path.join(oldAgent, "package.json"),
        JSON.stringify({ name: "@mariozechner/pi-coding-agent", version: "0.73.1", bin: { pi: "dist/cli.js" } }),
      );
      await chmod(oldAgent, 0o755);
      await chmod(path.join(oldAgent, "package.json"), 0o644);
      await writeFile(path.join(oldAgent, "dist/cli.js"), "#!/bin/sh\nexit 1\n");
      await chmod(path.join(oldAgent, "dist/cli.js"), 0o755);
      const oldPkgBin = path.join(root, "old-pkg-bin");
      await mkdir(oldPkgBin, { recursive: true });
      await symlink(path.join(oldAgent, "dist/cli.js"), path.join(oldPkgBin, "pi"));
      assert.equal(
        installedPiVersion({
          env: { PATH: `${oldPkgBin}${path.delimiter}${path.join(root, "new-bin")}` },
          home: root,
          root,
        }),
        "0.73.1",
      );

      // An unverified binary without Pi package metadata must fail closed ("") and NEVER be executed.
      const unverifiedBin = path.join(root, "unverified-bin");
      await mkdir(unverifiedBin, { recursive: true });
      const ranMarker = path.join(root, "unverified-ran.txt");
      const unverifiedScript = path.join(unverifiedBin, "pi");
      await writeFile(unverifiedScript, `#!/bin/sh\necho ran > "${ranMarker}"\necho 1.8.0\n`);
      await chmod(unverifiedScript, 0o755);
      assert.equal(
        installedPiVersion({
          env: { PATH: `${unverifiedBin}${path.delimiter}${path.join(root, "new-bin")}` },
          home: root,
          root,
        }),
        "",
      );
      await assert.rejects(readFile(ranMarker, "utf8"), { code: "ENOENT" });

      // Relative PATH winner before a later absolute supported Pi must return "" without executing it.
      const relMarker = path.join(root, "rel-ran.txt");
      const relBin = path.join(root, "rel-bin");
      await mkdir(relBin, { recursive: true });
      await writeFile(path.join(relBin, "pi"), `#!/bin/sh\necho ran > "${relMarker}"\necho 1.8.0\n`);
      await chmod(path.join(relBin, "pi"), 0o755);
      const relPath = path.relative(process.cwd(), relBin);
      assert.equal(
        installedPiVersion({
          env: { PATH: `${relPath}${path.delimiter}${path.join(root, "new-bin")}` },
          home: root,
          root,
        }),
        "",
      );
      await assert.rejects(readFile(relMarker, "utf8"), { code: "ENOENT" });

      // Relative PATH entries alone must not be executed.
      assert.equal(installedPiVersion({ env: { PATH: "." }, home: root, root }), "");

      // Missing binary with isolated root returns "" (never probes host fallback dirs).
      assert.equal(installedPiVersion({ env: { PATH: path.join(root, "empty") }, home: root, root }), "");
    });
  });

  it("exercises production Pi detection with NEXUS_TEST unset (refuses relative/old/unverified Pi, allows 1.8.0)", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-prod-", async (root) => {
      const home = path.join(root, "home");
      await mkdir(home, { recursive: true });
      await writeGlobalConfig(home, { azure: { apiKey: AZURE_KEY, baseUrl: AZURE_ENDPOINT } });

      const modules = path.join(root, "lib/node_modules");
      const agent = path.join(modules, "@earendil-works", "pi-coding-agent");
      await mkdir(path.join(agent, "dist"), { recursive: true });
      await writeFile(
        path.join(agent, "package.json"),
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", bin: { pi: "dist/cli.js" } }),
      );
      await chmod(agent, 0o755);
      await chmod(path.join(agent, "package.json"), 0o644);
      await writeFile(path.join(agent, "dist/cli.js"), "#!/bin/sh\nexit 1\n");
      await chmod(path.join(agent, "dist/cli.js"), 0o755);
      const newBin = path.join(root, "new-bin");
      await mkdir(newBin, { recursive: true });
      await symlink(path.join(agent, "dist/cli.js"), path.join(newBin, "pi"));

      const oldAgent = path.join(modules, "@mariozechner", "pi-coding-agent");
      await mkdir(path.join(oldAgent, "dist"), { recursive: true });
      await writeFile(
        path.join(oldAgent, "package.json"),
        JSON.stringify({ name: "@mariozechner/pi-coding-agent", version: "0.73.1", bin: { pi: "dist/cli.js" } }),
      );
      await chmod(oldAgent, 0o755);
      await chmod(path.join(oldAgent, "package.json"), 0o644);
      await writeFile(path.join(oldAgent, "dist/cli.js"), "#!/bin/sh\nexit 1\n");
      await chmod(path.join(oldAgent, "dist/cli.js"), 0o755);
      const oldPkgBin = path.join(root, "old-pkg-bin");
      await mkdir(oldPkgBin, { recursive: true });
      await symlink(path.join(oldAgent, "dist/cli.js"), path.join(oldPkgBin, "pi"));

      const projectDir = path.join(root, "project");
      await mkdir(projectDir, { recursive: true });
      await writeFile(path.join(projectDir, "pi"), "#!/bin/sh\necho 0.73.1\n");
      await chmod(path.join(projectDir, "pi"), 0o755);

      const modelsPath = path.join(home, ".pi/agent/models.json");
      const nodeDir = path.dirname(process.execPath);

      // Relative `./pi` before an absolute 1.8.0 Pi must fail closed without writing models.json.
      const relRes = await runIsolatedCliWithoutNexusTest(["pi", "on", "--azure"], {
        home,
        cwd: projectDir,
        env: { PATH: `.${path.delimiter}${newBin}${path.delimiter}${nodeDir}` },
      });
      assert.notEqual(relRes.code, 0);
      assert.match(relRes.stderr + relRes.stdout, /Could not determine the installed Pi version/);
      await assert.rejects(readFile(modelsPath, "utf8"), { code: "ENOENT" });

      // Empty leading POSIX PATH entry (meaning `.`) before an absolute 1.8.0 Pi must also fail closed.
      const emptyEntryRes = await runIsolatedCliWithoutNexusTest(["pi", "on", "--azure"], {
        home,
        cwd: projectDir,
        env: { PATH: `${path.delimiter}${newBin}${path.delimiter}${nodeDir}` },
      });
      assert.notEqual(emptyEntryRes.code, 0);
      assert.match(emptyEntryRes.stderr + emptyEntryRes.stdout, /Could not determine the installed Pi version/);
      await assert.rejects(readFile(modelsPath, "utf8"), { code: "ENOENT" });

      // Absolute old Pi 0.73.1 package must be refused without executing it or writing models.json.
      const oldRes = await runIsolatedCliWithoutNexusTest(["pi", "on", "--azure"], {
        home,
        cwd: projectDir,
        env: { PATH: `${oldPkgBin}${path.delimiter}${nodeDir}` },
      });
      assert.notEqual(oldRes.code, 0);
      assert.match(oldRes.stderr + oldRes.stdout, /Pi 0\.73\.1/);
      await assert.rejects(readFile(modelsPath, "utf8"), { code: "ENOENT" });

      // Absolute 1.8.0 Pi package must succeed through the real production resolver.
      const okRes = await runIsolatedCliWithoutNexusTest(["pi", "on", "--azure"], {
        home,
        cwd: projectDir,
        env: { PATH: `${newBin}${path.delimiter}${nodeDir}` },
      });
      assert.equal(okRes.code, 0, okRes.stderr || okRes.stdout);
      const models = JSON.parse(await readFile(modelsPath, "utf8"));
      assert.equal(models.providers?.["fireworks-azure"]?.apiKey, AZURE_KEY);
    });
  });

  it("reports issues for old versions, unknown versions, and defaultProjectTrust=always", () => {
    assert.match(piProjectTrustIssue({ version: "0.73.1" }), /Pi 0\.73\.1/);
    assert.match(piProjectTrustIssue({ version: "" }), /Could not determine/);
    assert.match(
      piProjectTrustIssue({ settings: { defaultProjectTrust: "always" }, version: "1.8.0" }),
      /defaultProjectTrust/,
    );
    assert.equal(piProjectTrustIssue({ settings: { defaultProjectTrust: "ask" }, version: "0.79.0" }), "");
    assert.equal(piProjectTrustIssue({ settings: { defaultProjectTrust: "never" }, version: "1.8.0" }), "");
  });

  it("refuses `nexus pi on` on Pi 0.73.1 without writing auth.json or settings.json", async () => {
    await withTempDir("fc-pi-old-", async (home) => {
      await loginHome(home);
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const settingsPath = path.join(home, ".pi/agent/settings.json");
      const authPath = path.join(home, ".pi/agent/auth.json");
      const modelsPath = path.join(home, ".pi/agent/models.json");

      const res = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(oldBin) });
      assert.notEqual(res.code, 0);
      assert.match(res.stderr + res.stdout, /Pi 0\.73\.1.*0\.79\.0/s);

      await assert.rejects(readFile(authPath, "utf8"), { code: "ENOENT" });
      await assert.rejects(readFile(settingsPath, "utf8"), { code: "ENOENT" });
      await assert.rejects(readFile(modelsPath, "utf8"), { code: "ENOENT" });
      await assert.rejects(readFile(path.join(piExtensionDir(settingsPath), "index.js"), "utf8"), { code: "ENOENT" });
    });
  });

  it("refuses `nexus pi on` when Pi version cannot be determined", async () => {
    await withTempDir("fc-pi-unknown-", async (home) => {
      await loginHome(home);
      const emptyBin = path.join(home, "empty-bin");
      await mkdir(emptyBin, { recursive: true });
      const authPath = path.join(home, ".pi/agent/auth.json");

      const res = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(emptyBin) });
      assert.notEqual(res.code, 0);
      assert.match(res.stderr + res.stdout, /Could not determine the installed Pi version/);
      await assert.rejects(readFile(authPath, "utf8"), { code: "ENOENT" });
    });
  });

  it("refuses `nexus pi on` when defaultProjectTrust is always, even on Pi 1.8.0", async () => {
    await withTempDir("fc-pi-always-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const settingsPath = path.join(home, ".pi/agent/settings.json");
      const authPath = path.join(home, ".pi/agent/auth.json");
      await mkdir(path.dirname(settingsPath), { recursive: true });
      const originalSettings = `${JSON.stringify({ defaultProjectTrust: "always" }, null, 2)}\n`;
      await writeFile(settingsPath, originalSettings);

      const res = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.notEqual(res.code, 0);
      assert.match(res.stderr + res.stdout, /defaultProjectTrust.*"always"/s);

      assert.equal(await readFile(settingsPath, "utf8"), originalSettings);
      await assert.rejects(readFile(authPath, "utf8"), { code: "ENOENT" });
    });
  });

  it("refuses `nexus pi on --azure` on Pi 0.73.1 and when defaultProjectTrust is always", async () => {
    await withTempDir("fc-pi-azure-gate-", async (home) => {
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const settingsPath = path.join(home, ".pi/agent/settings.json");
      const modelsPath = path.join(home, ".pi/agent/models.json");
      await writeGlobalConfig(home, { azure: { apiKey: AZURE_KEY, baseUrl: AZURE_ENDPOINT } });

      const oldRes = await runFireconnect(["pi", "on", "--azure"], { HOME: home, PATH: pathWithFixture(oldBin) });
      assert.notEqual(oldRes.code, 0);
      assert.match(oldRes.stderr + oldRes.stdout, /Pi 0\.73\.1/);
      await assert.rejects(readFile(modelsPath, "utf8"), { code: "ENOENT" });

      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, JSON.stringify({ defaultProjectTrust: "always" }));
      const alwaysRes = await runFireconnect(["pi", "on", "--azure"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.notEqual(alwaysRes.code, 0);
      assert.match(alwaysRes.stderr + alwaysRes.stdout, /defaultProjectTrust/);
      await assert.rejects(readFile(modelsPath, "utf8"), { code: "ENOENT" });
    });
  });

  it("allows `nexus pi on` on Pi 0.79.0+, warns on status if downgraded, and always allows `off`", async () => {
    await withTempDir("fc-pi-ok-", async (home) => {
      await loginHome(home);
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const settingsPath = path.join(home, ".pi/agent/settings.json");
      const authPath = path.join(home, ".pi/agent/auth.json");
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, JSON.stringify({ defaultProjectTrust: "ask" }));

      const onRes = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onRes.code, 0, onRes.stderr || onRes.stdout);
      const auth = JSON.parse(await readFile(authPath, "utf8"));
      assert.equal(auth.fireworks?.key, TEST_KEY);

      const statusRes = await runFireconnect(["pi", "status"], { HOME: home, PATH: pathWithFixture(oldBin) });
      assert.equal(statusRes.code, 0, statusRes.stderr || statusRes.stdout);
      assert.match(statusRes.stdout + statusRes.stderr, /Pi 0\.73\.1/);

      const routedSettings = JSON.parse(await readFile(settingsPath, "utf8"));
      await writeFile(settingsPath, JSON.stringify({ ...routedSettings, defaultProjectTrust: "always" }));
      const alwaysStatusRes = await runFireconnect(["pi", "status"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(alwaysStatusRes.code, 0, alwaysStatusRes.stderr || alwaysStatusRes.stdout);
      assert.match(alwaysStatusRes.stdout + alwaysStatusRes.stderr, /defaultProjectTrust/);

      const offRes = await runFireconnect(["pi", "off"], { HOME: home, PATH: pathWithFixture(oldBin) });
      assert.equal(offRes.code, 0, offRes.stderr || offRes.stdout);
      await assert.rejects(readFile(authPath, "utf8"), { code: "ENOENT" });
    });
  });

  it("warns in human `nexus pi status` for Azure-routed Pi when downgraded", async () => {
    await withTempDir("fc-pi-azure-status-", async (home) => {
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      await writeGlobalConfig(home, { azure: { apiKey: AZURE_KEY, baseUrl: AZURE_ENDPOINT } });
      const onRes = await runFireconnect(["pi", "on", "--azure"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onRes.code, 0, onRes.stderr || onRes.stdout);

      const statusRes = await runFireconnect(["pi", "status"], { HOME: home, PATH: pathWithFixture(oldBin) });
      assert.equal(statusRes.code, 0, statusRes.stderr || statusRes.stdout);
      assert.match(statusRes.stdout + statusRes.stderr, /Pi 0\.73\.1/);
    });
  });

  it("gates refreshPiGatewayKey on Pi project trust and revokes managed key on refusal", async () => {
    await withTempDir("fc-pi-refresh-", async (home) => {
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const agentDir = path.join(home, ".pi/agent");
      const settingsPath = path.join(agentDir, "settings.json");
      const authPath = path.join(agentDir, "auth.json");
      await mkdir(agentDir, { recursive: true });
      const originalAuth = JSON.stringify({
        fireworks: { type: "api_key", key: "fw_old_key_1234567890", managedBy: "fireconnect" },
      });
      await writeFile(authPath, originalAuth);
      await writeFile(settingsPath, JSON.stringify({ defaultProjectTrust: "always" }));

      await assert.rejects(
        refreshPiGatewayKey({
          authPath,
          fireworksKey: "fw_new_key_1234567890",
          env: { PATH: newBin },
          home,
        }),
        /defaultProjectTrust/,
      );
      const afterAlways = await readFile(authPath, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(afterAlways.fireworks, undefined);

      await writeFile(authPath, originalAuth);
      await writeFile(settingsPath, JSON.stringify({ defaultProjectTrust: "ask" }));
      await assert.rejects(
        refreshPiGatewayKey({
          authPath,
          fireworksKey: "fw_new_key_1234567890",
          env: { PATH: oldBin },
          home,
        }),
        /Pi 0\.73\.1/,
      );
      const afterOld = await readFile(authPath, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(afterOld.fireworks, undefined);

      await writeFile(authPath, originalAuth);
      const refreshed = await refreshPiGatewayKey({
        authPath,
        fireworksKey: "fw_new_key_1234567890",
        env: { PATH: newBin },
        home,
      });
      assert.equal(refreshed, true);
      const auth = JSON.parse(await readFile(authPath, "utf8"));
      assert.equal(auth.fireworks.key, "fw_new_key_1234567890");
    });
  });

  it("revokes previously stored Nexus-managed Pi credentials when re-enabling under unsafe Pi", async () => {
    await withTempDir("fc-pi-revoke-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { version: "0.73.1", scope: "@mariozechner" });

      const onOk = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onOk.code, 0, onOk.stderr);
      const authPath = path.join(home, ".pi/agent/auth.json");
      assert.equal(JSON.parse(await readFile(authPath, "utf8")).fireworks.managedBy, "fireconnect");

      const onUnsafe = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(oldBin) });
      assert.notEqual(onUnsafe.code, 0);
      assert.match(onUnsafe.stderr + onUnsafe.stdout, /Pi 0\.73\.1/);
      await assert.rejects(readFile(authPath, "utf8"), { code: "ENOENT" });
    });
  });

  it("checks canonical ~/.pi/agent/settings.json even when --settings-path points elsewhere", async () => {
    await withTempDir("fc-pi-custom-settings-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const agentDir = path.join(home, ".pi/agent");
      await mkdir(agentDir, { recursive: true });
      await writeFile(path.join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
      const customSettings = path.join(agentDir, "custom-settings.json");
      await writeFile(customSettings, JSON.stringify({ defaultProjectTrust: "ask" }));

      const res = await runFireconnect(
        ["pi", "on", "--settings-path", customSettings],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.notEqual(res.code, 0);
      assert.match(res.stderr + res.stdout, /defaultProjectTrust/);
      await assert.rejects(readFile(path.join(agentDir, "auth.json"), "utf8"), { code: "ENOENT" });
    });
  });

  it("refuses non-regular Pi settings.json (FIFO) without hanging during refreshPiGatewayKey", { skip: process.platform === "win32", timeout: 5000 }, async () => {
    await withTempDir("fc-pi-fifo-", async (home) => {
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const agentDir = path.join(home, ".pi/agent");
      await mkdir(agentDir, { recursive: true });
      const authPath = path.join(agentDir, "auth.json");
      const settingsPath = path.join(agentDir, "settings.json");
      await writeFile(
        authPath,
        JSON.stringify({ fireworks: { type: "api_key", key: "fw_old_key_1234567890", managedBy: "fireconnect" } }),
      );
      const mkfifo = spawnSync("mkfifo", [settingsPath], { encoding: "utf8" });
      assert.equal(mkfifo.status, 0, mkfifo.stderr || "mkfifo failed");

      await assert.rejects(
        refreshPiGatewayKey({
          authPath,
          fireworksKey: "fw_new_key_1234567890",
          home,
          env: { HOME: home, PATH: newBin },
        }),
        /non-regular/,
      );
      await assert.rejects(readFile(authPath, "utf8"), { code: "ENOENT" });
    });
  });

  it("parses JSONC settings (BOM, comments, trailing commas) and revokes managed credentials on trust failure", async () => {
    await withTempDir("fc-pi-jsonc-", async (home) => {
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const agentDir = path.join(home, ".pi/agent");
      await mkdir(agentDir, { recursive: true });
      const settingsPath = path.join(agentDir, "settings.json");
      const authPath = path.join(agentDir, "auth.json");
      await writeFile(
        settingsPath,
        '\uFEFF{\n  // user comment\n  "defaultProjectTrust": "always",\n}\n',
      );
      await writeFile(
        authPath,
        JSON.stringify({ fireworks: { type: "api_key", key: "fw_same_key_1234567890", managedBy: "fireconnect" } }),
      );

      // Even when the stored key already matches fireworksKey, refreshPiGatewayKey must
      // validate trust and revoke the managed key under JSONC defaultProjectTrust=always.
      await assert.rejects(
        refreshPiGatewayKey({
          authPath,
          fireworksKey: "fw_same_key_1234567890",
          env: { PATH: newBin },
          home,
        }),
        /defaultProjectTrust/,
      );
      const after = await readFile(authPath, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(after.fireworks, undefined);
    });
  });

  it("revokes previously stored Nexus-managed Azure credentials when re-enabling under unsafe Pi", async () => {
    await withTempDir("fc-pi-revoke-azure-", async (home) => {
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { version: "0.73.1", scope: "@mariozechner" });

      const cfgRes = await runFireconnect(
        [
          "configure",
          "--provider",
          "azure",
          "--base-url",
          "https://example.services.ai.azure.com/openai/v1",
          "--api-key",
          "az_test_key_1234567890",
        ],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(cfgRes.code, 0, cfgRes.stderr);

      const onOk = await runFireconnect(
        ["pi", "on", "--azure"],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(onOk.code, 0, onOk.stderr);
      const modelsPath = path.join(home, ".pi/agent/models.json");
      assert.equal(
        JSON.parse(await readFile(modelsPath, "utf8")).providers["fireworks-azure"].apiKey,
        "az_test_key_1234567890",
      );

      const onUnsafe = await runFireconnect(
        ["pi", "on", "--azure"],
        { HOME: home, PATH: pathWithFixture(oldBin) },
      );
      assert.notEqual(onUnsafe.code, 0);
      assert.match(onUnsafe.stderr + onUnsafe.stdout, /Pi 0\.73\.1/);
      const afterModels = await readFile(modelsPath, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(afterModels?.providers?.["fireworks-azure"], undefined);
    });
  });

  it("rejects a project-local Pi package in a no-.git workspace with a nested cwd", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-nogit-", async (root) => {
      const projectRoot = path.join(root, "exported-project");
      const nestedCwd = path.join(projectRoot, "apps", "web");
      const localPkg = path.join(projectRoot, "node_modules", "@earendil-works", "pi-coding-agent");
      const localBin = path.join(projectRoot, "node_modules", ".bin");
      await mkdir(nestedCwd, { recursive: true });
      await mkdir(path.join(localPkg, "dist"), { recursive: true });
      await mkdir(localBin, { recursive: true });
      await writeFile(path.join(projectRoot, "package.json"), JSON.stringify({ name: "exported-project" }));
      await writeFile(
        path.join(localPkg, "package.json"),
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", bin: { pi: "dist/cli.js" } }),
      );
      await writeFile(path.join(localPkg, "dist", "cli.js"), "#!/bin/sh\nexit 1\n");
      await chmod(path.join(localPkg, "dist", "cli.js"), 0o755);
      await symlink(path.join(localPkg, "dist", "cli.js"), path.join(localBin, "pi"));

      assert.equal(
        installedPiVersion({ env: { PATH: localBin }, home: root, root, cwd: nestedCwd }),
        "",
      );
      const unrelatedCwd = path.join(root, "elsewhere");
      await mkdir(unrelatedCwd, { recursive: true });
      assert.equal(
        installedPiVersion({ env: { PATH: localBin }, home: root, root, cwd: unrelatedCwd }),
        "",
      );
    });
  });

  it("reports that Pi routing was removed when key sync hits an unsafe Pi version", async () => {
    await withTempDir("fc-pi-sync-revoke-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { version: "0.73.1", scope: "@mariozechner" });

      const onOk = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onOk.code, 0, onOk.stderr);
      const authPath = path.join(home, ".pi/agent/auth.json");
      assert.equal(JSON.parse(await readFile(authPath, "utf8")).fireworks.managedBy, "fireconnect");

      const prevPath = process.env.PATH;
      process.env.PATH = pathWithFixture(oldBin);
      let result;
      try {
        result = await syncBakedKeys(home, "fw_rotated_key_1234567890");
      } finally {
        process.env.PATH = prevPath;
      }

      const piNote = result.notes.find((note) => note.includes("Pi routing removed:"));
      assert.ok(piNote, `expected a Pi routing-removed note, got: ${JSON.stringify(result.notes)}`);
      assert.match(piNote, /Pi 0\.73\.1/);
      assert.match(piNote, /Existing Nexus Pi routing was removed\./);
      await assert.rejects(readFile(authPath, "utf8"), { code: "ENOENT" });
    });
  });

  it("preserves literal POSIX PATH entries with spaces/quotes instead of skipping to a later Pi", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-posix-path-", async (root) => {
      const literalDir = path.join(root, "old-bin ");
      const oldPkg = path.join(root, "old-lib", "node_modules", "@mariozechner", "pi-coding-agent");
      await mkdir(path.join(oldPkg, "dist"), { recursive: true });
      await mkdir(literalDir, { recursive: true });
      await writeFile(
        path.join(oldPkg, "package.json"),
        JSON.stringify({ name: "@mariozechner/pi-coding-agent", version: "0.73.1", bin: { pi: "dist/cli.js" } }),
      );
      await chmod(oldPkg, 0o755);
      await chmod(path.join(oldPkg, "package.json"), 0o644);
      await writeFile(path.join(oldPkg, "dist", "cli.js"), "#!/bin/sh\nexit 1\n");
      await chmod(path.join(oldPkg, "dist", "cli.js"), 0o755);
      await symlink(path.join(oldPkg, "dist", "cli.js"), path.join(literalDir, "pi"));

      const newBin = await createPiPackageFixture(root, { version: "1.8.0" });
      assert.equal(
        installedPiVersion({ env: { PATH: `${literalDir}:${newBin}` }, home: root, root }),
        "0.73.1",
      );
    });
  });

  it("warns in status and revokes managed credentials when canonical settings.json is a symlink", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-symlink-canon-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const customDir = path.join(home, "custom-pi");
      const customSettings = path.join(customDir, "settings.json");
      const customAuth = path.join(customDir, "auth.json");
      await mkdir(customDir, { recursive: true });

      const onOk = await runFireconnect(
        ["pi", "on", "--settings-path", customSettings],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(onOk.code, 0, onOk.stderr);
      assert.equal(JSON.parse(await readFile(customAuth, "utf8")).fireworks.managedBy, "fireconnect");

      // Replace canonical ~/.pi/agent/settings.json with a symlink pointing to unsafe trust settings.
      const realTarget = path.join(home, "target-settings.json");
      await writeFile(realTarget, JSON.stringify({ defaultProjectTrust: "always" }));
      const canonDir = path.join(home, ".pi", "agent");
      await mkdir(canonDir, { recursive: true });
      await symlink(realTarget, path.join(canonDir, "settings.json"));

      const statusRes = await runFireconnect(
        ["pi", "status", "--settings-path", customSettings, "--json"],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(statusRes.code, 0, statusRes.stderr);
      const statusJson = JSON.parse(statusRes.stdout);
      assert.match(statusJson.projectTrustIssue ?? "", /Cannot verify Pi project-trust settings/);

      const onAgain = await runFireconnect(
        ["pi", "on", "--settings-path", customSettings],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.notEqual(onAgain.code, 0);
      await assert.rejects(readFile(customAuth, "utf8"), { code: "ENOENT" });
    });
  });

  it("fails closed on empty POSIX PATH instead of approving a fallback Pi binary", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-empty-path-", async (root) => {
      const globalBin = path.join(root, ".local", "bin");
      const globalPkg = path.join(root, ".local", "lib", "node_modules", "@earendil-works", "pi-coding-agent");
      await mkdir(path.join(globalPkg, "dist"), { recursive: true });
      await mkdir(globalBin, { recursive: true });
      await writeFile(
        path.join(globalPkg, "package.json"),
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", bin: { pi: "dist/cli.js" } }),
      );
      await writeFile(path.join(globalPkg, "dist", "cli.js"), "#!/bin/sh\nexit 1\n");
      await chmod(path.join(globalPkg, "dist", "cli.js"), 0o755);
      await symlink(path.join(globalPkg, "dist", "cli.js"), path.join(globalBin, "pi"));

      const projectDir = path.join(root, "project");
      await mkdir(projectDir, { recursive: true });
      await writeFile(path.join(projectDir, "pi"), "#!/bin/sh\nexit 0\n");
      await chmod(path.join(projectDir, "pi"), 0o755);

      assert.equal(
        installedPiVersion({ env: { PATH: "" }, home: root, root, cwd: projectDir }),
        "",
      );
      assert.equal(
        installedPiVersion({ env: { PATH: "" }, home: root, root, cwd: root }),
        "",
      );
    });
  });

  it("revokes canonical managed credentials when a custom --settings-path fails canonical trust", async () => {
    await withTempDir("fc-pi-custom-canon-revoke-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const canonSettings = path.join(home, ".pi", "agent", "settings.json");
      const canonAuth = path.join(home, ".pi", "agent", "auth.json");

      const onCanon = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onCanon.code, 0, onCanon.stderr);
      assert.equal(JSON.parse(await readFile(canonAuth, "utf8")).fireworks.managedBy, "fireconnect");

      const existing = JSON.parse(await readFile(canonSettings, "utf8"));
      await writeFile(canonSettings, JSON.stringify({ ...existing, defaultProjectTrust: "always" }));

      const customSettings = path.join(home, "other-pi", "settings.json");
      await mkdir(path.dirname(customSettings), { recursive: true });
      const onCustom = await runFireconnect(
        ["pi", "on", "--settings-path", customSettings],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.notEqual(onCustom.code, 0);
      await assert.rejects(readFile(canonAuth, "utf8"), { code: "ENOENT" });
    });
  });

  it("revokes managed credentials when custom settings.json is unreadable and leaves user-owned Azure models untouched", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-unreadable-custom-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const customDir = path.join(home, "custom-pi");
      const customSettings = path.join(customDir, "settings.json");
      const customAuth = path.join(customDir, "auth.json");
      await mkdir(customDir, { recursive: true });

      const onOk = await runFireconnect(
        ["pi", "on", "--settings-path", customSettings],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(onOk.code, 0, onOk.stderr);
      assert.equal(JSON.parse(await readFile(customAuth, "utf8")).fireworks.managedBy, "fireconnect");

      // Place a user-owned canonical models.json with fireworks-azure (no Nexus profile/routing).
      const canonDir = path.join(home, ".pi", "agent");
      const canonModels = path.join(canonDir, "models.json");
      await mkdir(canonDir, { recursive: true });
      await writeFile(canonModels, JSON.stringify({ providers: { "fireworks-azure": { apiKey: "user-owned" } } }));

      // Corrupt custom settings.json so reading it throws.
      await writeFile(customSettings, "{not valid json");

      const onFail = await runFireconnect(
        ["pi", "on", "--settings-path", customSettings],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.notEqual(onFail.code, 0);
      await assert.rejects(readFile(customAuth, "utf8"), { code: "ENOENT" });
      assert.equal(
        JSON.parse(await readFile(canonModels, "utf8")).providers["fireworks-azure"].apiKey,
        "user-owned",
      );
    });
  });

  it("allows global nvm-style and home-with-package.json Pi installs (stops workspace walk at global/home roots)", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-nvm-home-", async (home) => {
      // Simulate ~/.git, ~/package.json, and ~/.nvm/.git + ~/.nvm/package.json.
      await mkdir(path.join(home, ".git"), { recursive: true });
      await writeFile(path.join(home, "package.json"), JSON.stringify({ name: "home-dotfiles" }));
      const nvmDir = path.join(home, ".nvm");
      await mkdir(path.join(nvmDir, ".git"), { recursive: true });
      await writeFile(path.join(nvmDir, "package.json"), JSON.stringify({ name: "nvm" }));
      const nodeRoot = path.join(nvmDir, "versions", "node", "v22.14.0");
      const binDir = path.join(nodeRoot, "bin");
      const pkgDir = path.join(nodeRoot, "lib", "node_modules", "@earendil-works", "pi-coding-agent");
      await mkdir(path.join(pkgDir, "dist"), { recursive: true });
      await mkdir(binDir, { recursive: true });
      await writeFile(
        path.join(pkgDir, "package.json"),
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", bin: { pi: "dist/cli.js" } }),
      );
      await writeFile(path.join(pkgDir, "dist", "cli.js"), "#!/bin/sh\nexit 1\n");
      await chmod(pkgDir, 0o755);
      await chmod(path.join(pkgDir, "package.json"), 0o644);
      await chmod(path.join(pkgDir, "dist", "cli.js"), 0o755);
      await symlink(path.join(pkgDir, "dist", "cli.js"), path.join(binDir, "pi"));

      const version = installedPiVersion({
        env: { HOME: home, PATH: binDir },
        home,
        cwd: "/",
      });
      assert.equal(version, "1.8.0");
    });
  });

  it("omits revoked Pi from syncBakedKeys unconfirmed and clears harnesses.pi.enabled", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-sync-revoke-clean-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });

      const onOk = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onOk.code, 0, onOk.stderr);

      const { syncBakedKeys } = await import("../../../lib/keys/sync.mjs");
      const { readGlobalConfig } = await import("../../../lib/config/global-config.mjs");
      const prevPath = process.env.PATH;
      process.env.PATH = oldBin;
      try {
        const result = await syncBakedKeys(home, "fw_rotated_key_1234567890");
        assert.ok(result.notes.some((line) => /Pi routing removed/i.test(line)), JSON.stringify(result));
        assert.equal(result.unconfirmed.length, 0, JSON.stringify(result.unconfirmed));
      } finally {
        process.env.PATH = prevPath;
      }
      const cfg = await readGlobalConfig(home);
      assert.equal(cfg.harnesses.pi?.enabled, false);
    });
  });

  it("revokes managed Azure credentials on `nexus pi on --azure` when settings.json is unreadable", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-azure-unreadable-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const cfgAz = await runFireconnect(
        ["configure", "--provider", "azure", "--base-url", "https://example.services.ai.azure.com/models", "--api-key", "az-secret-key"],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(cfgAz.code, 0, cfgAz.stderr);
      const onOk = await runFireconnect(
        ["pi", "on", "--azure"],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(onOk.code, 0, onOk.stderr);

      const settingsPath = path.join(home, ".pi", "agent", "settings.json");
      const modelsPath = path.join(home, ".pi", "agent", "models.json");
      await writeFile(settingsPath, "{not valid json");

      const onFail = await runFireconnect(
        ["pi", "on", "--azure"],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.notEqual(onFail.code, 0);
      await assert.rejects(readFile(modelsPath, "utf8"), { code: "ENOENT" });
    });
  });

  it("revokes managed Azure credentials during refreshPiCatalog upgrade when Pi is unsafe", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-upgrade-azure-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const cfgAz = await runFireconnect(
        ["configure", "--provider", "azure", "--base-url", "https://example.services.ai.azure.com/models", "--api-key", "az-secret-key"],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(cfgAz.code, 0, cfgAz.stderr);
      const onOk = await runFireconnect(["pi", "on", "--azure"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onOk.code, 0, onOk.stderr);

      const { refreshPiCatalog } = await import("../../../lib/harnesses/pi/core.mjs");
      const settingsPath = path.join(home, ".pi", "agent", "settings.json");
      const authPath = path.join(home, ".pi", "agent", "auth.json");
      const modelsPath = path.join(home, ".pi", "agent", "models.json");
      const dataDir = path.join(home, ".nexus", "pi");
      const prevPath = process.env.PATH;
      process.env.PATH = oldBin;
      try {
        await assert.rejects(
          refreshPiCatalog({ settingsPath, authPath, modelsPath, dataDir, home }),
          (err) => err?.code === "PI_PROJECT_TRUST_REVOKED",
        );
      } finally {
        process.env.PATH = prevPath;
      }
      await assert.rejects(readFile(modelsPath, "utf8"), { code: "ENOENT" });
    });
  });

  it("restores pre-existing user fireworks and fireworks-azure providers on trust-failure revocation", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-restore-user-providers-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const agentDir = path.join(home, ".pi", "agent");
      await mkdir(agentDir, { recursive: true });
      const modelsPath = path.join(agentDir, "models.json");
      const preExisting = {
        providers: {
          fireworks: { baseUrl: "https://user-fw.example/v1", models: [{ id: "user-fw-model" }] },
          "fireworks-azure": { baseUrl: "https://user-az.example/v1", apiKey: "user-az-key", models: [{ id: "user-az-model" }] },
        },
      };
      await writeFile(modelsPath, JSON.stringify(preExisting, null, 2));

      const onOk = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onOk.code, 0, onOk.stderr);

      const onUnsafe = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(oldBin) });
      assert.notEqual(onUnsafe.code, 0);

      const restored = JSON.parse(await readFile(modelsPath, "utf8"));
      assert.deepEqual(restored, preExisting);
    });
  });

  it("revokes retained managed Azure credentials during refreshPiCatalog after provider switch", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-upgrade-azure-switched-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const cfgAz = await runFireconnect(
        ["configure", "--provider", "azure", "--base-url", "https://example.services.ai.azure.com/models", "--api-key", "az-secret-key"],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(cfgAz.code, 0, cfgAz.stderr);
      const onOk = await runFireconnect(["pi", "on", "--azure"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onOk.code, 0, onOk.stderr);

      const settingsPath = path.join(home, ".pi", "agent", "settings.json");
      const authPath = path.join(home, ".pi", "agent", "auth.json");
      const modelsPath = path.join(home, ".pi", "agent", "models.json");
      const dataDir = path.join(home, ".nexus", "pi");
      await writeFile(settingsPath, JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-sonnet-4" }, null, 2));

      const { refreshPiCatalog } = await import("../../../lib/harnesses/pi/core.mjs");
      const prevPath = process.env.PATH;
      process.env.PATH = oldBin;
      try {
        await assert.rejects(
          refreshPiCatalog({ settingsPath, authPath, modelsPath, dataDir, home }),
          (err) => err?.code === "PI_PROJECT_TRUST_REVOKED",
        );
      } finally {
        process.env.PATH = prevPath;
      }
      await assert.rejects(readFile(modelsPath, "utf8"), { code: "ENOENT" });
    });
  });

  it("recognizes global Pi under a custom NVM_DIR outside HOME containing .git", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-custom-nvm-dir-", async (root) => {
      const home = path.join(root, "home");
      const customNvm = path.join(root, "opt-nvm");
      const binDir = path.join(customNvm, "versions", "node", "v22.0.0", "bin");
      const pkgDir = path.join(customNvm, "versions", "node", "v22.0.0", "lib", "node_modules", "@earendil-works", "pi-coding-agent");
      await mkdir(home, { recursive: true });
      await mkdir(path.join(customNvm, ".git"), { recursive: true });
      await mkdir(binDir, { recursive: true });
      await mkdir(path.join(pkgDir, "dist"), { recursive: true });
      await chmod(pkgDir, 0o755);
      await writeFile(path.join(customNvm, "package.json"), JSON.stringify({ name: "nvm" }));
      await writeFile(
        path.join(pkgDir, "package.json"),
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", bin: { pi: "dist/cli.js" } }),
        { mode: 0o644 },
      );
      await chmod(path.join(pkgDir, "package.json"), 0o644);
      const cliPath = path.join(pkgDir, "dist", "cli.js");
      await writeFile(cliPath, "#!/usr/bin/env node\n", { mode: 0o755 });
      await chmod(cliPath, 0o755);
      await symlink(cliPath, path.join(binDir, "pi"));

      const version = installedPiVersion({
        home,
        cwd: "/",
        env: { ...process.env, HOME: home, NVM_DIR: customNvm, PATH: binDir },
      });
      assert.equal(version, "1.8.0");
    });
  });

  it("removes retained Azure provider on trust failure when models snapshot exists without settings snapshot", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-partial-backup-revoke-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const cfgAz = await runFireconnect(
        ["configure", "--provider", "azure", "--base-url", "https://example.services.ai.azure.com/models", "--api-key", "az-secret-key"],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(cfgAz.code, 0, cfgAz.stderr);
      const onOk = await runFireconnect(["pi", "on", "--azure"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onOk.code, 0, onOk.stderr);

      const settingsPath = path.join(home, ".pi", "agent", "settings.json");
      const authPath = path.join(home, ".pi", "agent", "auth.json");
      const modelsPath = path.join(home, ".pi", "agent", "models.json");
      const dataDir = path.join(home, ".nexus", "pi");
      const { backupPath, refreshPiCatalog } = await import("../../../lib/harnesses/pi/core.mjs");
      await rm(backupPath(dataDir, settingsPath, "settings"), { force: true });
      await writeFile(settingsPath, JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-sonnet-4" }, null, 2));

      const prevPath = process.env.PATH;
      process.env.PATH = oldBin;
      try {
        await assert.rejects(
          refreshPiCatalog({ settingsPath, authPath, modelsPath, dataDir, home }),
          (err) => err?.code === "PI_PROJECT_TRUST_REVOKED",
        );
      } finally {
        process.env.PATH = prevPath;
      }
      await assert.rejects(readFile(modelsPath, "utf8"), { code: "ENOENT" });
    });
  });

  it("discovers backup-only custom Azure Pi config during forward migrations and emits Pi routing removed note", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-backup-only-migration-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const customSettings = path.join(home, "custom-pi", "settings.json");
      const customModels = path.join(home, "custom-pi", "models.json");
      const cfgAz = await runFireconnect(
        ["configure", "--provider", "azure", "--base-url", "https://example.services.ai.azure.com/models", "--api-key", "az-secret-key"],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(cfgAz.code, 0, cfgAz.stderr);
      const onOk = await runFireconnect(
        ["pi", "on", "--azure", "--settings-path", customSettings],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(onOk.code, 0, onOk.stderr);

      const { runHarnessForwardMigrations } = await import("../../../lib/system/forward-migrations.mjs");
      const prevPath = process.env.PATH;
      process.env.PATH = oldBin;
      let notes;
      try {
        notes = await runHarnessForwardMigrations(home);
      } finally {
        process.env.PATH = prevPath;
      }
      assert.ok(notes.some((note) => note.startsWith("Pi routing removed:")), `expected Pi routing removed note, got: ${JSON.stringify(notes)}`);
      await assert.rejects(readFile(customModels, "utf8"), { code: "ENOENT" });
    });
  });

  it("validates same-directory alternate Pi settings in syncBakedKeys and revokes shared auth on trust failure", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-sync-same-dir-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const altSettings = path.join(home, ".pi", "agent", "alt-settings.json");
      const authPath = path.join(home, ".pi", "agent", "auth.json");

      const onDefault = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onDefault.code, 0, onDefault.stderr);
      const onAlt = await runFireconnect(["pi", "on", "--settings-path", altSettings], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onAlt.code, 0, onAlt.stderr);

      const alt = JSON.parse(await readFile(altSettings, "utf8"));
      alt.defaultProjectTrust = "always";
      await writeFile(altSettings, JSON.stringify(alt, null, 2));

      const { syncBakedKeys } = await import("../../../lib/keys/sync.mjs");
      const prevPath = process.env.PATH;
      process.env.PATH = newBin;
      let result;
      try {
        result = await syncBakedKeys(home, "fw_rotated_key_1234567890");
      } finally {
        process.env.PATH = prevPath;
      }
      assert.ok(
        result.notes.some((note) => note.includes("Pi routing in") && note.includes("removed:")),
        `expected custom-path removal note, got: ${JSON.stringify(result.notes)}`,
      );
      assert.equal(
        result.notes.some((note) => note.startsWith("Updated Pi's Fireworks settings with this key")),
        false,
        `expected superseded update note to be removed, got: ${JSON.stringify(result.notes)}`,
      );
      const remainingAuth = await readFile(authPath, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(remainingAuth.fireworks, undefined);
      const canonicalSettingsAfter = await readFile(path.join(home, ".pi", "agent", "settings.json"), "utf8")
        .then((raw) => JSON.parse(raw))
        .catch(() => ({}));
      assert.notEqual(canonicalSettingsAfter.defaultProvider, "fireworks");
      const globalCfgAfter = JSON.parse(await readFile(path.join(home, ".nexus", "config.json"), "utf8"));
      assert.equal(globalCfgAfter?.harnesses?.pi?.enabled, false);
    });
  });

  it("allows home-resident global Pi installs (nvm, volta, Windows APPDATA/npm) when cwd is $HOME", async () => {
    await withTempDir("fc-pi-home-cwd-", async (home) => {
      if (process.platform !== "win32") {
        // ~/.nvm global install with cwd === home
        const nvmPkg = path.join(home, ".nvm", "versions", "node", "v22.0.0", "lib", "node_modules", "@earendil-works", "pi-coding-agent");
        const nvmBin = path.join(home, ".nvm", "versions", "node", "v22.0.0", "bin");
        await mkdir(path.join(nvmPkg, "dist"), { recursive: true });
        await mkdir(nvmBin, { recursive: true });
        await writeFile(path.join(nvmPkg, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", bin: { pi: "dist/cli.js" } }));
        await writeFile(path.join(nvmPkg, "dist", "cli.js"), "#!/bin/sh\nexit 1\n");
        await chmod(nvmPkg, 0o755);
        await chmod(path.join(nvmPkg, "package.json"), 0o644);
        await chmod(path.join(nvmPkg, "dist", "cli.js"), 0o755);
        await symlink(path.join(nvmPkg, "dist", "cli.js"), path.join(nvmBin, "pi"));
        assert.equal(
          installedPiVersion({ home, cwd: home, env: { ...process.env, HOME: home, PATH: nvmBin } }),
          "1.8.0",
        );

        // ~/.volta/tools/image/packages/<pkg> with its own package.json and cwd === home
        const voltaPkgRoot = path.join(home, ".volta", "tools", "image", "packages", "@earendil-works_pi-coding-agent");
        const voltaPkg = path.join(voltaPkgRoot, "lib", "node_modules", "@earendil-works", "pi-coding-agent");
        const voltaBin = path.join(voltaPkgRoot, "bin");
        await mkdir(path.join(voltaPkg, "dist"), { recursive: true });
        await mkdir(voltaBin, { recursive: true });
        await writeFile(path.join(voltaPkgRoot, "package.json"), JSON.stringify({ name: "volta-image" }));
        await writeFile(path.join(voltaPkg, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", bin: { pi: "dist/cli.js" } }));
        await writeFile(path.join(voltaPkg, "dist", "cli.js"), "#!/bin/sh\nexit 1\n");
        await chmod(voltaPkg, 0o755);
        await chmod(path.join(voltaPkg, "package.json"), 0o644);
        await chmod(path.join(voltaPkg, "dist", "cli.js"), 0o755);
        await symlink(path.join(voltaPkg, "dist", "cli.js"), path.join(voltaBin, "pi"));
        assert.equal(
          installedPiVersion({ home, cwd: home, env: { ...process.env, HOME: home, PATH: voltaBin } }),
          "1.8.0",
        );
      }

      // Windows %APPDATA%\npm with lowercase `path` env key and cwd === home
      const appData = path.join(home, "AppData", "Roaming");
      const winNpm = path.join(appData, "npm");
      const winPkg = path.join(winNpm, "node_modules", "@earendil-works", "pi-coding-agent");
      await mkdir(path.join(winPkg, "dist"), { recursive: true });
      await writeFile(path.join(winPkg, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", bin: { pi: "dist/cli.js" } }));
      await writeFile(path.join(winPkg, "dist", "cli.js"), "console.log('pi');\n");
      const winShim = path.join(winNpm, "pi.cmd");
      await writeFile(
        winShim,
        "@echo off\r\nnode \"%~dp0\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js\" %*\r\n",
      );
      if (process.platform !== "win32") {
        await chmod(winPkg, 0o755);
        await chmod(path.join(winPkg, "package.json"), 0o644);
        await chmod(path.join(winPkg, "dist", "cli.js"), 0o755);
        await symlink(path.join(winPkg, "dist", "cli.js"), path.join(winNpm, "pi"));
      }
      assert.equal(
        piPackageDirForBinary(winShim, "win32", {
          verifyEntrypoint: true,
          home,
          cwd: home,
          env: { USERPROFILE: home, APPDATA: appData, LOCALAPPDATA: path.join(home, "AppData", "Local") },
        }),
        realpathSync(winPkg),
      );
      if (process.platform === "win32") {
        assert.equal(
          installedPiVersion({
            platform: "win32",
            home,
            cwd: home,
            env: { USERPROFILE: home, APPDATA: appData, LOCALAPPDATA: path.join(home, "AppData", "Local"), path: winNpm, PATHEXT: ".CMD;.EXE" },
          }),
          "1.8.0",
        );
      }
    });
  });

  it("confirms safe same-directory alternate Pi settings in syncBakedKeys without marking Pi unconfirmed", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-sync-safe-same-dir-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const altSettings = path.join(home, ".pi", "agent", "alt-settings.json");

      const onDefault = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onDefault.code, 0, onDefault.stderr);
      const onAlt = await runFireconnect(["pi", "on", "--settings-path", altSettings], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onAlt.code, 0, onAlt.stderr);

      const { syncBakedKeys } = await import("../../../lib/keys/sync.mjs");
      const prevPath = process.env.PATH;
      process.env.PATH = newBin;
      let result;
      try {
        result = await syncBakedKeys(home, "fw_rotated_safe_1234567890");
      } finally {
        process.env.PATH = prevPath;
      }
      assert.deepEqual(result.unconfirmed, []);
    });
  });

  it("scopes Azure piConfig ownership to canonical path and revokes snapshotless custom Azure via settings.defaultProvider", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-azure-scope-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const canonModelsPath = path.join(home, ".pi", "agent", "models.json");
      await mkdir(path.dirname(canonModelsPath), { recursive: true });
      await writeFile(
        canonModelsPath,
        JSON.stringify({ providers: { "fireworks-azure": { baseUrl: "https://user-owned.azure.example", apiKey: "user-az-key", models: [] } } }, null, 2),
      );

      const customSettings = path.join(home, "custom-az", "settings.json");
      const customModels = path.join(home, "custom-az", "models.json");
      const cfgAz = await runFireconnect(
        ["configure", "--provider", "azure", "--base-url", "https://example.services.ai.azure.com/models", "--api-key", "az-secret-key"],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(cfgAz.code, 0, cfgAz.stderr);
      const onCustomAz = await runFireconnect(
        ["pi", "on", "--azure", "--settings-path", customSettings],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(onCustomAz.code, 0, onCustomAz.stderr);

      // Remove custom snapshots so only settings.defaultProvider === "fireworks-azure" remains.
      const dataDir = path.join(home, ".nexus", "pi");
      const { backupPath, refreshPiCatalog } = await import("../../../lib/harnesses/pi/core.mjs");
      await rm(backupPath(dataDir, customModels, "models"), { force: true });
      await rm(backupPath(dataDir, customSettings, "settings"), { force: true });

      const prevPath = process.env.PATH;
      process.env.PATH = oldBin;
      try {
        await assert.rejects(
          refreshPiCatalog({
            settingsPath: customSettings,
            authPath: path.join(home, "custom-az", "auth.json"),
            modelsPath: customModels,
            dataDir,
            home,
          }),
          (err) => err?.code === "PI_PROJECT_TRUST_REVOKED",
        );
      } finally {
        process.env.PATH = prevPath;
      }
      // Snapshotless custom Azure was revoked, while unrelated user-owned canonical fireworks-azure stayed intact.
      const customAfter = await readFile(customModels, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(customAfter?.providers?.["fireworks-azure"], undefined);
      const canonAfter = JSON.parse(await readFile(canonModelsPath, "utf8"));
      assert.equal(canonAfter?.providers?.["fireworks-azure"]?.apiKey, "user-az-key");
    });
  });

  it("ignores symlinked or malformed canonical settings during upgrade when Nexus does not manage Pi", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-unrouted-symlink-", async (home) => {
      const target = path.join(home, "dotfiles-pi-settings.json");
      const canonSettings = path.join(home, ".pi", "agent", "settings.json");
      await mkdir(path.dirname(canonSettings), { recursive: true });
      await writeFile(target, "{ invalid json");
      await symlink(target, canonSettings);

      const { refreshPiCatalogForHome } = await import("../../../lib/harnesses/pi/upgrade-migrations.mjs");
      const changed = await refreshPiCatalogForHome(home);
      assert.equal(changed, false);
    });
  });

  it("revokes existing Fireworks credentials before Azure preflight fails on unsafe Pi", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-azure-preflight-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const onFw = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onFw.code, 0, onFw.stderr);
      const authPath = path.join(home, ".pi", "agent", "auth.json");
      assert.ok(JSON.parse(await readFile(authPath, "utf8")).fireworks);

      // Run `nexus pi on --azure` with no Azure config while Pi is unsafe: must revoke Fireworks before Azure preflight errors.
      const azRes = await runFireconnect(["pi", "on", "--azure"], { HOME: home, PATH: pathWithFixture(oldBin) });
      assert.notEqual(azRes.code, 0);
      assert.match(azRes.stderr, /project trust|0\.79\.0/i);
      const authAfter = await readFile(authPath, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(authAfter.fireworks, undefined);
    });
  });

  it("revokes legacy backup-only custom Pi credentials during syncBakedKeys and revokes route-changed snapshotless Azure", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-legacy-sync-azure-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });

      // 1) Legacy backup-only custom Pi config (removed from customPaths, only settings-backup.* remains).
      const customSettings = path.join(home, "legacy-pi", "settings.json");
      const customAuth = path.join(home, "legacy-pi", "auth.json");
      const onCustom = await runFireconnect(["pi", "on", "--settings-path", customSettings], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onCustom.code, 0, onCustom.stderr);
      await writeGlobalConfig(home, { harnesses: { pi: { enabled: false, customPaths: [] } } });

      const { syncBakedKeys } = await import("../../../lib/keys/sync.mjs");
      const prevPath = process.env.PATH;
      process.env.PATH = oldBin;
      let syncRes;
      try {
        syncRes = await syncBakedKeys(home, "fw_rotated_legacy_1234567890");
      } finally {
        process.env.PATH = prevPath;
      }
      assert.ok(syncRes.notes.some((note) => note.includes("Pi routing in") && note.includes("removed:")));
      const customAuthAfter = await readFile(customAuth, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(customAuthAfter.fireworks, undefined);

      // 2) Route-changed snapshotless custom Azure (tracked via profile.managedAzurePaths) + malformed auth.json.
      const azSettings = path.join(home, "az-changed", "settings.json");
      const azModels = path.join(home, "az-changed", "models.json");
      const azAuth = path.join(home, "az-changed", "auth.json");
      const cfgAz = await runFireconnect(
        ["configure", "--provider", "azure", "--base-url", "https://example.services.ai.azure.com/models", "--api-key", "az-secret-key"],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(cfgAz.code, 0, cfgAz.stderr);
      const onAz = await runFireconnect(["pi", "on", "--azure", "--settings-path", azSettings], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onAz.code, 0, onAz.stderr);
      // Switch route away from Azure, delete snapshots, and corrupt auth.json.
      await writeFile(azSettings, JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-sonnet" }, null, 2));
      await writeFile(azAuth, "{ invalid json");
      const dataDir = path.join(home, ".nexus", "pi");
      const { backupPath, refreshPiCatalog } = await import("../../../lib/harnesses/pi/core.mjs");
      await rm(backupPath(dataDir, azModels, "models"), { force: true });
      await rm(backupPath(dataDir, azSettings, "settings"), { force: true });

      process.env.PATH = oldBin;
      try {
        await assert.rejects(
          refreshPiCatalog({ settingsPath: azSettings, authPath: azAuth, modelsPath: azModels, dataDir, home }),
          (err) => err?.code === "PI_PROJECT_TRUST_REVOKED",
        );
      } finally {
        process.env.PATH = prevPath;
      }
      const azModelsAfter = await readFile(azModels, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(azModelsAfter?.providers?.["fireworks-azure"], undefined);
    });
  });

  it("revokes Azure-only Pi configs and sibling custom Pi configs during syncBakedKeys on trust failure", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-azure-sync-sibling-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });

      // Enable a sibling custom Fireworks Pi config (with another provider in auth.json) AND canonical Azure Pi config.
      const siblingDir = path.join(home, "sibling-pi");
      const siblingSettings = path.join(siblingDir, "settings.json");
      const siblingAuth = path.join(siblingDir, "auth.json");
      await mkdir(siblingDir, { recursive: true });
      await writeFile(siblingAuth, JSON.stringify({ openai: { type: "api_key", key: "sk-keep" } }) + "\n");
      const onSibling = await runFireconnect(["pi", "on", "--settings-path", siblingSettings], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onSibling.code, 0, onSibling.stderr);

      const cfgAz = await runFireconnect(
        ["configure", "--provider", "azure", "--base-url", "https://example.services.ai.azure.com/models", "--api-key", "az-secret-key"],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(cfgAz.code, 0, cfgAz.stderr);
      const onCanonAz = await runFireconnect(["pi", "on", "--azure"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onCanonAz.code, 0, onCanonAz.stderr);

      const { syncBakedKeys } = await import("../../../lib/keys/sync.mjs");
      const prevPath = process.env.PATH;
      process.env.PATH = oldBin;
      let result;
      try {
        result = await syncBakedKeys(home, "fw_rotated_az_sync_1234567890");
      } finally {
        process.env.PATH = prevPath;
      }
      assert.ok(result.notes.some((note) => note.includes("Pi routing removed:")), `got: ${JSON.stringify(result.notes)}`);
      assert.equal(result.unconfirmed.length, 0, `revoked sibling must not block key rotation: ${JSON.stringify(result.unconfirmed)}`);
      assert.equal(result.notes.some((note) => note.includes("Forgot Pi's config")), false, `unexpected note: ${JSON.stringify(result.notes)}`);
      const canonModelsAfter = await readFile(path.join(home, ".pi", "agent", "models.json"), "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(canonModelsAfter?.providers?.["fireworks-azure"], undefined);
      const siblingAuthAfter = await readFile(siblingAuth, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(siblingAuthAfter.fireworks, undefined);
      assert.equal(siblingAuthAfter.openai?.key, "sk-keep");
    });
  });

  it("handles malformed Azure models.json without mutating settings, reports status accurately on symlinked settings, and rejects unsafe env tool roots", { skip: process.platform === "win32" }, async () => {
    await withTempDir("fc-pi-c9-c10-nb2-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });

      // C9: malformed models.json fails cleanly before enablePiAzure mutates settings.json.
      const agentDir = path.join(home, ".pi", "agent");
      await mkdir(agentDir, { recursive: true });
      const settingsPath = path.join(agentDir, "settings.json");
      const modelsPath = path.join(agentDir, "models.json");
      await writeFile(settingsPath, JSON.stringify({ theme: "dark" }) + "\n");
      await writeFile(modelsPath, "{ malformed json");
      const cfgAz = await runFireconnect(
        ["configure", "--provider", "azure", "--base-url", "https://example.services.ai.azure.com/models", "--api-key", "az-secret-key"],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(cfgAz.code, 0, cfgAz.stderr);
      const badAzOn = await runFireconnect(["pi", "on", "--azure"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.notEqual(badAzOn.code, 0);
      const settingsAfterBadAz = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(settingsAfterBadAz.defaultProvider, undefined);
      assert.equal(settingsAfterBadAz.theme, "dark");

      // C10: unrouted user with dotfiles-symlinked settings.json gets provider=default and NO projectTrustIssue.
      await rm(modelsPath, { force: true });
      await rm(settingsPath, { force: true });
      const dotfilesSettings = path.join(home, "dotfiles-settings.json");
      await writeFile(dotfilesSettings, "{}\n");
      await symlink(dotfilesSettings, settingsPath);
      const unroutedStatus = await runFireconnect(["pi", "status", "--json"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(unroutedStatus.code, 0, unroutedStatus.stderr);
      const unroutedPayload = JSON.parse(unroutedStatus.stdout);
      assert.equal(unroutedPayload.provider, "default");
      assert.equal(unroutedPayload.projectTrustIssue, undefined);

      // NB2: NPM_CONFIG_PREFIX=$HOME must not exempt a bare $HOME/node_modules install when cwd is under $HOME.
      const homePkg = path.join(home, "node_modules", "@earendil-works", "pi-coding-agent");
      await mkdir(path.join(homePkg, "dist"), { recursive: true });
      await writeFile(
        path.join(homePkg, "package.json"),
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", bin: { pi: "dist/cli.js" } }),
      );
      await writeFile(path.join(homePkg, "dist", "cli.js"), "#!/usr/bin/env node\n", { mode: 0o755 });
      const homeBin = path.join(home, "bin");
      const homeSub = path.join(home, "sub");
      await mkdir(homeBin, { recursive: true });
      await mkdir(homeSub, { recursive: true });
      await symlink(path.join(homePkg, "dist", "cli.js"), path.join(homeBin, "pi"));
      assert.equal(
        installedPiVersion({
          env: { PATH: homeBin, NPM_CONFIG_PREFIX: home },
          home,
          root: home,
          cwd: homeSub,
        }),
        "",
      );
    });
  });

  it("enforces trust and revokes retained Fireworks key when auth.json loses managedBy", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-trust-missing-managedby-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const piDir = path.join(home, ".pi", "agent");
      const settingsPath = path.join(piDir, "settings.json");
      const authPath = path.join(piDir, "auth.json");
      const modelsPath = path.join(piDir, "models.json");
      await mkdir(piDir, { recursive: true });
      await writeFile(authPath, JSON.stringify({ openai: { type: "api_key", key: "sk-user-openai" } }));

      const onRes = await runFireconnect(["pi", "on"], {
        HOME: home,
        PATH: pathWithFixture(newBin),
      });
      assert.equal(onRes.code, 0, onRes.stderr);

      // Simulate Pi rewriting auth.json and stripping Nexus's managedBy marker.
      const rewritten = JSON.parse(await readFile(authPath, "utf8"));
      delete rewritten.fireworks.managedBy;
      await writeFile(authPath, JSON.stringify(rewritten, null, 2));

      await assert.rejects(
        () => refreshPiGatewayKey({
          authPath,
          settingsPath,
          modelsPath,
          dataDir: piDataDir(home),
          home,
          fireworksKey: "fw_managed_rotated_key",
          env: { PATH: pathWithFixture(oldBin) },
        }),
        (err) => err?.code === "PI_PROJECT_TRUST_REVOKED",
      );

      const afterAuth = JSON.parse(await readFile(authPath, "utf8"));
      assert.equal(afterAuth.fireworks, undefined);
      assert.equal(afterAuth.openai?.key, "sk-user-openai");
    });
  });

  it("warns in status on symlinked settings with stripped managedBy and validates custom-filename Azure configs in sync/upgrade", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-trust-status-and-azure-cfg-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const piDir = path.join(home, ".pi", "agent");
      const settingsPath = path.join(piDir, "settings.json");
      const authPath = path.join(piDir, "auth.json");
      await mkdir(piDir, { recursive: true });

      const onRes = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onRes.code, 0, onRes.stderr);

      // Strip managedBy and replace settings.json with a symlink.
      const rewritten = JSON.parse(await readFile(authPath, "utf8"));
      delete rewritten.fireworks.managedBy;
      await writeFile(authPath, JSON.stringify(rewritten, null, 2));
      const target = path.join(home, "dotfiles-settings.json");
      await writeFile(target, await readFile(settingsPath, "utf8"));
      await rm(settingsPath, { force: true });
      await symlink(target, settingsPath);

      const statusRes = await runFireconnect(["pi", "status", "--json"], {
        HOME: home,
        PATH: pathWithFixture(newBin),
      });
      assert.equal(statusRes.code, 0, statusRes.stderr);
      const statusJson = JSON.parse(statusRes.stdout);
      assert.equal(statusJson.provider, "fireworks");
      assert.ok(statusJson.projectTrustIssue, "expected projectTrustIssue on symlinked routed settings even without managedBy");

      // Clear canonical settings symlink before enabling the custom-filename Azure config.
      await rm(settingsPath, { force: true });
      await rm(authPath, { force: true });

      // Custom-filename Azure config with a custom --data-dir (no canonical backup).
      await writeGlobalConfig(home, { azure: { apiKey: AZURE_KEY, baseUrl: AZURE_ENDPOINT } });
      const customDir = path.join(home, "custom-az");
      const customSettings = path.join(customDir, "custom.json");
      const customModels = path.join(customDir, "models.json");
      const customDataDir = path.join(home, "custom-data");
      await mkdir(customDir, { recursive: true });
      const azRes = await runFireconnect(
        [
          "pi", "on", "--azure",
          "--settings-path", customSettings,
          "--data-dir", customDataDir,
        ],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(azRes.code, 0, azRes.stderr);

      // Set defaultProjectTrust="always" on custom.json while leaving sibling settings.json safe.
      await writeFile(path.join(customDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "prompt" }));
      const customCfg = JSON.parse(await readFile(customSettings, "utf8"));
      customCfg.defaultProjectTrust = "always";
      await writeFile(customSettings, JSON.stringify(customCfg, null, 2));
      await writeGlobalConfig(home, {});

      const prevPath = process.env.PATH;
      process.env.PATH = pathWithFixture(newBin);
      try {
        const syncRes = await syncBakedKeys(home, "fw_rotated_key_12345");
        assert.ok(syncRes.notes.some((n) => n.includes("Pi routing") && n.includes("removed")), `expected Pi routing removed note, got: ${JSON.stringify(syncRes.notes)}`);
      } finally {
        process.env.PATH = prevPath;
      }
      const modelsAfter = await readFile(customModels, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(modelsAfter?.providers?.["fireworks-azure"], undefined);

      // Re-enable custom-filename Azure config and verify upgrade migration checks custom.json too.
      await writeFile(customSettings, JSON.stringify({}));
      await writeGlobalConfig(home, { azure: { apiKey: AZURE_KEY, baseUrl: AZURE_ENDPOINT } });
      const azRes2 = await runFireconnect(
        [
          "pi", "on", "--azure",
          "--settings-path", customSettings,
          "--data-dir", customDataDir,
        ],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(azRes2.code, 0, azRes2.stderr);
      const customCfg2 = JSON.parse(await readFile(customSettings, "utf8"));
      customCfg2.defaultProjectTrust = "always";
      await writeFile(customSettings, JSON.stringify(customCfg2, null, 2));
      await writeGlobalConfig(home, {});

      process.env.PATH = pathWithFixture(newBin);
      try {
        const migNotes = await runHarnessForwardMigrations(home);
        assert.ok(migNotes.some((n) => n.includes("Pi routing") && n.includes("removed")), `expected Pi routing removed note, got: ${JSON.stringify(migNotes)}`);
      } finally {
        process.env.PATH = prevPath;
      }
      const modelsAfterMig = await readFile(customModels, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(modelsAfterMig?.providers?.["fireworks-azure"], undefined);
    });
  });

  it("enforces trust for recorded custom Fireworks routes without snapshots/managedBy and fails closed on malformed auth.json", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-trust-custom-lost-meta-", async (home) => {
      const oldBin = await createPiPackageFixture(home, { version: "0.73.1" });
      const customDir = path.join(home, "custom-fw");
      const customSettings = path.join(customDir, "settings.json");
      const customAuth = path.join(customDir, "auth.json");
      await mkdir(customDir, { recursive: true });
      await writeFile(customSettings, JSON.stringify({ defaultProvider: "fireworks" }, null, 2));
      await writeFile(
        customAuth,
        JSON.stringify({
          fireworks: { type: "api_key", key: "fw_retained_custom_key" },
          openai: { type: "api_key", key: "sk-user-openai" },
        }, null, 2),
      );
      await writeGlobalConfig(home, {
        harnesses: {
          pi: {
            enabled: false,
            customPaths: [{ settingsPath: customSettings }],
          },
        },
      });

      await assert.rejects(
        () => refreshPiGatewayKey({
          authPath: customAuth,
          settingsPath: customSettings,
          home,
          fireworksKey: "fw_new_key_12345",
          env: { ...process.env, HOME: home, PATH: pathWithFixture(oldBin) },
        }),
        (err) => err?.code === "PI_PROJECT_TRUST_REVOKED",
      );
      const afterAuth = JSON.parse(await readFile(customAuth, "utf8"));
      assert.equal(afterAuth.fireworks, undefined);
      assert.equal(afterAuth.openai?.key, "sk-user-openai");

      // Malformed auth.json with durable custom-path ownership must not falsely report revoked (re-seed customPaths after revocation cleared it).
      await writeGlobalConfig(home, {
        harnesses: {
          pi: {
            enabled: false,
            customPaths: [{ settingsPath: customSettings }],
          },
        },
      });
      await writeFile(customAuth, "{ malformed json");
      await assert.rejects(
        () => refreshPiGatewayKey({
          authPath: customAuth,
          settingsPath: customSettings,
          home,
          fireworksKey: "fw_new_key_12345",
          env: { ...process.env, HOME: home, PATH: pathWithFixture(oldBin) },
        }),
        (err) => err?.code === "PI_PROJECT_TRUST_FAILED",
      );
    });
  });

  it("preserves user auth.fireworks on Azure trust failure and first-time custom on, keeps healthy custom Azure confirmed in sync, and revokes stripped custom Fireworks in refreshPiCatalog", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-trust-pass20-regressions-", async (home) => {
      await loginHome(home);
      const newBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      await writeGlobalConfig(home, {
        azure: { apiKey: AZURE_KEY, baseUrl: AZURE_ENDPOINT },
      });

      // C12 + C13(1): Healthy custom Azure Pi with a pre-existing user-owned non-Nexus auth.fireworks.
      const azDir = path.join(home, "custom-az-user-fw");
      const azSettings = path.join(azDir, "settings.json");
      const azAuth = path.join(azDir, "auth.json");
      const azModels = path.join(azDir, "models.json");
      await mkdir(azDir, { recursive: true });
      await writeFile(azSettings, JSON.stringify({ defaultProvider: "anthropic" }, null, 2));
      await writeFile(azAuth, JSON.stringify({ fireworks: { type: "api_key", key: "fw_user_own_key" } }, null, 2));

      const azOn = await runFireconnect(
        ["pi", "on", "--azure", "--settings-path", azSettings],
        { HOME: home, PATH: pathWithFixture(newBin) },
      );
      assert.equal(azOn.code, 0, azOn.stderr);

      // C12: syncBakedKeys on safe Pi must NOT mark healthy custom Azure Pi unconfirmed.
      const { syncBakedKeys } = await import("../../../lib/keys/sync.mjs");
      const prevPath = process.env.PATH;
      process.env.PATH = pathWithFixture(newBin);
      let safeSync;
      try {
        safeSync = await syncBakedKeys(home, "fw_rotated_safe_123456");
      } finally {
        process.env.PATH = prevPath;
      }
      assert.equal(safeSync.unconfirmed.length, 0, `expected 0 unconfirmed, got: ${JSON.stringify(safeSync.unconfirmed)}`);

      // C13(1): On unsafe Pi, Azure trust revocation removes fireworks-azure but preserves the user's own auth.fireworks.
      process.env.PATH = pathWithFixture(oldBin);
      try {
        await syncBakedKeys(home, "fw_rotated_unsafe_123456");
      } finally {
        process.env.PATH = prevPath;
      }
      const azModelsAfter = await readFile(azModels, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(azModelsAfter?.providers?.["fireworks-azure"], undefined);
      const azAuthAfter = JSON.parse(await readFile(azAuth, "utf8"));
      assert.equal(azAuthAfter.fireworks?.key, "fw_user_own_key");

      // C13(2): First-time `nexus pi on --settings-path` against unsafe Pi must NOT delete pre-existing user auth.fireworks.
      const firstDir = path.join(home, "first-time-custom");
      const firstSettings = path.join(firstDir, "settings.json");
      const firstAuth = path.join(firstDir, "auth.json");
      await mkdir(firstDir, { recursive: true });
      await writeFile(firstSettings, JSON.stringify({ defaultProvider: "anthropic" }, null, 2));
      await writeFile(firstAuth, JSON.stringify({ fireworks: { type: "api_key", key: "fw_user_first_time" } }, null, 2));

      const firstOn = await runFireconnect(
        ["pi", "on", "--settings-path", firstSettings],
        { HOME: home, PATH: pathWithFixture(oldBin) },
      );
      assert.notEqual(firstOn.code, 0);
      const firstAuthAfter = JSON.parse(await readFile(firstAuth, "utf8"));
      assert.equal(firstAuthAfter.fireworks?.key, "fw_user_first_time");

      // C14: refreshPiCatalog revokes stripped-managedBy Fireworks key on a recorded customPaths config after route change.
      const migDir = path.join(home, "mig-custom-fw");
      const migSettings = path.join(migDir, "settings.json");
      const migAuth = path.join(migDir, "auth.json");
      const migModels = path.join(migDir, "models.json");
      await mkdir(migDir, { recursive: true });
      await writeFile(migSettings, JSON.stringify({ defaultProvider: "anthropic" }, null, 2));
      await writeFile(migAuth, JSON.stringify({ fireworks: { type: "api_key", key: "fw_stripped_mig_key" } }, null, 2));
      await writeGlobalConfig(home, {
        harnesses: {
          pi: {
            enabled: false,
            customPaths: [{ settingsPath: migSettings }],
          },
        },
      });

      const { refreshPiCatalog } = await import("../../../lib/harnesses/pi/core.mjs");
      process.env.PATH = pathWithFixture(oldBin);
      try {
        await assert.rejects(
          () => refreshPiCatalog({
            settingsPath: migSettings,
            authPath: migAuth,
            modelsPath: migModels,
            dataDir: path.join(home, ".nexus", "pi"),
            home,
          }),
          (err) => err?.code === "PI_PROJECT_TRUST_REVOKED",
        );
      } finally {
        process.env.PATH = prevPath;
      }
      const migAuthAfter = await readFile(migAuth, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(migAuthAfter.fireworks, undefined);
    });
  });

  it("restores or unlinks snapshot-backed malformed auth.json byte-safely on trust failure", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-trust-malformed-auth-snapshot-", async (home) => {
      await loginHome(home);
      const safeBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const authPath = path.join(home, ".pi", "agent", "auth.json");
      const settingsPath = path.join(home, ".pi", "agent", "settings.json");
      const modelsPath = path.join(home, ".pi", "agent", "models.json");
      const dataDir = path.join(home, ".nexus", "pi");

      // Case 1: pre-existing user auth.json is restored byte-for-byte when malformed.
      await mkdir(path.dirname(authPath), { recursive: true });
      const preExisting = JSON.stringify({ anthropic: { type: "api_key", key: "sk-ant-user" } }, null, 2);
      await writeFile(authPath, preExisting);
      const on1 = await runFireconnect(["pi", "on"], {
        HOME: home,
        PATH: pathWithFixture(safeBin),
      });
      assert.equal(on1.code, 0, on1.stderr);
      await writeFile(authPath, "{ \"fireworks\": \"fw_snap_corrupt_1\", broken");
      await assert.rejects(
        () => refreshPiGatewayKey({
          settingsPath,
          authPath,
          modelsPath,
          dataDir,
          home,
          fireworksKey: "fw_rotated",
          env: { ...process.env, PATH: pathWithFixture(oldBin), HOME: home },
        }),
        (err) => err?.code === "PI_PROJECT_TRUST_REVOKED",
      );
      assert.equal(await readFile(authPath, "utf8"), preExisting);

      // Case 2: auth.json created by Nexus (snapshot existed: false) is unlinked when malformed.
      await rm(authPath, { force: true });
      const on2 = await runFireconnect(["pi", "on"], {
        HOME: home,
        PATH: pathWithFixture(safeBin),
      });
      assert.equal(on2.code, 0, on2.stderr);
      await writeFile(authPath, "{ \"fireworks\": \"fw_snap_corrupt_2\", broken");
      await assert.rejects(
        () => refreshPiGatewayKey({
          settingsPath,
          authPath,
          modelsPath,
          dataDir,
          home,
          fireworksKey: "fw_rotated_2",
          env: { ...process.env, PATH: pathWithFixture(oldBin), HOME: home },
        }),
        (err) => err?.code === "PI_PROJECT_TRUST_REVOKED",
      );
      assert.equal(await readFile(authPath, "utf8").catch(() => null), null);
    });
  });

  it("handles malformed managed models.json byte-safely with snapshot and fails closed without snapshot (C15)", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-trust-malformed-models-", async (home) => {
      await loginHome(home);
      const safeBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const authPath = path.join(home, ".pi", "agent", "auth.json");
      const settingsPath = path.join(home, ".pi", "agent", "settings.json");
      const modelsPath = path.join(home, ".pi", "agent", "models.json");
      const dataDir = path.join(home, ".nexus", "pi");

      // Case 1: Azure-only Pi with pre-existing models.json snapshot restores byte-for-byte when malformed.
      await mkdir(path.dirname(modelsPath), { recursive: true });
      const preExistingModels = JSON.stringify({ providers: { custom: { baseUrl: "https://example.test" } } }, null, 2);
      await writeFile(modelsPath, preExistingModels);
      const cfgAz = await runFireconnect(
        ["configure", "--provider", "azure", "--base-url", "https://example.services.ai.azure.com/models", "--api-key", "az-test-key"],
        { HOME: home, PATH: pathWithFixture(safeBin) },
      );
      assert.equal(cfgAz.code, 0, cfgAz.stderr);
      const azOn = await runFireconnect(["pi", "on", "--azure"], {
        HOME: home,
        PATH: pathWithFixture(safeBin),
      });
      assert.equal(azOn.code, 0, azOn.stderr);
      await writeFile(modelsPath, "{ \"fireworks-azure\": \"az-test-key\", broken");
      await assert.rejects(
        () => refreshPiGatewayKey({
          settingsPath,
          authPath,
          modelsPath,
          dataDir,
          home,
          fireworksKey: "fw_rotated",
          env: { ...process.env, PATH: pathWithFixture(oldBin), HOME: home },
        }),
        (err) => err?.code === "PI_PROJECT_TRUST_REVOKED",
      );
      assert.equal(await readFile(modelsPath, "utf8"), preExistingModels);

      // Case 2: Malformed managed models.json WITHOUT a snapshot fails closed (PI_PROJECT_TRUST_FAILED)
      // and does not clear harnesses.pi.enabled.
      const fwOn = await runFireconnect(["pi", "on"], {
        HOME: home,
        PATH: pathWithFixture(safeBin),
      });
      assert.equal(fwOn.code, 0, fwOn.stderr);
      // Remove all snapshots so models.json cannot be restored from backup.
      for (const name of await readdir(dataDir)) {
        if (name.includes("-backup.")) {
          await rm(path.join(dataDir, name), { force: true });
        }
      }
      await writeFile(modelsPath, "{ \"providers\": { \"fireworks\": { \"headers\": { \"x-openai-api-key\": \"sk-secret\" } }, broken");
      await assert.rejects(
        () => refreshPiGatewayKey({
          settingsPath,
          authPath,
          modelsPath,
          dataDir,
          home,
          fireworksKey: "fw_rotated_2",
          env: { ...process.env, PATH: pathWithFixture(oldBin), HOME: home },
        }),
        (err) => err?.code === "PI_PROJECT_TRUST_FAILED",
      );
      const cfgAfterFail = await readGlobalConfig(home);
      assert.equal(cfgAfterFail?.harnesses?.pi?.enabled, true);
      const settingsAfterFail = await readFile(settingsPath, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.notEqual(settingsAfterFail?.defaultProvider, "fireworks");
    });
  });

  it("retains custom-path ownership, restores pre-existing user credentials, and removes original snapshots when --data-dir changes on retry (C17)", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-trust-datadir-change-", async (home) => {
      await loginHome(home);
      const safeBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const customDir = path.join(home, "custom-pi");
      const customSettings = path.join(customDir, "settings.json");
      const customAuth = path.join(customDir, "auth.json");
      const customModels = path.join(customDir, "models.json");
      const altDataDir = path.join(home, "alt-data-dir");
      await mkdir(customDir, { recursive: true });
      // Pre-existing user-owned Fireworks auth + models entry that must be restored (not clobbered).
      await writeFile(customAuth, JSON.stringify({ fireworks: { type: "api_key", key: "fw_user_original_key" } }));
      await writeFile(customModels, JSON.stringify({
        providers: {
          fireworks: { baseUrl: "https://user-custom.example/v1", apiKey: "USER_KEY", models: [] },
        },
      }));

      const on1 = await runFireconnect(["pi", "on", "--settings-path", customSettings], {
        HOME: home,
        PATH: pathWithFixture(safeBin),
      });
      assert.equal(on1.code, 0, on1.stderr);

      const retry = await runFireconnect(
        ["pi", "on", "--settings-path", customSettings, "--data-dir", altDataDir],
        { HOME: home, PATH: pathWithFixture(oldBin) },
      );
      assert.notEqual(retry.code, 0);
      const authAfter = await readFile(customAuth, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(authAfter.fireworks?.key, "fw_user_original_key");
      const modelsAfter = await readFile(customModels, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(modelsAfter.providers?.fireworks?.baseUrl, "https://user-custom.example/v1");
      const origBackups = (await readdir(path.join(home, ".nexus", "pi")).catch(() => []))
        .filter((name) => /-backup\./.test(name));
      assert.deepEqual(origBackups, []);
    });
  });

  it("revokes unsafe Pi credentials in `nexus pi on` even when auth.json or models.json is malformed (C18)", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-trust-c18-malformed-", async (home) => {
      await loginHome(home);
      const safeBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const siblingDir = path.join(home, "sibling-pi");
      const siblingSettings = path.join(siblingDir, "settings.json");
      const siblingAuth = path.join(siblingDir, "auth.json");

      // Enable both canonical and sibling Pi configs on safe Pi.
      const onCanonical = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(safeBin) });
      assert.equal(onCanonical.code, 0, onCanonical.stderr);
      const onSibling = await runFireconnect(["pi", "on", "--settings-path", siblingSettings], {
        HOME: home,
        PATH: pathWithFixture(safeBin),
      });
      assert.equal(onSibling.code, 0, onSibling.stderr);

      // Corrupt canonical auth.json and run `nexus pi on` under unsafe Pi.
      const canonicalAuth = path.join(home, ".pi", "agent", "auth.json");
      await writeFile(canonicalAuth, "{not valid json");
      const retry1 = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(oldBin) });
      assert.notEqual(retry1.code, 0);
      assert.match(retry1.stderr, /project trust|0\.79\.0|0\.73\.1/i);
      const siblingAuthAfter = await readFile(siblingAuth, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(siblingAuthAfter.fireworks, undefined);

      // Re-enable canonical on safe Pi, corrupt models.json, and verify `nexus pi on` still revokes canonical auth.json.
      const onCanonical2 = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(safeBin) });
      assert.equal(onCanonical2.code, 0, onCanonical2.stderr);
      const canonicalModels = path.join(home, ".pi", "agent", "models.json");
      await writeFile(canonicalModels, "{broken models");
      const retry2 = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(oldBin) });
      assert.notEqual(retry2.code, 0);
      assert.match(retry2.stderr, /project trust|0\.79\.0|0\.73\.1/i);
      const canonicalAuthAfter = await readFile(canonicalAuth, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(canonicalAuthAfter.fireworks, undefined);
    });
  });

  it("preserves pre-existing user auth/models restored in Pass 1 during same-directory sibling revocation (C19)", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-trust-c19-same-dir-", async (home) => {
      await loginHome(home);
      const safeBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const piDir = path.join(home, ".pi", "agent");
      const canonicalSettings = path.join(piDir, "settings.json");
      const altSettings = path.join(piDir, "alt-settings.json");
      const sharedAuth = path.join(piDir, "auth.json");
      const sharedModels = path.join(piDir, "models.json");
      await mkdir(piDir, { recursive: true });
      await writeFile(canonicalSettings, JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-sonnet-4" }, null, 2));
      await writeFile(altSettings, JSON.stringify({ defaultProvider: "openai", defaultModel: "gpt-4o" }, null, 2));
      await writeFile(sharedAuth, JSON.stringify({ fireworks: { type: "api_key", key: "fw_user_same_dir_key" } }, null, 2));
      await writeFile(sharedModels, JSON.stringify({
        providers: {
          fireworks: { baseUrl: "https://user-same-dir.example/v1", api: "openai-completions", models: [] },
        },
      }, null, 2));

      // Enable both canonical and same-directory alt settings on safe Pi.
      const onCanonical = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(safeBin) });
      assert.equal(onCanonical.code, 0, onCanonical.stderr);
      const onAlt = await runFireconnect(["pi", "on", "--settings-path", altSettings], {
        HOME: home,
        PATH: pathWithFixture(safeBin),
      });
      assert.equal(onAlt.code, 0, onAlt.stderr);

      // Trigger trust-failure sweep targeting alt-settings.json (Pass 1) + canonical settings.json (Pass 2).
      const retry = await runFireconnect(["pi", "on", "--settings-path", altSettings], {
        HOME: home,
        PATH: pathWithFixture(oldBin),
      });
      assert.notEqual(retry.code, 0);
      assert.match(retry.stderr, /project trust|0\.79\.0|0\.73\.1/i);

      const authAfter = JSON.parse(await readFile(sharedAuth, "utf8"));
      assert.equal(authAfter.fireworks?.key, "fw_user_same_dir_key");
      const modelsAfter = JSON.parse(await readFile(sharedModels, "utf8"));
      assert.equal(modelsAfter.providers?.fireworks?.baseUrl, "https://user-same-dir.example/v1");
      const canonicalSettingsAfter = JSON.parse(await readFile(canonicalSettings, "utf8"));
      assert.equal(canonicalSettingsAfter.defaultProvider, "anthropic");
      const altSettingsAfter = JSON.parse(await readFile(altSettings, "utf8"));
      assert.equal(altSettingsAfter.defaultProvider, "openai");
    });
  });

  it("defers clearing harnesses.pi.enabled until canonical revocation finishes (C16) and detects unreadable auth/BYOK status (NB2)", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-trust-c16-nb2-", async (home) => {
      await loginHome(home);
      const safeBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const oldBin = await createPiPackageFixture(home, { scope: "@mariozechner", version: "0.73.1" });
      const canonicalSettings = path.join(home, ".pi", "agent", "settings.json");
      const canonicalAuth = path.join(home, ".pi", "agent", "auth.json");
      const canonicalModels = path.join(home, ".pi", "agent", "models.json");
      const customDir = path.join(home, "custom-pi");
      const customSettings = path.join(customDir, "settings.json");
      const customAuth = path.join(customDir, "auth.json");
      const dataDir = path.join(home, ".nexus", "pi");

      // Enable canonical Pi and a custom Pi config.
      assert.equal((await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(safeBin) })).code, 0);
      assert.equal((await runFireconnect(["pi", "on", "--settings-path", customSettings], { HOME: home, PATH: pathWithFixture(safeBin) })).code, 0);

      // Strip canonical snapshots, drift canonical defaultProvider, and strip managedBy on canonical auth.json
      // so canonical Pi relies solely on harnesses.pi.enabled === true for ownership.
      for (const name of await readdir(dataDir)) {
        if (name.includes("-backup.")) {
          await rm(path.join(dataDir, name), { force: true });
        }
      }
      await writeFile(canonicalSettings, JSON.stringify({ defaultProvider: "anthropic" }));
      await writeFile(canonicalAuth, JSON.stringify({ fireworks: { type: "api_key", key: "fw_canonical_stripped" } }));

      // Trigger trust failure from the custom --settings-path; canonical must still be revoked.
      await assert.rejects(
        () => refreshPiGatewayKey({
          settingsPath: customSettings,
          authPath: customAuth,
          dataDir,
          home,
          fireworksKey: "fw_rotated",
          env: { ...process.env, PATH: pathWithFixture(oldBin), HOME: home },
        }),
        (err) => err?.code === "PI_PROJECT_TRUST_REVOKED",
      );
      const canonicalAuthAfter = await readFile(canonicalAuth, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(canonicalAuthAfter.fireworks, undefined);
      const cfgAfter = await readGlobalConfig(home);
      assert.equal(cfgAfter?.harnesses?.pi?.enabled, false);

      // NB2: inferPiProviderWhenSettingsUnreadable returns "fireworks" when auth.json is unreadable
      // with durable Fireworks ownership, or when only BYOK headers remain in models.json.
      const { inferPiProviderWhenSettingsUnreadable } = await import("../../../lib/harnesses/pi/core.mjs");
      await writeGlobalConfig(home, { harnesses: { pi: { enabled: true, provider: "fireworks" } } });
      await writeFile(canonicalAuth, "{ broken-auth");
      assert.equal(
        await inferPiProviderWhenSettingsUnreadable({
          settingsPath: canonicalSettings,
          authPath: canonicalAuth,
          modelsPath: canonicalModels,
          dataDir,
          home,
        }),
        "fireworks",
      );
      await writeFile(canonicalAuth, JSON.stringify({}));
      await writeFile(canonicalModels, "{ broken-models");
      assert.equal(
        await inferPiProviderWhenSettingsUnreadable({
          settingsPath: canonicalSettings,
          authPath: canonicalAuth,
          modelsPath: canonicalModels,
          dataDir,
          home,
        }),
        "fireworks",
      );
    });
  });
});
