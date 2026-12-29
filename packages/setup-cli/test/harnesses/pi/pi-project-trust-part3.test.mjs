import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { readGlobalConfig, writeGlobalConfig } from "../../../lib/config/global-config.mjs";
import { backupPath, piDataDir, refreshPiGatewayKey } from "../../../lib/harnesses/pi/core.mjs";
import {
  installedPiVersion,
  piPackageDirForBinary,
} from "../../../lib/harnesses/pi/pi-version.mjs";
import { syncBakedKeys } from "../../../lib/keys/sync.mjs";
import { runFireconnect } from "../../helpers.mjs";
import {
  AZURE_ENDPOINT,
  AZURE_KEY,
  withTempDir,
  createPiPackageFixture,
  pathWithFixture,
  runIsolatedForwardMigrations,
  loginHome,
} from "./pi-project-trust-test-helpers.mjs";

describe("Pi project-trust version gate", () => {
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

      const migNotes = await runIsolatedForwardMigrations(home, newBin);
      assert.ok(migNotes.some((n) => n.includes("Pi routing") && n.includes("removed")), `expected Pi routing removed note, got: ${JSON.stringify(migNotes)}`);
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
      await writeFile(azAuth, "{}");
      process.env.PATH = pathWithFixture(oldBin);
      try {
        await syncBakedKeys(home, "fw_rotated_unsafe_123456");
      } finally {
        process.env.PATH = prevPath;
      }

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

  it("retains custom-path ownership and redacts recovery snapshots when --data-dir changes on retry (C17)", { skip: process.platform === "win32" }, async () => {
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
      assert.equal(authAfter.fireworks, undefined);
      const modelsAfter = await readFile(customModels, "utf8").then((raw) => JSON.parse(raw)).catch(() => ({}));
      assert.equal(modelsAfter.providers?.fireworks?.baseUrl, "https://user-custom.example/v1");
      assert.equal(modelsAfter.providers?.fireworks?.apiKey, undefined);
      const originalDir = piDataDir(home);
      const authBackup = JSON.parse(await readFile(path.join(originalDir, "revoked", path.basename(backupPath(originalDir, customAuth, "auth"))), "utf8"));
      assert.equal(JSON.parse(authBackup.snapshot.raw).fireworks, undefined);
      const modelsBackup = JSON.parse(await readFile(path.join(originalDir, "revoked", path.basename(backupPath(originalDir, customModels, "models"))), "utf8"));
      assert.equal(JSON.parse(modelsBackup.snapshot.raw).providers?.fireworks?.apiKey, undefined);
      assert.equal(JSON.parse(modelsBackup.snapshot.raw).providers?.fireworks?.baseUrl, "https://user-custom.example/v1");
      await assert.rejects(readFile(backupPath(originalDir, customSettings, "settings"), "utf8"), { code: "ENOENT" });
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

  it("preserves shared user settings and redacts recovery during same-directory sibling revocation (C19)", { skip: process.platform === "win32" }, async () => {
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
      assert.equal(authAfter.fireworks, undefined);
      await assert.rejects(readFile(backupPath(piDataDir(home), sharedAuth, "auth"), "utf8"), { code: "ENOENT" });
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
