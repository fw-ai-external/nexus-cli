import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import {
  CLAUDE_CODE_MODS_MIN_VERSION,
  CLAUDE_PLUGIN_DIRS_ENV,
  claudeModsEnabled,
  isNexusModEntry,
  stripClaudeMods,
  ultrafastModDir,
  withClaudeMods,
} from "../../../lib/harnesses/claude/mods.mjs";
import { mockServerlessModel, runFireconnect, seedServerlessCatalogCache, withTempHome } from "../../helpers.mjs";

const MOD = "/opt/nexus/packages/setup-cli/mods/ultrafast-fireworks";
const STALE = "/old/install/packages/setup-cli/mods/ultrafast-fireworks";
const opts = { modDir: MOD, delimiter: ":" };

describe("Claude Code mods in settings env", () => {
  it("installs only on Claude Code releases that load mods", () => {
    assert.equal(claudeModsEnabled(CLAUDE_CODE_MODS_MIN_VERSION, {}), true);
    assert.equal(claudeModsEnabled("2.1.330", {}), true);
    assert.equal(claudeModsEnabled("2.1.286", {}), false);
    // Unknown: an old release would only carry a dead key.
    assert.equal(claudeModsEnabled("", {}), false);
    assert.equal(claudeModsEnabled("2.1.330", { NEXUS_CLAUDE_MODS: "0" }), false);
  });

  it("recognizes a Nexus entry from any install location", () => {
    assert.equal(isNexusModEntry(MOD), true);
    assert.equal(isNexusModEntry(`${STALE}/`), true);
    assert.equal(isNexusModEntry("C:\\nexus\\packages\\setup-cli\\mods\\ultrafast-fireworks"), true);
    assert.equal(isNexusModEntry("/opt/my-mods/ultrafast-fireworks"), false);
    assert.equal(isNexusModEntry("/opt/mods/ultrafast-fireworks-fork"), false);
  });

  it("never claims a user's own plugin folder with the same name", async () => {
    await withTempHome("mods-own-folder", async (home) => {
      const mine = path.join(home, "plugins", "mods", "ultrafast-fireworks");
      await mkdir(path.join(mine, ".claude-plugin"), { recursive: true });
      await writeFile(path.join(mine, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "my-fireworks" }));
      assert.equal(isNexusModEntry(mine), false);
      // Gone, and not where a Nexus install keeps it: not claimed either.
      assert.equal(isNexusModEntry(path.join(home, "gone", "mods", "ultrafast-fireworks")), false);
      const settings = { env: { [CLAUDE_PLUGIN_DIRS_ENV]: mine } };
      assert.equal(withClaudeMods(settings, { ...opts, delimiter: path.delimiter, enabled: true }).env[CLAUDE_PLUGIN_DIRS_ENV],
        [mine, MOD].join(path.delimiter));
      assert.equal(stripClaudeMods(settings).changed, false);
    });
  });

  it("rejects oversized, symlinked, and FIFO plugin.json manifests without blocking", async () => {
    await withTempHome("mods-unsafe-manifest-", async (home) => {
      // Oversized (> 64 KiB) manifest containing the Nexus plugin name must be rejected.
      const bigEntry = path.join(home, "plugins-big", "mods", "ultrafast-fireworks");
      await mkdir(path.join(bigEntry, ".claude-plugin"), { recursive: true });
      const oversized = JSON.stringify({ name: "nexus-ultrafast", pad: "x".repeat(65 * 1024) });
      await writeFile(path.join(bigEntry, ".claude-plugin", "plugin.json"), oversized, "utf8");
      assert.equal(isNexusModEntry(bigEntry), false);

      if (process.platform === "win32") return;

      // Symlinked plugin.json pointing to a valid Nexus manifest must not be followed.
      const realManifest = path.join(home, "real-plugin.json");
      await writeFile(realManifest, JSON.stringify({ name: "nexus-ultrafast" }), "utf8");
      const symlinkEntry = path.join(home, "plugins-sym", "mods", "ultrafast-fireworks");
      await mkdir(path.join(symlinkEntry, ".claude-plugin"), { recursive: true });
      await symlink(realManifest, path.join(symlinkEntry, ".claude-plugin", "plugin.json"));
      assert.equal(isNexusModEntry(symlinkEntry), false);

      // Symlinked .claude-plugin directory must not be followed either.
      const realPluginDir = path.join(home, "real-plugin-dir");
      await mkdir(realPluginDir, { recursive: true });
      await writeFile(path.join(realPluginDir, "plugin.json"), JSON.stringify({ name: "nexus-ultrafast" }), "utf8");
      const symlinkDirEntry = path.join(home, "plugins-symdir", "mods", "ultrafast-fireworks");
      await mkdir(symlinkDirEntry, { recursive: true });
      await symlink(realPluginDir, path.join(symlinkDirEntry, ".claude-plugin"));
      assert.equal(isNexusModEntry(symlinkDirEntry), false);

      // FIFO at plugin.json must return immediately without blocking.
      const fifoEntry = path.join(home, "plugins-fifo", "mods", "ultrafast-fireworks");
      await mkdir(path.join(fifoEntry, ".claude-plugin"), { recursive: true });
      const fifoPath = path.join(fifoEntry, ".claude-plugin", "plugin.json");
      const mkfifo = spawnSync("mkfifo", [fifoPath], { encoding: "utf8" });
      if (mkfifo.status === 0) {
        assert.equal(isNexusModEntry(fifoEntry), false);
      }
    });
  });

  it("never claims or replaces symlinked or unsafe user plugins in install-shaped paths", async () => {
    await withTempHome("mods-install-shaped-unsafe-", async (home) => {
      // Oversized and malformed manifests in install-shaped paths must not fall back to INSTALL_SIGNS.
      const oversizedEntry = path.join(home, ".nexus", "oversized", "mods", "ultrafast-fireworks");
      await mkdir(path.join(oversizedEntry, ".claude-plugin"), { recursive: true });
      await writeFile(
        path.join(oversizedEntry, ".claude-plugin", "plugin.json"),
        JSON.stringify({ name: "my-user-plugin", pad: "x".repeat(65 * 1024) }),
        "utf8",
      );
      assert.equal(isNexusModEntry(oversizedEntry), false);

      const malformedEntry = path.join(home, ".nexus", "malformed", "mods", "ultrafast-fireworks");
      await mkdir(path.join(malformedEntry, ".claude-plugin"), { recursive: true });
      await writeFile(path.join(malformedEntry, ".claude-plugin", "plugin.json"), "{not-json", "utf8");
      assert.equal(isNexusModEntry(malformedEntry), false);

      // Genuinely missing old install paths still fall back to INSTALL_SIGNS.
      assert.equal(isNexusModEntry(path.join(home, "gone", "setup-cli", "mods", "ultrafast-fireworks")), true);

      if (process.platform === "win32") return;

      // User plugin in an install-shaped path with a symlinked plugin.json must not be replaced or removed.
      const userManifest = path.join(home, "user-manifest.json");
      await writeFile(userManifest, JSON.stringify({ name: "my-user-plugin" }), "utf8");
      const symlinkManifestEntry = path.join(home, "setup-cli", "mods", "ultrafast-fireworks");
      await mkdir(path.join(symlinkManifestEntry, ".claude-plugin"), { recursive: true });
      await symlink(userManifest, path.join(symlinkManifestEntry, ".claude-plugin", "plugin.json"));
      assert.equal(isNexusModEntry(symlinkManifestEntry), false);
      const manifestSettings = { env: { [CLAUDE_PLUGIN_DIRS_ENV]: symlinkManifestEntry } };
      assert.equal(
        withClaudeMods(manifestSettings, { ...opts, delimiter: path.delimiter, enabled: true }).env[CLAUDE_PLUGIN_DIRS_ENV],
        [symlinkManifestEntry, MOD].join(path.delimiter),
      );
      assert.equal(stripClaudeMods(manifestSettings, { ...opts, delimiter: path.delimiter }).changed, false);

      // User plugin in an install-shaped path with a symlinked .claude-plugin directory must not be replaced or removed.
      const userPluginDir = path.join(home, "user-claude-plugin");
      await mkdir(userPluginDir, { recursive: true });
      await writeFile(path.join(userPluginDir, "plugin.json"), JSON.stringify({ name: "my-user-plugin" }), "utf8");
      const symlinkDirEntry = path.join(home, ".nexus", "custom", "mods", "ultrafast-fireworks");
      await mkdir(symlinkDirEntry, { recursive: true });
      await symlink(userPluginDir, path.join(symlinkDirEntry, ".claude-plugin"));
      assert.equal(isNexusModEntry(symlinkDirEntry), false);
      const dirSettings = { env: { [CLAUDE_PLUGIN_DIRS_ENV]: symlinkDirEntry } };
      assert.equal(
        withClaudeMods(dirSettings, { ...opts, delimiter: path.delimiter, enabled: true }).env[CLAUDE_PLUGIN_DIRS_ENV],
        [symlinkDirEntry, MOD].join(path.delimiter),
      );
      assert.equal(stripClaudeMods(dirSettings, { ...opts, delimiter: path.delimiter }).changed, false);
    });
  });

  it("doesn't install from a path that holds the list separator", () => {
    const settings = { env: { [CLAUDE_PLUGIN_DIRS_ENV]: `/mine:${STALE}` } };
    const next = withClaudeMods(settings, { modDir: "/odd:path/mods/ultrafast-fireworks", delimiter: ":", enabled: true });
    assert.equal(next.env[CLAUDE_PLUGIN_DIRS_ENV], "/mine");
  });

  it("adds the mod, keeping a user's own entries first", () => {
    assert.deepEqual(withClaudeMods({ env: {} }, { ...opts, enabled: true }).env, { [CLAUDE_PLUGIN_DIRS_ENV]: MOD });
    assert.deepEqual(
      withClaudeMods({ env: { [CLAUDE_PLUGIN_DIRS_ENV]: "/mine" } }, { ...opts, enabled: true }).env,
      { [CLAUDE_PLUGIN_DIRS_ENV]: `/mine:${MOD}` },
    );
    // No env block at all.
    assert.deepEqual(withClaudeMods({}, { ...opts, enabled: true }).env, { [CLAUDE_PLUGIN_DIRS_ENV]: MOD });
  });

  it("re-points a stale Nexus path where it stands and drops duplicates", () => {
    const settings = { env: { [CLAUDE_PLUGIN_DIRS_ENV]: `${STALE}:/mine:${MOD}` } };
    assert.equal(withClaudeMods(settings, { ...opts, enabled: true }).env[CLAUDE_PLUGIN_DIRS_ENV], `${MOD}:/mine`);
  });

  it("returns the same object when nothing changes", () => {
    const installed = { env: { [CLAUDE_PLUGIN_DIRS_ENV]: `/mine:${MOD}` } };
    assert.equal(withClaudeMods(installed, { ...opts, enabled: true }), installed);
    const none = { env: { OTHER: "1" } };
    assert.equal(withClaudeMods(none, { ...opts, enabled: false }), none);
    assert.equal(stripClaudeMods(none, opts).changed, false);
  });

  it("removes only the Nexus entry, and the key when nothing else is left", () => {
    const shared = stripClaudeMods({ env: { [CLAUDE_PLUGIN_DIRS_ENV]: `/mine:${MOD}`, OTHER: "1" } }, opts);
    assert.equal(shared.changed, true);
    assert.deepEqual(shared.settings.env, { [CLAUDE_PLUGIN_DIRS_ENV]: "/mine", OTHER: "1" });
    const alone = stripClaudeMods({ env: { [CLAUDE_PLUGIN_DIRS_ENV]: MOD, OTHER: "1" } }, opts);
    assert.deepEqual(alone.settings.env, { OTHER: "1" });
  });

  it("leaves a value it doesn't understand alone", () => {
    const odd = { env: { [CLAUDE_PLUGIN_DIRS_ENV]: ["/mine"] } };
    assert.equal(withClaudeMods(odd, { ...opts, enabled: true }), odd);
  });

  it("uses the platform's list separator", () => {
    const win = withClaudeMods({ env: { [CLAUDE_PLUGIN_DIRS_ENV]: "C:\\mine" } }, {
      enabled: true,
      modDir: "C:\\nexus\\mods\\ultrafast-fireworks",
      delimiter: ";",
    });
    assert.equal(win.env[CLAUDE_PLUGIN_DIRS_ENV], "C:\\mine;C:\\nexus\\mods\\ultrafast-fireworks");
  });

  it("points at the mod this install ships", () => {
    assert.ok(existsSync(path.join(ultrafastModDir(), ".claude-plugin", "plugin.json")));
    assert.ok(existsSync(path.join(ultrafastModDir(), "hooks", "hooks.json")));
    assert.equal(isNexusModEntry(ultrafastModDir()), true);
  });
});

describe("`nexus claude on/off` and the banner mod", () => {
  const ENV = { FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", NEXUS_CLAUDE_MODS: "" };

  async function connect(home, version) {
    seedServerlessCatalogCache(home, [mockServerlessModel({
      name: "accounts/fireworks/models/glm-5p3",
      aliases: ["accounts/fireworks/routers/glm-latest"],
    })]);
    const env = { ...ENV, HOME: home, NEXUS_TEST_CLAUDE_VERSION: version };
    const login = await runFireconnect(["login", "--api-key", "fw_test_key_12345"], env);
    assert.equal(login.code, 0, login.stderr);
    const on = await runFireconnect(["claude", "on"], env);
    assert.equal(on.code, 0, on.stderr);
    return env;
  }

  it("adds the mod beside a user's own plugin dir, and off restores the file byte for byte", async () => {
    await withTempHome("claude-mods-on-off", async (home) => {
      const settingsPath = path.join(home, ".claude", "settings.json");
      await mkdir(path.dirname(settingsPath), { recursive: true });
      const original = `{\n  "env": { "${CLAUDE_PLUGIN_DIRS_ENV}": "/opt/my-plugins" },\n  "theme": "dark"\n}\n`;
      await writeFile(settingsPath, original);

      const env = await connect(home, "2.1.330 (Claude Code)");
      const on = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(on.env[CLAUDE_PLUGIN_DIRS_ENV], ["/opt/my-plugins", ultrafastModDir()].join(path.delimiter));

      const off = await runFireconnect(["claude", "off"], env);
      assert.equal(off.code, 0, off.stderr);
      assert.equal(await readFile(settingsPath, "utf8"), original);
    });
  });

  it("skips old releases, then backfills the mod once on upgrade and restores user plugins on off", async () => {
    await withTempHome("claude-mods-old", async (home) => {
      const settingsPath = path.join(home, ".claude", "settings.json");
      const original = JSON.stringify({ env: { [CLAUDE_PLUGIN_DIRS_ENV]: "/opt/my-plugins" }, theme: "dark" });
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, original);
      const env = await connect(home, "2.1.250 (Claude Code)");
      const settings = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(settings.env[CLAUDE_PLUGIN_DIRS_ENV], "/opt/my-plugins");
      assert.ok(settings.statusLine, "the status line still plays the banner there");
      env.NEXUS_TEST_CLAUDE_VERSION = CLAUDE_CODE_MODS_MIN_VERSION;
      for (const disabled of [true, false, false]) {
        const result = await runFireconnect(["finalize-install"], { ...env, NEXUS_CLAUDE_MODS: disabled ? "0" : "" });
        assert.equal(result.code, 0, result.stderr);
        const next = JSON.parse(await readFile(settingsPath, "utf8"));
        assert.equal(next.env[CLAUDE_PLUGIN_DIRS_ENV], disabled
          ? "/opt/my-plugins"
          : ["/opt/my-plugins", ultrafastModDir()].join(path.delimiter));
      }
      const off = await runFireconnect(["claude", "off"], env);
      assert.equal(off.code, 0, off.stderr);
      assert.equal(await readFile(settingsPath, "utf8"), original);
    });
  });
});
