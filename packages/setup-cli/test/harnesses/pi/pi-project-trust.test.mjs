import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { chmod, mkdtemp, mkdir, readdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { readGlobalConfig, writeGlobalConfig } from "../../../lib/config/global-config.mjs";
import { assertPiProjectTrustForPaths, backupPath, disablePiFireworks, piDataDir, piNexusProviderStatus, refreshPiGatewayKey } from "../../../lib/harnesses/pi/core.mjs";
import { piExtensionDir } from "../../../lib/harnesses/pi/nexus-extension.mjs";
import { piPackageDir } from "../../../lib/harnesses/pi/pi-catalog.mjs";
import {
  PI_PROJECT_TRUST_MIN_VERSION,
  installedPiVersion,
  resolvedPiBinary,
  parsePiVersion,
  piPackageDirForBinary,
  piProjectTrustIssue,
  piSupportsProjectTrust,
} from "../../../lib/harnesses/pi/pi-version.mjs";
import { chatLanguageModelsPath, makeFireconnectSecretId } from "../../../lib/harnesses/vscode/core.mjs";
import { deleteSecret, setSecret } from "../../../lib/keys/secret-store.mjs";
import { syncBakedKeys } from "../../../lib/keys/sync.mjs";
import { runFireconnect, withIsolatedProfileEnv } from "../../helpers.mjs";
import {
  TEST_KEY,
  AZURE_ENDPOINT,
  AZURE_KEY,
  runIsolatedCliWithoutNexusTest,
  withTempDir,
  createPiPackageFixture,
  createManagedPiInstall,
  BASE_BIN_DIR,
  pathWithFixture,
  runIsolatedForwardMigrations,
  loginHome,
} from "./pi-project-trust-test-helpers.mjs";

describe("Pi project-trust version gate", () => {
  it("sees no Pi when PATH holds only an empty bin and the base stub", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "fc-pi-empty-bin-"));
    try {
      const emptyBin = path.join(root, "empty-bin");
      await mkdir(emptyBin, { recursive: true });
      const env = { HOME: root, PATH: pathWithFixture(emptyBin) };
      // The stub is the `pi` found, so the search ends there: a Pi next to node,
      // or in system dirs (root is the fixture, so none exist), never leaks in.
      const stubDir = BASE_BIN_DIR.split(path.delimiter)[0];
      assert.equal(path.dirname(resolvedPiBinary({ env, home: root, root, cwd: root })), stubDir);
      assert.equal(installedPiVersion({ env, home: root, root, cwd: root }), "");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reads the active release of a Pi managed launcher without running it", { skip: process.platform === "win32" }, async () => {
    await withTempDir("nexus-pi-managed-install-", async (parent) => {
      const home = path.join(parent, "nested", "home");
      const {
        binDir, bin, agent, launcher, launcherSource, pointer, manifest, metadata, release, pkgDir, releaseBin,
      } = await createManagedPiInstall(home);
      const env = { HOME: home, PATH: binDir };
      const version = () => installedPiVersion({ home, cwd: home, env });
      assert.equal(version(), "1.10.0");
      assert.equal(piPackageDir(env, { cwd: home }), realpathSync(pkgDir));
      const fallbackEnv = { ...env, PATH: path.join(home, "empty-bin") };
      assert.equal(installedPiVersion({ env: fallbackEnv, home, cwd: home, root: home }), "1.10.0");
      assert.equal(piPackageDir(fallbackEnv, { cwd: home, root: home }), realpathSync(pkgDir));

      const nodePathBlock = [
        "# Node.js installed by the Pi installer is not added to shell profiles, so put",
        "# it on PATH for pi's shebang and for child processes: npm in pi update and",
        "# commands run through pi's bash tool.",
        "pi_node_bin=${XDG_DATA_HOME:-$HOME/.local/share}/pi-node/current/bin",
        'if [ -x "$pi_node_bin/node" ]; then',
        "  PATH=$pi_node_bin:$PATH",
        "  export PATH",
        "fi",
        "",
      ].join("\n");
      await writeFile(launcher, launcherSource.replace("PI_MANAGED_INSTALL_ROOT=", nodePathBlock + "PI_MANAGED_INSTALL_ROOT="));
      assert.equal(version(), "1.10.0");
      assert.equal(piPackageDir(env, { cwd: home }), realpathSync(pkgDir));

      await writeFile(launcher, launcherSource.replace('releases/$pi_current_version', 'releases/0.73.1'));
      assert.equal(version(), "");
      await writeFile(launcher, launcherSource);
      await mkdir(path.join(agent, ".git"));
      assert.equal(version(), "");
      await rm(path.join(agent, ".git"), { recursive: true });
      for (const marker of [".git", "package.json"]) {
        const checkoutMarker = path.join(path.dirname(home), marker);
        await writeFile(checkoutMarker, "");
        assert.equal(version(), "");
        assert.equal(piPackageDir(env, { cwd: home }), null);
        await rm(checkoutMarker);
      }
      const ancestorManifest = path.join(parent, "package.json");
      await writeFile(ancestorManifest, "{}");
      assert.equal(version(), "");
      assert.equal(piPackageDir(env, { cwd: home }), null);
      assert.ok(piProjectTrustIssue({ env, home, cwd: parent }).includes(JSON.stringify(realpathSync(parent))));
      await rm(ancestorManifest);
      const homeManifest = path.join(home, "package.json");
      await writeFile(homeManifest, "{}");
      assert.equal(version(), "");
      assert.equal(piPackageDir(env, { cwd: home }), null);
      assert.match(piProjectTrustIssue({ env, home, cwd: parent }), /managed Pi.*project marker.*home/i);
      await rm(homeManifest);

      const binManifest = path.join(binDir, "package.json");
      await writeFile(binManifest, "{}");
      const previousPrefix = process.env.NPM_CONFIG_PREFIX;
      process.env.NPM_CONFIG_PREFIX = binDir;
      try {
        assert.equal(installedPiVersion({ env, home, cwd: home, root: home }), "");
        assert.equal(installedPiVersion({ env: { ...env, NPM_CONFIG_PREFIX: binDir }, home, cwd: home, root: home }), "1.10.0");
      } finally {
        if (previousPrefix === undefined) delete process.env.NPM_CONFIG_PREFIX;
        else process.env.NPM_CONFIG_PREFIX = previousPrefix;
      }
      await rm(binManifest);
      assert.equal(version(), "1.10.0");
      const hopDir = path.join(binDir, "hop");
      await mkdir(hopDir, { mode: 0o777 });
      await chmod(hopDir, 0o777);
      const hop = path.join(hopDir, "pi");
      await symlink(path.relative(hopDir, launcher), hop);
      await rm(bin);
      await symlink(hop, bin);
      assert.equal(version(), "");
      await rm(bin);
      await symlink(path.relative(binDir, launcher), bin);

      await writeFile(pointer, "../releases/1.10.0\n");
      assert.equal(version(), "");
      await writeFile(pointer, "1.10.0\n");
      await writeFile(manifest, JSON.stringify({ ...metadata, entrypoint: { ...metadata.entrypoint, path: launcher } }));
      assert.equal(version(), "");
      await writeFile(manifest, JSON.stringify(metadata));
      await chmod(manifest, 0o666);
      assert.equal(version(), "");
      await chmod(manifest, 0o600);
      await chmod(release, 0o775);
      assert.equal(version(), "");
      await chmod(release, 0o755);
      await rm(releaseBin);
      await symlink(launcher, releaseBin);
      assert.equal(version(), "");
    });
  });

  it("reads a Pi managed launcher that is its own entrypoint, only when it is on PATH", { skip: process.platform === "win32" }, async () => {
    await withTempDir("nexus-pi-managed-script-", async (parent) => {
      const home = path.join(parent, "nested", "home");
      const { binDir, bin, launcher, launcherSource, manifest, metadata, pkgDir } = await createManagedPiInstall(home, { script: true });
      assert.equal(bin, launcher);
      const onPath = { HOME: home, PATH: binDir };
      const version = () => installedPiVersion({ env: onPath, home, cwd: home, root: home });
      assert.equal(version(), "1.10.0");
      assert.equal(piPackageDir(onPath, { cwd: home, root: home }), realpathSync(pkgDir));
      // Off PATH it isn't looked for: the shell's own `pi` could be another one.
      assert.equal(installedPiVersion({ env: { HOME: home, PATH: path.join(home, "empty-bin") }, home, cwd: home, root: home }), "");

      // A marker that records a link can't vouch for the launcher run directly, nor the reverse.
      const write = (entrypoint) => writeFile(manifest, JSON.stringify({ ...metadata, entrypoint }));
      await write({ type: "symlink", path: launcher });
      assert.equal(version(), "");
      const link = path.join(home, ".local", "bin", "pi");
      await mkdir(path.dirname(link), { recursive: true, mode: 0o755 });
      await symlink(path.relative(path.dirname(link), launcher), link);
      // After an installer rerun the marker records a link; the launcher run directly
      // is still the same install as long as that link leads to it.
      await write({ type: "symlink", path: link });
      assert.equal(version(), "1.10.0");
      await chmod(path.dirname(link), 0o777);
      assert.equal(version(), "");
      await chmod(path.dirname(link), 0o755);
      await rm(link);
      await symlink(path.join(home, "other-pi"), link);
      await writeFile(path.join(home, "other-pi"), launcherSource, { mode: 0o755 });
      assert.equal(version(), "");
      await rm(link);
      await symlink(path.relative(path.dirname(link), launcher), link);
      await write({ type: "script", path: link });
      assert.equal(version(), "");
      assert.equal(installedPiVersion({ env: { HOME: home, PATH: path.dirname(link) }, home, cwd: home }), "");
      await rm(link);
      await write(metadata.entrypoint);
      assert.equal(version(), "1.10.0");

      await writeFile(launcher, `${launcherSource}# edited\n`);
      assert.equal(version(), "");
      await writeFile(launcher, launcherSource);
      await chmod(launcher, 0o775);
      assert.equal(version(), "");
      await chmod(launcher, 0o755);
      await chmod(binDir, 0o777);
      assert.equal(version(), "");
      await chmod(binDir, 0o755);
      assert.equal(version(), "1.10.0");
    });
  });

  it("`nexus pi on` routes a Pi whose only launcher is ~/.pi/agent/bin/pi", { skip: process.platform === "win32" }, async () => {
    await withTempDir("nexus-pi-managed-script-on-", async (parent) => {
      const home = path.join(parent, "nested", "home");
      await mkdir(home, { recursive: true, mode: 0o755 });
      await loginHome(home);
      const { binDir, manifest, metadata } = await createManagedPiInstall(home, { script: true });
      const nodeOnly = path.join(parent, "node-bin");
      await mkdir(nodeOnly);
      await symlink(process.execPath, path.join(nodeOnly, "node"));
      const env = { HOME: home, PATH: [binDir, nodeOnly].join(path.delimiter) };
      // The trust check decides: without a marker for this layout, nothing is stored.
      await writeFile(manifest, JSON.stringify({ ...metadata, entrypoint: { ...metadata.entrypoint, type: "npm" } }));
      const refused = await runFireconnect(["pi", "on"], env);
      assert.notEqual(refused.code, 0);
      assert.match(refused.stderr + refused.stdout, /Could not determine the installed Pi version/);
      assert.equal(existsSync(path.join(home, ".pi", "agent", "auth.json")), false);
      await writeFile(manifest, JSON.stringify(metadata));
      const on = await runFireconnect(["pi", "on"], env);
      assert.equal(on.code, 0, on.stderr || on.stdout);
      const auth = JSON.parse(await readFile(path.join(home, ".pi", "agent", "auth.json"), "utf8"));
      assert.equal(auth.fireworks.key, TEST_KEY);
      assert.equal((await readGlobalConfig(home)).harnesses.pi.enabled, true);
    });
  });

  it("says to use a terminal, not to install another Pi, when Pi's own launcher is off PATH", { skip: process.platform === "win32" }, async () => {
    await withTempDir("nexus-pi-managed-off-path-", async (home) => {
      const launcher = path.join(home, ".pi", "agent", "bin", "pi");
      await mkdir(path.dirname(launcher), { recursive: true });
      const issue = (env) => piProjectTrustIssue({ env: { HOME: home, ...env }, home, cwd: home, root: home });
      const offPath = { PATH: path.join(home, "empty-bin") };
      assert.match(issue(offPath), /Install or upgrade Pi/);
      await writeFile(launcher, "#!/bin/sh\n", { mode: 0o644 });
      assert.match(issue(offPath), /Install or upgrade Pi/);
      await chmod(launcher, 0o755);
      assert.match(issue(offPath), /~\/\.pi\/agent\/bin, but that is not the `pi` Nexus finds/);
      assert.match(issue(offPath), /Run `nexus pi on` from a terminal where `pi` works\./);
      assert.doesNotMatch(issue(offPath), /npm install/);
      // On PATH it is the Pi being checked, so the usual refusal stands.
      assert.match(issue({ PATH: path.dirname(launcher) }), /Install or upgrade Pi/);
      const linkDir = path.join(home, ".local", "bin");
      await mkdir(linkDir, { recursive: true });
      await symlink(launcher, path.join(linkDir, "pi"));
      assert.match(issue({ PATH: linkDir }), /Install or upgrade Pi/);
    });
  });

  it("preserves later Pi auth and settings edits when an upgrade revokes a legacy routing snapshot", { skip: process.platform === "win32" }, async () => {
    await withTempDir("nexus-pi-legacy-trust-revoke-", async (home) => {
      await loginHome(home);
      const safeBin = await createPiPackageFixture(home);
      const oldBin = await createPiPackageFixture(home, { version: "0.73.1" });
      const agent = path.join(home, ".pi", "agent");
      const authPath = path.join(agent, "auth.json");
      const settingsPath = path.join(agent, "settings.json");
      const modelsPath = path.join(agent, "models.json");
      await mkdir(agent, { recursive: true });
      await writeFile(authPath, "{}");
      const originalAllowlist = ["example-provider/example-model"];
      await writeFile(settingsPath, JSON.stringify({ enabledModels: originalAllowlist }));
      const originalModels = { providers: { fireworks: { baseUrl: "https://example.test", headers: { "X-Example": "example-value" } } } };
      await writeFile(modelsPath, JSON.stringify(originalModels), { mode: 0o600 });
      const on = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(safeBin) });
      assert.equal(on.code, 0, on.stderr);
      for (const [file, kind] of [[authPath, "auth"], [settingsPath, "settings"], [modelsPath, "models"]]) {
        const snapshot = backupPath(piDataDir(home), file, kind);
        const { written, ...legacy } = JSON.parse(await readFile(snapshot, "utf8"));
        assert.ok(written);
        await writeFile(snapshot, JSON.stringify(legacy));
      }
      const oauth = { type: "oauth", access: "example-access" };
      const auth = JSON.parse(await readFile(authPath, "utf8"));
      await writeFile(authPath, JSON.stringify({ ...auth, openrouter: oauth }));
      const settings = JSON.parse(await readFile(settingsPath, "utf8"));
      await writeFile(settingsPath, JSON.stringify({ ...settings, enabledModels: ["fireworks/auto"], theme: "dark" }));
      const models = JSON.parse(await readFile(modelsPath, "utf8"));
      await writeFile(modelsPath, JSON.stringify({ ...models, example: true }));
      await chmod(modelsPath, 0o644);

      const notes = await runIsolatedForwardMigrations(home, oldBin);
      assert.ok(notes.some((note) => note.startsWith("Pi routing removed:")));
      assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), { openrouter: oauth });
      assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), { enabledModels: originalAllowlist, theme: "dark" });
      assert.deepEqual(JSON.parse(await readFile(modelsPath, "utf8")), {
        providers: { fireworks: { baseUrl: "https://example.test" } },
        example: true,
      });
      assert.equal((await stat(modelsPath)).mode & 0o777, 0o600);
      assert.equal((await readGlobalConfig(home)).harnesses.pi.enabled, false);
    });
  });

  for (const [key, expected] of [[TEST_KEY, undefined], ["fw_independent_pi_test_key", "fw_independent_pi_test_key"]]) {
    it(`revokes legacy Pi routing and ${expected ? "preserves a replacement login" : "removes the stored Nexus key"}`, { skip: process.platform === "win32" }, async () => {
      await withTempDir("pi-legacy-login-", async (home) => {
        const keyEnv = { NEXUS_SECRET_STORE: "", NEXUS_KEY_STORAGE: "file", KEYRING_FILE_MASTER_KEY: "a".repeat(64) };
        await loginHome(home, keyEnv);
        const safeBin = await createPiPackageFixture(home);
        const oldBin = await createPiPackageFixture(home, { version: "0.73.1" });
        const authPath = path.join(home, ".pi", "agent", "auth.json");
        await mkdir(path.dirname(authPath), { recursive: true });
        await writeFile(authPath, JSON.stringify({ openrouter: { type: "oauth", access: "example-access" } }));
        const on = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(safeBin), ...keyEnv });
        assert.equal(on.code, 0, on.stderr);
        const snapshot = backupPath(piDataDir(home), authPath, "auth");
        const { written, ...legacy } = JSON.parse(await readFile(snapshot, "utf8"));
        assert.ok(written);
        await writeFile(snapshot, JSON.stringify(legacy));
        const auth = JSON.parse(await readFile(authPath, "utf8"));
        await writeFile(authPath, JSON.stringify({ ...auth, fireworks: { type: "api_key", key } }));
        const revoked = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(oldBin), ...keyEnv });
        assert.notEqual(revoked.code, 0);
        const after = JSON.parse(await readFile(authPath, "utf8"));
        assert.equal(after.fireworks?.key, expected);
        assert.deepEqual(after.openrouter, auth.openrouter);
        if (!expected) {
          assert.match(revoked.stderr, /routing was removed/);
          return;
        }
        const warning = /auth revocation is incomplete.*remove .* or rotate/i;
        assert.match(revoked.stderr, warning);
        assert.doesNotMatch(revoked.stderr, /routing was removed/);
        const settingsPath = path.join(path.dirname(authPath), "settings.json");
        const modelsPath = path.join(path.dirname(authPath), "models.json");
        assert.notEqual(JSON.parse(await readFile(settingsPath, "utf8").catch(() => "{}")).defaultProvider, "fireworks");
        assert.equal(JSON.parse(await readFile(modelsPath, "utf8").catch(() => "{}")).providers?.fireworks, undefined);
        await assert.rejects(stat(piExtensionDir(settingsPath)), { code: "ENOENT" });
        assert.ok((await readGlobalConfig(home)).harnesses.pi.enabled);

        await withIsolatedProfileEnv(home, async () => {
          const retryEnv = { ...keyEnv, PATH: pathWithFixture(oldBin) };
          const previous = Object.fromEntries(Object.keys(retryEnv).map((name) => [name, process.env[name]]));
          Object.assign(process.env, retryEnv);
          try {
            await setSecret(TEST_KEY, home);
            const migrationNotes = await runIsolatedForwardMigrations(home, oldBin);
            assert.ok(migrationNotes.some((note) => warning.test(note)), migrationNotes.join("\n"));
            const synced = await syncBakedKeys(home, TEST_KEY);
            assert.ok(synced.notes.some((note) => warning.test(note)), synced.notes.join("\n"));
            assert.ok(synced.unconfirmed.some(({ label }) => label === "Pi"));
            assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), after);
            await writeFile(authPath, JSON.stringify({ openrouter: auth.openrouter }));
            await assert.rejects(assertPiProjectTrustForPaths({ home, settingsPath, authPath }), {
              code: "PI_PROJECT_TRUST_REVOKED",
            });
            await assert.rejects(stat(snapshot), { code: "ENOENT" });
            assert.equal((await readGlobalConfig(home)).harnesses.pi.enabled, false);
          } finally {
            for (const [name, value] of Object.entries(previous)) {
              if (value === undefined) delete process.env[name];
              else process.env[name] = value;
            }
          }
        });
      });
    });
  }

  it("revokes marked Pi auth with a retry marker and an unreadable key store", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-trust-marked-retry-", async (home) => {
      const keyEnv = { NEXUS_SECRET_STORE: "", NEXUS_KEY_STORAGE: "file", KEYRING_FILE_MASTER_KEY: "a".repeat(64) };
      await loginHome(home, keyEnv);
      const safeBin = await createPiPackageFixture(home);
      const oldBin = await createPiPackageFixture(home, { version: "0.73.1" });
      const on = await runFireconnect(["pi", "on"], { HOME: home, PATH: pathWithFixture(safeBin), ...keyEnv });
      assert.equal(on.code, 0, on.stderr);
      const authPath = path.join(home, ".pi", "agent", "auth.json");
      const auth = JSON.parse(await readFile(authPath, "utf8"));
      assert.equal(auth.fireworks.managedBy, "fireconnect");
      const retryDir = path.join(piDataDir(home), "auth-revocation");
      await mkdir(retryDir, { mode: 0o700 });
      const marker = path.join(retryDir, createHash("sha256").update(authPath).digest("hex"));
      await writeFile(marker, "", { mode: 0o600 });
      await withIsolatedProfileEnv(home, async () => {
        const previous = Object.fromEntries(Object.keys(keyEnv).map((name) => [name, process.env[name]]));
        Object.assign(process.env, keyEnv);
        try {
          await setSecret(TEST_KEY, home);
          process.env.KEYRING_FILE_MASTER_KEY = "b".repeat(64);
          await assert.rejects(assertPiProjectTrustForPaths({
            home,
            authPath,
            settingsPath: path.join(path.dirname(authPath), "settings.json"),
            env: { ...process.env, PATH: pathWithFixture(oldBin) },
          }), { code: "PI_PROJECT_TRUST_REVOKED" });
          assert.equal(JSON.parse(await readFile(authPath, "utf8").catch(() => "{}")).fireworks, undefined);
          await assert.rejects(stat(marker), { code: "ENOENT" });
        } finally {
          for (const [name, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
          }
        }
      });
    });
  });

  it("clears legacy Pi ownership after successful trust revocation", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-revoked-legacy-profile-", async (home) => {
      await loginHome(home);
      const safeBin = await createPiPackageFixture(home);
      const oldBin = await createPiPackageFixture(home, { version: "0.73.1" });
      const settingsPath = path.join(home, ".pi", "agent", "settings.json");
      const authPath = path.join(path.dirname(settingsPath), "auth.json");
      await mkdir(path.dirname(settingsPath), { recursive: true });
      const settings = JSON.stringify({ defaultProvider: "fireworks", defaultModel: "independent" });
      await writeFile(settingsPath, settings);
      const env = { HOME: home, PATH: pathWithFixture(safeBin) };
      const on = await runFireconnect(["pi", "on"], env);
      assert.equal(on.code, 0, on.stderr);
      const legacyState = path.join(piDataDir(home), "state.json");
      await writeFile(legacyState, "{}");
      assert.ok((await readGlobalConfig(home)).harnesses.pi.profiles.previous);

      await assert.rejects(() => assertPiProjectTrustForPaths({
        home, settingsPath, authPath, env: { ...env, PATH: pathWithFixture(oldBin) },
      }), { code: "PI_PROJECT_TRUST_REVOKED" });
      assert.equal(await readFile(settingsPath, "utf8"), settings);
      assert.equal(await piNexusProviderStatus({ home, settingsPath, authPath }), "default");
      assert.equal((await readGlobalConfig(home)).harnesses.pi.profiles?.previous, undefined);
      await assert.rejects(stat(legacyState), { code: "ENOENT" });
    });
  });

  it("snapshots post-revocation edits when Pi trust is repaired before auth retry", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-repaired-pending-auth-", async (home) => {
      const keyEnv = { NEXUS_SECRET_STORE: "", NEXUS_KEY_STORAGE: "file", KEYRING_FILE_MASTER_KEY: "a".repeat(64) };
      await loginHome(home, keyEnv);
      const safeBin = await createPiPackageFixture(home);
      const oldBin = await createPiPackageFixture(home, { version: "0.73.1" });
      const agent = path.join(home, ".pi", "agent");
      const settingsPath = path.join(agent, "settings.json");
      const authPath = path.join(agent, "auth.json");
      const modelsPath = path.join(agent, "models.json");
      const env = { HOME: home, PATH: pathWithFixture(safeBin), ...keyEnv };
      const on = await runFireconnect(["pi", "on"], env);
      assert.equal(on.code, 0, on.stderr);
      const authBackup = backupPath(piDataDir(home), authPath, "auth");
      const { written, ...legacy } = JSON.parse(await readFile(authBackup, "utf8"));
      assert.ok(written);
      await writeFile(authBackup, JSON.stringify(legacy));
      await writeFile(authPath, JSON.stringify({ fireworks: { type: "api_key", key: TEST_KEY } }));

      await withIsolatedProfileEnv(home, async () => {
        const previous = Object.fromEntries(Object.keys(keyEnv).map((key) => [key, process.env[key]]));
        Object.assign(process.env, keyEnv);
        try {
          await setSecret(TEST_KEY, home);
          process.env.KEYRING_FILE_MASTER_KEY = "b".repeat(64);
          await assert.rejects(() => assertPiProjectTrustForPaths({
            home, settingsPath, authPath, modelsPath, env: { ...process.env, PATH: pathWithFixture(oldBin) },
          }), { code: "PI_PROJECT_TRUST_FAILED", message: /without making a copy/ });
        } finally {
          for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
          }
        }
      });

      const marker = path.join(piDataDir(home), "auth-revocation", createHash("sha256").update(authPath).digest("hex"));
      assert.ok((await stat(marker)).isFile());
      const edits = [
        [settingsPath, JSON.stringify({ defaultProvider: "fireworks", theme: "new-theme" })],
        [authPath, JSON.stringify({ openrouter: { type: "oauth", access: "new-login" } })],
        [modelsPath, JSON.stringify({ providers: { custom: { models: [] } } })],
      ];
      for (const [file, raw] of edits) await writeFile(file, raw);
      const onAgain = await runFireconnect(["pi", "on"], env);
      assert.equal(onAgain.code, 0, onAgain.stderr);
      const off = await runFireconnect(["pi", "off"], env);
      assert.equal(off.code, 0, off.stderr);
      for (const [file, raw] of edits) {
        assert.equal(await readFile(file, "utf8").catch((error) => error.code), raw);
      }
      await assert.rejects(stat(marker), { code: "ENOENT" });
    });
  });

  it("revokes an unchanged, verified Nexus key from Azure Pi auth", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-azure-legacy-nexus-key-", async (home) => {
      const keyEnv = { NEXUS_SECRET_STORE: "", NEXUS_KEY_STORAGE: "file", KEYRING_FILE_MASTER_KEY: "a".repeat(64) };
      await loginHome(home, keyEnv);
      await writeGlobalConfig(home, { azure: { apiKey: AZURE_KEY, baseUrl: AZURE_ENDPOINT } });
      const safeBin = await createPiPackageFixture(home);
      const oldBin = await createPiPackageFixture(home, { version: "0.73.1" });
      const authPath = path.join(home, ".pi", "agent", "auth.json");
      await mkdir(path.dirname(authPath), { recursive: true });
      const independentAuth = { openrouter: { type: "oauth", access: "example-access" } };
      const original = JSON.stringify({ ...independentAuth, fireworks: { type: "api_key", key: TEST_KEY } });
      await writeFile(authPath, original);
      const on = await runFireconnect(["pi", "on", "--azure"], { HOME: home, PATH: pathWithFixture(safeBin), ...keyEnv });
      assert.equal(on.code, 0, on.stderr);
      const snapshot = JSON.parse(await readFile(backupPath(piDataDir(home), authPath, "auth"), "utf8"));
      assert.equal(snapshot.written, undefined);
      assert.equal(snapshot.snapshot.raw, await readFile(authPath, "utf8"));

      const revoked = await runFireconnect(["pi", "on", "--azure"], { HOME: home, PATH: pathWithFixture(oldBin), ...keyEnv });
      assert.notEqual(revoked.code, 0);
      assert.match(revoked.stderr, /routing was removed/);
      assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), independentAuth);
    });
  });

  it("revokes unchanged saved Fireworks OAuth from Azure Pi auth", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-azure-saved-oauth-", async (home) => {
      await loginHome(home);
      await writeGlobalConfig(home, { azure: { apiKey: AZURE_KEY, baseUrl: AZURE_ENDPOINT } });
      const safeBin = await createPiPackageFixture(home);
      const oldBin = await createPiPackageFixture(home, { version: "0.73.1" });
      const settingsPath = path.join(home, ".pi", "agent", "settings.json");
      const authPath = path.join(path.dirname(settingsPath), "auth.json");
      const userAuth = { openrouter: { type: "oauth", access: "example-other-access" } };
      const original = JSON.stringify({ ...userAuth, fireworks: { type: "oauth", access: "example-fireworks-access" } });
      await mkdir(path.dirname(authPath), { recursive: true });
      await writeFile(authPath, original);
      const on = await runFireconnect(["pi", "on", "--azure"], { HOME: home, PATH: pathWithFixture(safeBin) });
      assert.equal(on.code, 0, on.stderr);
      const active = backupPath(piDataDir(home), authPath, "auth");
      const snapshot = JSON.parse(await readFile(active, "utf8"));
      assert.equal(snapshot.written, undefined);
      assert.equal(snapshot.snapshot.raw, await readFile(authPath, "utf8"));

      await assert.rejects(assertPiProjectTrustForPaths({
        home, settingsPath, authPath, env: { ...process.env, PATH: pathWithFixture(oldBin) },
      }), { code: "PI_PROJECT_TRUST_REVOKED" });
      assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), userAuth);
      await assert.rejects(stat(active), { code: "ENOENT" });
      const archive = path.join(piDataDir(home), "revoked", path.basename(active));
      const redacted = JSON.parse(await readFile(archive, "utf8"));
      assert.deepEqual(JSON.parse(redacted.snapshot.raw), userAuth);
    });
  });

  it("removes the unverified Pi key without storing a copy and keeps revocation pending", { skip: process.platform === "win32" }, async () => {
    await withTempDir("pi-legacy-unreadable-key-", async (home) => {
      const keyEnv = { NEXUS_SECRET_STORE: "", NEXUS_KEY_STORAGE: "file", KEYRING_FILE_MASTER_KEY: "a".repeat(64) };
      await loginHome(home, keyEnv);
      const safeBin = await createPiPackageFixture(home);
      const oldBin = await createPiPackageFixture(home, { version: "0.73.1" });
      const authPath = path.join(home, ".pi", "agent", "auth.json");
      const settingsPath = path.join(home, ".pi", "agent", "settings.json");
      const modelsPath = path.join(home, ".pi", "agent", "models.json");
      const env = { HOME: home, PATH: pathWithFixture(safeBin), ...keyEnv };
      const on = await runFireconnect(["pi", "on"], env);
      assert.equal(on.code, 0, on.stderr);
      await writeGlobalConfig(home, { azure: { apiKey: AZURE_KEY, baseUrl: AZURE_ENDPOINT } });
      const azureOn = await runFireconnect(["pi", "on", "--azure"], env);
      assert.equal(azureOn.code, 0, azureOn.stderr);
      const authBackup = backupPath(piDataDir(home), authPath, "auth");
      const settingsBackup = backupPath(piDataDir(home), settingsPath, "settings");
      const { written, ...legacy } = JSON.parse(await readFile(authBackup, "utf8"));
      assert.ok(written);
      await writeFile(authBackup, JSON.stringify({
        ...legacy,
        snapshot: { existed: true, raw: JSON.stringify({ fireworks: { type: "api_key", key: "example-saved-key" } }) },
      }));
      const otherAuth = { openrouter: { type: "oauth", access: "example-access" } };
      const unmarked = { type: "api_key", key: TEST_KEY };
      await writeFile(authPath, JSON.stringify({ ...otherAuth, fireworks: unmarked }));

      await withIsolatedProfileEnv(home, async () => {
        const previous = Object.fromEntries(Object.keys(keyEnv).map((name) => [name, process.env[name]]));
        Object.assign(process.env, keyEnv);
        try {
          await setSecret(TEST_KEY, home);
          const revoke = () => assertPiProjectTrustForPaths({
            home, settingsPath, authPath, env: { ...process.env, PATH: pathWithFixture(oldBin) },
          });
          process.env.KEYRING_FILE_MASTER_KEY = "b".repeat(64);
          const retryDir = path.join(piDataDir(home), "auth-revocation");
          const markerName = createHash("sha256").update(authPath).digest("hex");
          const marker = path.join(retryDir, markerName);
          await writeFile(retryDir, "");
          const notes = await runIsolatedForwardMigrations(home, oldBin);
          assert.ok(notes.some((note) => /Pi trust check failed:.*could not remove the unverified credential/i.test(note)), notes.join("\n"));
          assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), { ...otherAuth, fireworks: unmarked });
          assert.equal(JSON.parse(await readFile(modelsPath, "utf8").catch(() => "{}")).providers?.["fireworks-azure"], undefined);
          assert.notEqual(JSON.parse(await readFile(settingsPath, "utf8").catch(() => "{}")).defaultProvider, "fireworks-azure");
          await assert.rejects(stat(piExtensionDir(settingsPath)), { code: "ENOENT" });
          await rm(retryDir);

          await assert.rejects(revoke, { code: "PI_PROJECT_TRUST_FAILED", message: /could not verify.*Fireworks.*without making a copy.*re-enter/i });
          assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), otherAuth);
          assert.deepEqual(await readdir(retryDir), [markerName]);
          assert.equal((await stat(marker)).mode & 0o777, 0o600);
          assert.match(await readFile(marker, "utf8"), /^[0-9a-f]{64}$/);
          await assert.rejects(readdir(path.join(piDataDir(home), "auth-quarantine")), { code: "ENOENT" });
          assert.deepEqual(JSON.parse(await readFile(authBackup, "utf8")), {
            ...legacy, credentialRedacted: true, snapshot: { existed: true, raw: "{}" },
          });
          assert.ok(await readFile(settingsBackup, "utf8"));
          const pending = (await readGlobalConfig(home)).harnesses.pi;
          assert.equal(pending.enabled, true);
          assert.ok(pending.profiles.previous);
          assert.ok(pending.profiles.managedAzurePaths.includes(modelsPath));
          const movedRetryDir = `${retryDir}-moved`;
          await rename(retryDir, movedRetryDir);
          await symlink(movedRetryDir, retryDir);
          try {
            await assert.rejects(revoke, (error) => {
              assert.equal(error.code, "PI_PROJECT_TRUST_FAILED");
              assert.match(error.message, /could not save Pi auth retry progress/i);
              assert.doesNotMatch(error.message, /could not clean up Pi recovery snapshots/i);
              return true;
            });
          } finally {
            await rm(retryDir);
            await rename(movedRetryDir, retryDir);
          }
          await assert.rejects(revoke, { code: "PI_PROJECT_TRUST_FAILED", message: /could not verify.*Fireworks/i });
          const previousPath = process.env.PATH;
          try {
            process.env.PATH = pathWithFixture(oldBin);
            const result = await syncBakedKeys(home, "fw_test_rotated_key");
            assert.ok(result.notes.some((note) => /Pi trust check failed:.*could not verify.*Fireworks/i.test(note)), result.notes.join("\n"));
          } finally {
            process.env.PATH = previousPath;
          }

          process.env.KEYRING_FILE_MASTER_KEY = keyEnv.KEYRING_FILE_MASTER_KEY;
          await deleteSecret(home);
          await assert.rejects(revoke, { code: "PI_PROJECT_TRUST_REVOKED" });
          assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), otherAuth);
          await assert.rejects(readFile(authBackup, "utf8"), { code: "ENOENT" });
          await assert.rejects(readFile(marker, "utf8"), { code: "ENOENT" });

          await writeFile(authPath, JSON.stringify({ ...otherAuth, fireworks: unmarked }));
          const azureAgain = await runFireconnect(["pi", "on", "--azure"], env);
          assert.equal(azureAgain.code, 0, azureAgain.stderr);
          await assert.rejects(revoke, {
            code: "PI_PROJECT_TRUST_FAILED", message: /without making a copy.*retry to confirm removal/i,
          });
          assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), otherAuth);
          assert.equal(JSON.parse(await readFile(modelsPath, "utf8").catch(() => "{}")).providers?.["fireworks-azure"], undefined);
          assert.notEqual(JSON.parse(await readFile(settingsPath, "utf8").catch(() => "{}")).defaultProvider, "fireworks-azure");
          assert.match(await readFile(marker, "utf8"), /^[0-9a-f]{64}$/);
          await assert.rejects(revoke, { code: "PI_PROJECT_TRUST_REVOKED" });
          assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), otherAuth);
          await assert.rejects(readFile(marker, "utf8"), { code: "ENOENT" });
        } finally {
          for (const [name, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
          }
        }
      });
    });
  });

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

  it("does not migrate VS Code settings under an ambient config root", { skip: !["linux", "win32"].includes(process.platform) }, async () => {
    await withTempDir("nexus-pi-migration-config-", async (home) => {
      const key = process.platform === "win32" ? "APPDATA" : "XDG_CONFIG_HOME";
      const previous = process.env[key];
      const ambient = path.join(home, "ambient");
      process.env[key] = ambient;
      try {
        const file = chatLanguageModelsPath({ home });
        assert.ok(file.startsWith(ambient + path.sep));
        const original = JSON.stringify([{ apiType: "responses", apiKey: `\${input:${makeFireconnectSecretId()}}` }]);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, original);
        const notes = await runIsolatedForwardMigrations(home, await createPiPackageFixture(home));
        assert.equal(process.env[key], ambient);
        assert.equal(await readFile(file, "utf8"), original);
        assert.ok(!notes.some((note) => note.includes("VS Code's Fireworks provider")));
      } finally {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      }
    });
  });

  it("recovers legacy allowlists without overriding the selected model or losing later additions", async () => {
    const original = ["anthropic/original"];
    const added = "openai/added";
    for (const [live, expected] of [
      [{ defaultProvider: "openai", defaultModel: "chosen", enabledModels: ["fireworks/auto"] },
        { defaultProvider: "openai", defaultModel: "chosen", enabledModels: [...original, "openai/chosen"] }],
      [{ defaultProvider: "openai", defaultModel: "chosen", enabledModels: [added] },
        { defaultProvider: "openai", defaultModel: "chosen", enabledModels: [added] }],
      [{ defaultProvider: "fireworks", enabledModels: ["fireworks/auto", added] },
        { enabledModels: [...original, added] }],
      [{ defaultProvider: "fireworks-azure" }, { enabledModels: original }],
    ]) {
      await withTempDir("nexus-pi-legacy-allowlist-", async (home) => {
        const settingsPath = path.join(home, "settings.json");
        const authPath = path.join(home, "auth.json");
        const modelsPath = path.join(home, "models.json");
        await writeFile(settingsPath, JSON.stringify(live));
        await writeFile(backupPath(home, settingsPath, "settings"), JSON.stringify({
          snapshot: { existed: true, raw: JSON.stringify({ enabledModels: original }) },
        }));
        await disablePiFireworks({ settingsPath, authPath, modelsPath, dataDir: home, home, mergeLegacySnapshot: true });
        assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), expected);
      });
    }
  });

  it("removes files created solely for legacy routing when revoking", async () => {
    await withTempDir("nexus-pi-legacy-absent-", async (home) => {
      const settingsPath = path.join(home, "settings.json");
      const authPath = path.join(home, "auth.json");
      const modelsPath = path.join(home, "models.json");
      const entries = [
        [settingsPath, "settings", { defaultProvider: "fireworks", defaultModel: "auto" }],
        [authPath, "auth", { fireworks: { type: "api_key", key: TEST_KEY, managedBy: "fireconnect" } }],
        [modelsPath, "models", { providers: { fireworks: { models: [] } } }],
      ];
      for (const [file, kind, value] of entries) {
        await writeFile(file, JSON.stringify(value));
        await writeFile(backupPath(home, file, kind), JSON.stringify({ snapshot: { existed: false } }));
      }
      await disablePiFireworks({ settingsPath, authPath, modelsPath, dataDir: home, home, mergeLegacySnapshot: true });
      for (const [file] of entries) await assert.rejects(readFile(file), { code: "ENOENT" });
    });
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

      // cwd stays in the fixture (beside the install) so the project-local check never walks the checkout.
      const workCwd = path.join(root, "work");
      await mkdir(workCwd);
      assert.equal(installedPiVersion({ env: { PATH: path.join(root, "new-bin") }, home: root, root, cwd: workCwd }), "1.8.0");
      assert.equal(piPackageDir({ HOME: root, PATH: path.join(root, "new-bin") }, { cwd: workCwd, root }), realpathSync(agent));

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
      const nodeDir = BASE_BIN_DIR;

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

  it("does not normalize away missing directories in POSIX PATH entries", { skip: process.platform === "win32" }, async () => {
    await withTempDir("nexus-pi-path-components-", async (home) => {
      const later = path.join(home, "later");
      await mkdir(later);
      await writeFile(path.join(home, "pi"), "#!/bin/sh\n", { mode: 0o700 });
      const bin = path.join(later, "pi");
      await writeFile(bin, "#!/bin/sh\n", { mode: 0o700 });
      for (const first of [`${home}/missing/..`, "missing/.."]) {
        const env = { HOME: home, PATH: [first, later].join(path.delimiter) };
        assert.equal(resolvedPiBinary({ env, home, cwd: home, root: home }), bin);
      }
    });
  });

  it("verifies the npm Pi reached through an absolute POSIX parent path", { skip: process.platform === "win32" }, async () => {
    await withTempDir("nexus-pi-parent-component-", async (home) => {
      const bin = await createPiPackageFixture(home);
      const child = path.join(bin, "child");
      const alias = path.join(home, "alias");
      const cwd = path.join(home, "work");
      await mkdir(child);
      await mkdir(cwd);
      await symlink(child, alias);
      for (const entry of [`${child}/..`, `${alias}/..`]) {
        const env = { HOME: home, PATH: entry };
        const options = { env, home, cwd, root: home };
        assert.equal(installedPiVersion(options), "1.8.0");
        assert.equal(piProjectTrustIssue(options), "");
      }
    });
  });

  it("explains why a relative PATH winner cannot be trusted", { skip: process.platform === "win32" }, async () => {
    await withTempDir("nexus-pi-relative-", async (home) => {
      await writeFile(path.join(home, "pi"), "#!/bin/sh\n", { mode: 0o700 });
      const issue = piProjectTrustIssue({ env: { HOME: home, PATH: "." }, home, cwd: home, root: home });
      assert.match(issue, /relative PATH entry/);
    });
  });

  it("reports a visible but unverified Pi launcher without running it or trusting a later Pi", { skip: process.platform === "win32" }, async () => {
    await withTempDir("nexus-pi-unverified-", async (home) => {
      const bin = path.join(home, "usr", "bin");
      const cwd = path.join(home, "work");
      await mkdir(bin, { recursive: true });
      await mkdir(cwd);
      const ran = path.join(home, "launcher-ran");
      await writeFile(path.join(bin, "pi"), '#!/bin/sh\n: > "$HOME/launcher-ran"\nprintf "1.9.0\\n"\n', { mode: 0o755 });
      const verifiedBin = await createPiPackageFixture(home, { version: "1.8.0" });
      const authPath = path.join(home, ".pi", "agent", "auth.json");
      const missing = piProjectTrustIssue({
        env: { HOME: home, PATH: path.join(home, "empty-bin") },
        home,
        cwd,
        root: path.join(home, "empty-system"),
      });
      assert.match(missing, /Could not determine the installed Pi version/);
      assert.doesNotMatch(missing, /Nexus found `pi`/);

      for (const dirs of [[bin], [bin, verifiedBin]]) {
        const res = await runIsolatedCliWithoutNexusTest(["pi", "on"], {
          home,
          cwd,
          env: { PATH: [...dirs, BASE_BIN_DIR].join(path.delimiter), FIREWORKS_API_KEY: TEST_KEY },
        });
        assert.notEqual(res.code, 0);
        await assert.rejects(readFile(ran, "utf8"), { code: "ENOENT" });
        await assert.rejects(readFile(authPath, "utf8"), { code: "ENOENT" });
        assert.match(res.stderr + res.stdout, /Nexus found `pi` but could not verify its installation/);
        assert.match(res.stderr + res.stdout, /verified Pi comes first on PATH/);
      }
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
      await assert.rejects(readFile(path.join(path.dirname(settingsPath), "models.json"), "utf8"), { code: "ENOENT" });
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

});
