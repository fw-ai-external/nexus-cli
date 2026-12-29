import assert from "node:assert/strict";
import { chmod, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { readGlobalConfig, writeGlobalConfig } from "../../../lib/config/global-config.mjs";
import {
  assertPiProjectTrustForPaths,
  backupPath,
  piDataDir,
} from "../../../lib/harnesses/pi/core.mjs";
import { installedPiVersion } from "../../../lib/harnesses/pi/pi-version.mjs";
import { setSecret } from "../../../lib/keys/secret-store.mjs";
import { syncBakedKeys } from "../../../lib/keys/sync.mjs";
import { runFireconnect, withIsolatedProfileEnv } from "../../helpers.mjs";
import {
  TEST_KEY,
  AZURE_ENDPOINT,
  AZURE_KEY,
  withTempDir,
  createPiPackageFixture,
  pathWithFixture,
  runIsolatedForwardMigrations,
  loginHome,
} from "./pi-project-trust-test-helpers.mjs";

describe("Pi project-trust version gate", () => {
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

  for (const { trustedAtSync, azure } of [
    { trustedAtSync: false, azure: false },
    { trustedAtSync: true, azure: false },
    { trustedAtSync: true, azure: true },
  ]) {
    it(`revokes hashless Pi auth when trust fails ${trustedAtSync ? "after" : "during"} key sync (${azure ? "Azure" : "Fireworks"})`, { skip: process.platform === "win32" }, async () => {
      await withTempDir("pi-sync-retiring-key-", async (home) => {
        const keyEnv = { NEXUS_SECRET_STORE: "", NEXUS_KEY_STORAGE: "file", KEYRING_FILE_MASTER_KEY: "a".repeat(64) };
        await loginHome(home, keyEnv);
        const safeBin = await createPiPackageFixture(home);
        const unsafeBin = await createPiPackageFixture(home, { version: "0.73.1" });
        const authPath = path.join(home, ".pi", "agent", "auth.json");
        const userAuth = { openrouter: { type: "oauth", access: "example-access" } };
        const args = ["pi", "on"];
        if (azure) {
          args.push("--azure");
          await writeGlobalConfig(home, { azure: { apiKey: AZURE_KEY, baseUrl: AZURE_ENDPOINT } });
        }
        const on = await runFireconnect(args, { HOME: home, PATH: pathWithFixture(safeBin), ...keyEnv });
        assert.equal(on.code, 0, on.stderr);
        const backup = backupPath(piDataDir(home), authPath, "auth");
        const { written, ...legacy } = JSON.parse(await readFile(backup, "utf8"));
        if (azure) {
          assert.equal(written, undefined);
        } else {
          assert.ok(written);
          await writeFile(backup, JSON.stringify(legacy));
        }
        await writeFile(authPath, JSON.stringify({ ...userAuth, fireworks: { type: "api_key", key: TEST_KEY } }));

        await withIsolatedProfileEnv(home, async () => {
          const syncEnv = { ...keyEnv, PATH: pathWithFixture(trustedAtSync ? safeBin : unsafeBin) };
          const previous = Object.fromEntries(Object.keys(syncEnv).map((key) => [key, process.env[key]]));
          Object.assign(process.env, syncEnv);
          try {
            const rotated = "fw_test_rotated_key_12345";
            await setSecret(rotated, home);
            const result = await syncBakedKeys(home, rotated, { previousKey: TEST_KEY });
            if (trustedAtSync) {
              const syncedAuth = JSON.parse(await readFile(authPath, "utf8"));
              await assert.rejects(assertPiProjectTrustForPaths({
                home,
                authPath,
                settingsPath: path.join(path.dirname(authPath), "settings.json"),
                env: { ...process.env, PATH: pathWithFixture(unsafeBin) },
              }), { code: "PI_PROJECT_TRUST_REVOKED" });
              assert.deepEqual(syncedAuth, { ...userAuth, fireworks: { type: "api_key", key: rotated } });
              assert.deepEqual(result.unconfirmed, []);
            } else {
              assert.ok(result.notes.some((note) => note.startsWith("Pi routing removed:")), result.notes.join("\n"));
            }
            assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), userAuth);
          } finally {
            for (const [key, value] of Object.entries(previous)) {
              if (value === undefined) delete process.env[key];
              else process.env[key] = value;
            }
          }
        });
      });
    });
  }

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

  it("restores pre-existing provider settings without their saved credentials on trust-failure revocation", { skip: process.platform === "win32" }, async () => {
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

      await writeFile(modelsPath, JSON.stringify(preExisting, null, 2));
      const onUnsafe = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(oldBin) });
      assert.notEqual(onUnsafe.code, 0);

      const restored = JSON.parse(await readFile(modelsPath, "utf8"));
      const { apiKey: _savedKey, ...azureSettings } = preExisting.providers["fireworks-azure"];
      assert.deepEqual(restored, { providers: { ...preExisting.providers, "fireworks-azure": azureSettings } });
      const active = backupPath(piDataDir(home), modelsPath, "models");
      await assert.rejects(readFile(active, "utf8"), { code: "ENOENT" });
      const snapshot = JSON.parse(await readFile(path.join(path.dirname(active), "revoked", path.basename(active)), "utf8"));
      assert.deepEqual(JSON.parse(snapshot.snapshot.raw), restored);

      const edited = { ...restored, providers: { ...restored.providers, openai: { models: [{ id: "example-new" }] } } };
      const editedRaw = JSON.stringify(edited);
      await writeFile(modelsPath, editedRaw);
      const onAgain = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(onAgain.code, 0, onAgain.stderr);
      const off = await runFireconnect(["pi", "off"], { HOME: home, PATH: pathWithFixture(newBin) });
      assert.equal(off.code, 0, off.stderr);
      assert.equal(await readFile(modelsPath, "utf8"), editedRaw);
    });
  });

  for (const [reason, version, trust, expectedIssue] of [
    ["project trust changes to always", "1.8.0", "always", /defaultProjectTrust/],
    ["the installed Pi version is unsupported", "0.73.1", "ask", /Pi 0\.73\.1 automatically runs/],
    ["the installed Pi version is unknown", null, "ask", /Could not determine the installed Pi version/],
  ]) it(`withholds saved Fireworks credentials and redacts recovery when ${reason}`, { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-unsafe-trust-recovery-", async (home) => {
      await loginHome(home);
      const bin = await createPiPackageFixture(home);
      const env = { HOME: home, PATH: pathWithFixture(bin) };
      const agent = path.join(home, ".pi", "agent");
      const authPath = path.join(agent, "auth.json");
      const settingsPath = path.join(agent, "settings.json");
      const modelsPath = path.join(agent, "models.json");
      const savedAuth = { fireworks: { type: "api_key", key: "fw_before_nexus" }, anthropic: { type: "api_key", key: "example-other" } };
      const savedModels = { providers: { fireworks: { apiKey: "fw_before_nexus", headers: { "X-Example": "example-secret" }, models: [] } } };
      await mkdir(agent, { recursive: true });
      await writeFile(authPath, JSON.stringify(savedAuth));
      await writeFile(modelsPath, JSON.stringify(savedModels));
      await writeFile(settingsPath, JSON.stringify({ defaultProjectTrust: "ask" }));
      const on = await runFireconnect(["pi", "on"], env);
      assert.equal(on.code, 0, on.stderr);
      const settings = JSON.parse(await readFile(settingsPath, "utf8"));
      await writeFile(settingsPath, JSON.stringify({ ...settings, defaultProjectTrust: trust }));
      const unsafeBin = version === "1.8.0" ? bin : version
        ? await createPiPackageFixture(home, { scope: "@mariozechner", version })
        : null;
      const revoked = await runFireconnect(["pi", "on"], { ...env, PATH: pathWithFixture(unsafeBin) });
      assert.notEqual(revoked.code, 0);
      assert.match(revoked.stderr, expectedIssue);
      assert.match(revoked.stderr, /routing was removed/);
      const auth = JSON.parse(await readFile(authPath, "utf8"));
      assert.deepEqual(auth, { anthropic: savedAuth.anthropic });
      const models = JSON.parse(await readFile(modelsPath, "utf8"));
      assert.equal(models.providers?.fireworks?.apiKey, undefined);
      assert.equal(JSON.parse(await readFile(settingsPath, "utf8")).defaultProjectTrust, trust);
      assert.match(revoked.stderr, /credentials.*recovery/i);
      for (const [file, kind, redacted] of [
        [authPath, "auth", { anthropic: savedAuth.anthropic }],
        [modelsPath, "models", { providers: { fireworks: { models: [] } } }],
      ]) {
        const active = backupPath(piDataDir(home), file, kind);
        await assert.rejects(readFile(active, "utf8"), { code: "ENOENT" });
        const snapshot = JSON.parse(await readFile(path.join(path.dirname(active), "revoked", path.basename(active)), "utf8"));
        assert.deepEqual(JSON.parse(snapshot.snapshot.raw), redacted);
      }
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

      const notes = await runIsolatedForwardMigrations(home, oldBin);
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

});
