import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { describe, it } from "node:test";

import { finalizeInstallOrUpgrade, refreshModelSources } from "../../lib/system/finalize-install.mjs";
import { writeGlobalConfig } from "../../lib/config/global-config.mjs";
import {
  disableDroidFireworks,
  droidDataDir,
  droidKeyHelperCommand,
  droidSettingsPath,
  enableDroidFireworks,
  parseDroidSettings,
} from "../../lib/harnesses/droid/core.mjs";
import {
  DROID_KEY_HELPER_MOVED_NOTE,
  nexusDroidKeyHelperCommand,
} from "../../lib/harnesses/droid/key-helper.mjs";
import {
  disablePiRoamFireworks,
  enablePiRoamFireworks,
  parsePiRoamModels,
  piRoamDataDir,
  piRoamEntryKeyCommand,
  piRoamModelsPath,
} from "../../lib/harnesses/pi-roam/core.mjs";
import {
  PI_ROAM_KEY_COMMAND_MOVED_NOTE,
  nexusPiRoamKeyCommand,
} from "../../lib/harnesses/pi-roam/key-helper.mjs";
import { claudeKeyHelperParts } from "../../lib/harnesses/claude/key-helper.mjs";
import { HARNESS } from "../../lib/harness/id.mjs";
import {
  readCatalogCache,
  setServerlessCatalogSnapshot,
} from "../../lib/fireworks/serverless-catalog-cache.mjs";
import { mockServerlessModel, withTempHome, withTempHomeEnv } from "../helpers.mjs";

async function withoutNexusTest(fn) {
  const prev = process.env.NEXUS_TEST;
  delete process.env.NEXUS_TEST;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.NEXUS_TEST;
    else process.env.NEXUS_TEST = prev;
  }
}

describe("finalizeInstallOrUpgrade", () => {
  it("ensures deps, reprobes storage, and reconciles (injectable)", async () => {
    await withTempHome("finalize-install-", async (home) => {
      const calls = [];
      const result = await finalizeInstallOrUpgrade({
        home,
        installDir: `${home}/.nexus/cli`,
        setupDir: "/nonexistent-setup-for-test",
        log: (...args) => calls.push(["log", ...args]),
        ensureDeps: (dir) => {
          calls.push(["ensureDeps", dir]);
          return true;
        },
        reprobe: async (h) => {
          calls.push(["reprobe", h]);
          return { migrated: true, backend: { backend: "keychain" } };
        },
        migrate: async (h) => {
          calls.push(["migrate", h]);
          return ["Enabled MCP tool search for Claude Code (ENABLE_TOOL_SEARCH) — restart Claude Code to pick it up."];
        },
        reconcile: async (h) => {
          calls.push(["reconcile", h]);
          return ["Rebaked Claude Code API key — restart Claude Code to pick it up."];
        },
        codexSignIn: async (h) => {
          calls.push(["codexSignIn", h]);
          return ["Switched Codex to its own sign-in."];
        },
        claudeKeyHelper: async (h) => {
          calls.push(["claudeKeyHelper", h]);
          return ["Removed your Fireworks key from Claude Code's settings.json."];
        },
        providerKeys: async (h) => {
          calls.push(["providerKeys", h]);
          return [];
        },
        refreshCatalog: async (h) => {
          calls.push(["refreshCatalog", h]);
        },
        rename: async (h) => {
          calls.push(["rename", h]);
          return ["Moved ~/.fireconnect to ~/.nexus."];
        },
      });

      assert.equal(result.migrated, true);
      assert.deepEqual(result.notes, [
        "Moved ~/.fireconnect to ~/.nexus.",
        "Enabled MCP tool search for Claude Code (ENABLE_TOOL_SEARCH) — restart Claude Code to pick it up.",
        "Rebaked Claude Code API key — restart Claude Code to pick it up.",
        "Switched Codex to its own sign-in.",
        "Removed your Fireworks key from Claude Code's settings.json.",
      ]);
      // The rename runs before any network work: open harness sessions call
      // the paths it repoints. Codex's re-on runs after the rebake, so it
      // reuses a literal key.
      assert.deepEqual(
        calls.filter(([name]) => name !== "log").map(([name]) => name),
        // Claude's key-helper re-on runs before the provider-keys re-on,
        // which would otherwise move the key without saying so.
        ["rename", "reprobe", "refreshCatalog", "migrate", "reconcile", "codexSignIn", "claudeKeyHelper", "providerKeys"],
      );
      assert.ok(calls.some(([name, msg]) => name === "log" && /Moved Fireworks API key/.test(String(msg))));
      assert.ok(calls.some(([name, msg]) => name === "log" && /ENABLE_TOOL_SEARCH/.test(String(msg))));
      assert.ok(calls.some(([name, msg]) => name === "log" && /Rebaked Claude Code/.test(String(msg))));
    });
  });

  it("stops before touching ~/.nexus when it belongs to another program", async () => {
    await withTempHome("finalize-foreign-", async (home) => {
      await mkdir(path.join(home, ".fireconnect"), { recursive: true });
      await writeFile(path.join(home, ".fireconnect/config.json"), "{}\n");
      await mkdir(path.join(home, ".nexus"), { recursive: true });
      await writeFile(path.join(home, ".nexus/settings.ini"), "other=1\n");
      const calls = [];
      const spy = (name) => async () => {
        calls.push(name);
        return { migrated: false, backend: { backend: "keychain" } };
      };

      const result = await finalizeInstallOrUpgrade({
        home,
        installDir: `${home}/.nexus/cli`,
        setupDir: "/nonexistent-setup-for-test",
        log: () => {},
        ensureDeps: () => {
          calls.push("ensureDeps");
          return true;
        },
        reprobe: spy("reprobe"),
        refreshCatalog: spy("refreshCatalog"),
        migrate: spy("migrate"),
        reconcile: spy("reconcile"),
        codexSignIn: spy("codexSignIn"),
      });

      assert.equal(result.renameBlocked, true);
      assert.deepEqual(result.notes, [
        "~/.nexus belongs to another program, so your FireConnect settings stay in ~/.fireconnect. "
        + "Rename or remove ~/.nexus, then upgrade again.",
      ]);
      assert.deepEqual(calls, [], "no deps, key, catalog, or harness step runs against the other program's directory");
      assert.deepEqual(await readdir(path.join(home, ".nexus")), ["settings.ini"]);
    });
  });

  it("prints the per-harness moves off FireRouter once, as one block at the end", async () => {
    await withTempHome("finalize-nexus-auto-moves-", async (home) => {
      const logged = [];
      const result = await finalizeInstallOrUpgrade({
        home,
        setupDir: "/nonexistent-setup-for-test",
        log: (line) => logged.push(line),
        ensureDeps: () => true,
        reprobe: async () => ({ migrated: false }),
        refreshCatalog: async () => {},
        rename: async () => [],
        migrate: async () => [
          "FireRouter is now Nexus Auto: moved OpenCode to `auto`. Restart OpenCode to pick it up.",
          "Refreshed Claude Code's /model picker.",
          "FireRouter is now Nexus Auto: moved Claude Code to `auto`. Restart Claude Code to pick it up.",
        ],
        reconcile: async () => [],
        codexSignIn: async () => [
          "FireRouter is now Nexus Auto: moved Codex to `auto` and removed the FireRouter rows from its model list. Restart Codex to pick it up.",
        ],
        providerKeys: async () => [],
      });
      const block = [
        "Nexus Auto replaces FireRouter:",
        "  - Moved OpenCode to `auto`. Restart OpenCode to pick it up.",
        "  - Moved Claude Code to `auto`. Restart Claude Code to pick it up.",
        "  - Moved Codex to `auto` and removed the FireRouter rows from its model list. Restart Codex to pick it up.",
      ].join("\n");
      assert.deepEqual(logged, ["Refreshed Claude Code's /model picker.", block]);
      assert.deepEqual(result.notes, logged);
    });
  });

  it("prints the recovery steps when reprobe finds an undecryptable key store", async () => {
    await withTempHome("finalize-key-store-error-", async (home) => {
      const logged = [];
      const keyStoreError = new Error("The encrypted key store can't be decrypted with the current master key.");
      const result = await finalizeInstallOrUpgrade({
        home,
        setupDir: "/nonexistent-setup-for-test",
        log: (line) => logged.push(line),
        ensureDeps: () => true,
        reprobe: async () => ({ migrated: false, backend: { backend: "plaintext" }, keyStoreError }),
        refreshCatalog: async () => {},
        rename: async () => [],
        migrate: async () => [],
        reconcile: async () => [],
        codexSignIn: async () => [],
        providerKeys: async () => [],
      });
      assert.equal(result.migrated, false);
      assert.deepEqual(logged, [keyStoreError.message]);
    });
  });

  it("swallows reprobe and reconcile failures (best-effort)", async () => {
    await withTempHome("finalize-best-effort-", async (home) => {
      const result = await finalizeInstallOrUpgrade({
        home,
        setupDir: "/nonexistent-setup-for-test",
        log: () => {},
        ensureDeps: () => true,
        reprobe: async () => {
          throw new Error("probe boom");
        },
        migrate: async () => {
          throw new Error("migrate boom");
        },
        reconcile: async () => {
          throw new Error("reconcile boom");
        },
      });
      assert.equal(result.migrated, false);
      assert.deepEqual(result.notes, []);
    });
  });

  it("skips home-side work when HOME is empty", async () => {
    const calls = [];
    const result = await finalizeInstallOrUpgrade({
      home: "",
      installDir: "",
      setupDir: "/nonexistent-setup-for-test",
      log: () => {},
      ensureDeps: () => {
        calls.push("ensureDeps");
        return true;
      },
      reprobe: async () => {
        calls.push("reprobe");
        return { migrated: false, backend: { backend: "plaintext" } };
      },
      migrate: async () => {
        calls.push("migrate");
        return ["should-not-run"];
      },
      reconcile: async () => {
        calls.push("reconcile");
        return ["should-not-run"];
      },
    });
    assert.deepEqual(calls, []);
    assert.equal(result.migrated, false);
    assert.deepEqual(result.notes, []);
  });

  it("runs Pi Roam and Droid key-helper repointing right after Claude's and before providerKeys", async () => {
    await withTempHome("finalize-helper-order-", async (home) => {
      const calls = [];
      const result = await withoutNexusTest(() => finalizeInstallOrUpgrade({
        home,
        setupDir: "/nonexistent-setup-for-test",
        log: () => {},
        ensureDeps: () => true,
        reprobe: async () => ({ migrated: false }),
        refreshCatalog: async () => {},
        rename: async () => [],
        migrate: async () => [],
        reconcile: async () => [],
        codexSignIn: async () => {
          calls.push("codexSignIn");
          return [];
        },
        claudeKeyHelper: async () => {
          calls.push("claudeKeyHelper");
          return [];
        },
        piRoamKeyHelper: async (h) => {
          calls.push(["piRoamKeyHelper", h]);
          return [PI_ROAM_KEY_COMMAND_MOVED_NOTE];
        },
        droidKeyHelper: async (h) => {
          calls.push(["droidKeyHelper", h]);
          return [DROID_KEY_HELPER_MOVED_NOTE];
        },
        providerKeys: async () => {
          calls.push("providerKeys");
          return [];
        },
      }));

      assert.deepEqual(calls, [
        "codexSignIn",
        "claudeKeyHelper",
        ["piRoamKeyHelper", home],
        ["droidKeyHelper", home],
        "providerKeys",
      ]);
      assert.deepEqual(result.notes, [PI_ROAM_KEY_COMMAND_MOVED_NOTE, DROID_KEY_HELPER_MOVED_NOTE]);
    });
  });

  it("skips Pi Roam and Droid key-helper rewrites when NEXUS_TEST=1", async () => {
    await withTempHomeEnv("finalize-nexus-test-gate-", async (home) => {
      const key = ["fw", "test", "key", "12345"].join("_");
      const piOriginal = '{\n  "providers": { "ollama": { "apiKey": "ollama" } }\n}\n';
      const droidOriginal = '{\n  "model": "example-builtin-model"\n}\n';
      const piDefault = { modelsPath: piRoamModelsPath(home, "", { env: {} }), dataDir: piRoamDataDir(home) };
      const droidDefault = { settingsPath: droidSettingsPath(home), dataDir: droidDataDir(home) };

      await mkdir(path.dirname(piDefault.modelsPath), { recursive: true });
      await writeFile(piDefault.modelsPath, piOriginal);
      await mkdir(path.dirname(droidDefault.settingsPath), { recursive: true });
      await writeFile(droidDefault.settingsPath, droidOriginal);

      const currentPi = nexusPiRoamKeyCommand(home);
      const currentDroid = nexusDroidKeyHelperCommand(home);
      const oldPi = currentPi.replace(claudeKeyHelperParts(currentPi).entry[0], path.join(home, "old", "nexus-key-export.mjs"));
      const oldDroid = currentDroid.replace(claudeKeyHelperParts(currentDroid).entry[0], path.join(home, "old", "nexus-key-export.mjs"));

      await enablePiRoamFireworks({
        ...piDefault,
        effectiveApiKey: key,
        keyCommand: oldPi,
        catalogModelIds: ["auto"],
        catalogAvailable: true,
      });
      await enableDroidFireworks({
        ...droidDefault,
        effectiveApiKey: key,
        apiKeyHelper: oldDroid,
        catalogModelIds: ["auto"],
        catalogAvailable: true,
      });
      await writeGlobalConfig(home, {
        harnesses: {
          [HARNESS.PI_ROAM]: { enabled: true, provider: "fireworks" },
          [HARNESS.FACTORY]: { enabled: true, provider: "fireworks" },
        },
      });

      const piBefore = await readFile(piDefault.modelsPath, "utf8");
      const droidBefore = await readFile(droidDefault.settingsPath, "utf8");
      const result = await finalizeInstallOrUpgrade({
        home,
        setupDir: "/nonexistent-setup-for-test",
        log: () => {},
        ensureDeps: () => true,
        reprobe: async () => ({ migrated: false }),
        refreshCatalog: async () => {},
        rename: async () => [],
        migrate: async () => [],
        reconcile: async () => [],
        codexSignIn: async () => [],
        claudeKeyHelper: async () => [],
        providerKeys: async () => [],
      });

      assert.equal(process.env.NEXUS_TEST, "1");
      assert.deepEqual(result.notes, []);
      assert.equal(await readFile(piDefault.modelsPath, "utf8"), piBefore);
      assert.equal(await readFile(droidDefault.settingsPath, "utf8"), droidBefore);
    });
  });

  it("repoints stale Pi Roam and Droid helpers (default and custom --config-path) end-to-end while keeping exact off restore", async () => {
    await withTempHomeEnv("finalize-repoint-e2e-", async (home) => {
      const key = ["fw", "test", "key", "12345"].join("_");
      const piOriginal = '{\n  "providers": { "ollama": { "apiKey": "ollama" } }\n}\n';
      const droidOriginal = '{\n  "model": "example-builtin-model"\n}\n';
      const piDefault = { modelsPath: piRoamModelsPath(home, "", { env: {} }), dataDir: piRoamDataDir(home) };
      const piCustom = { modelsPath: path.join(home, "custom-roam", "models.json"), dataDir: piRoamDataDir(home) };
      const droidDefault = { settingsPath: droidSettingsPath(home), dataDir: droidDataDir(home) };
      const droidCustom = { settingsPath: path.join(home, "custom-droid", "settings.json"), dataDir: droidDataDir(home) };

      for (const file of [piDefault.modelsPath, piCustom.modelsPath]) {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, piOriginal);
      }
      for (const file of [droidDefault.settingsPath, droidCustom.settingsPath]) {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, droidOriginal);
      }

      const currentPi = nexusPiRoamKeyCommand(home);
      const currentDroid = nexusDroidKeyHelperCommand(home);
      const oldPi = currentPi.replace(claudeKeyHelperParts(currentPi).entry[0], path.join(home, "old", "nexus-key-export.mjs"));
      const oldDroid = currentDroid.replace(claudeKeyHelperParts(currentDroid).entry[0], path.join(home, "old", "nexus-key-export.mjs"));

      for (const target of [piDefault, piCustom]) {
        await enablePiRoamFireworks({
          ...target,
          effectiveApiKey: key,
          keyCommand: oldPi,
          catalogModelIds: ["auto"],
          catalogAvailable: true,
        });
      }
      for (const target of [droidDefault, droidCustom]) {
        await enableDroidFireworks({
          ...target,
          effectiveApiKey: key,
          apiKeyHelper: oldDroid,
          catalogModelIds: ["auto"],
          catalogAvailable: true,
        });
      }
      await writeGlobalConfig(home, {
        harnesses: {
          [HARNESS.PI_ROAM]: { enabled: true, provider: "fireworks", customPaths: [{ configPath: piCustom.modelsPath }] },
          [HARNESS.FACTORY]: { enabled: true, provider: "fireworks", customPaths: [{ configPath: droidCustom.settingsPath }] },
        },
      });

      const logged = [];
      const result = await withoutNexusTest(() => finalizeInstallOrUpgrade({
        home,
        setupDir: "/nonexistent-setup-for-test",
        log: (line) => logged.push(line),
        ensureDeps: () => true,
        reprobe: async () => ({ migrated: false }),
        refreshCatalog: async () => {},
        rename: async () => [],
        migrate: async () => [],
        reconcile: async () => [],
        codexSignIn: async () => [],
        claudeKeyHelper: async () => [],
        providerKeys: async () => [],
      }));

      assert.deepEqual(result.notes, [PI_ROAM_KEY_COMMAND_MOVED_NOTE, DROID_KEY_HELPER_MOVED_NOTE]);
      assert.deepEqual(logged, result.notes);
      assert.doesNotMatch(PI_ROAM_KEY_COMMAND_MOVED_NOTE, /restart/i);
      assert.match(DROID_KEY_HELPER_MOVED_NOTE, /Restart Droid/);

      for (const target of [piDefault, piCustom]) {
        const raw = await readFile(target.modelsPath, "utf8");
        assert.equal(piRoamEntryKeyCommand(parsePiRoamModels(raw)), currentPi);
        assert.ok(!raw.includes(key));
        assert.equal(await disablePiRoamFireworks(target), "restored");
        assert.equal(await readFile(target.modelsPath, "utf8"), piOriginal);
      }
      for (const target of [droidDefault, droidCustom]) {
        const raw = await readFile(target.settingsPath, "utf8");
        assert.equal(droidKeyHelperCommand(parseDroidSettings(raw)), currentDroid);
        assert.ok(!raw.includes(key));
        assert.equal(await disableDroidFireworks(target), "restored");
        assert.equal(await readFile(target.settingsPath, "utf8"), droidOriginal);
      }
    });
  });

  it("repoints a default Droid config backed up in a recorded --data-dir and preserves exact JSONC restore", async () => {
    await withTempHomeEnv("finalize-droid-data-dir-", async (home) => {
      const key = ["fw", "test", "key", "12345"].join("_");
      const droidOriginal = '{\n  // user comment\n  "model": "example-builtin-model"\n}\n';
      const customDataDir = path.join(home, "droid-custom-backups");
      const target = { settingsPath: droidSettingsPath(home), dataDir: customDataDir };
      await mkdir(path.dirname(target.settingsPath), { recursive: true });
      await writeFile(target.settingsPath, droidOriginal);

      const currentDroid = nexusDroidKeyHelperCommand(home);
      const oldDroid = currentDroid.replace(claudeKeyHelperParts(currentDroid).entry[0], path.join(home, "old", "nexus-key-export.mjs"));
      await enableDroidFireworks({
        ...target,
        effectiveApiKey: key,
        apiKeyHelper: oldDroid,
        catalogModelIds: ["auto"],
        catalogAvailable: true,
      });
      await writeGlobalConfig(home, {
        harnesses: {
          [HARNESS.FACTORY]: { enabled: true, provider: "fireworks", customPaths: [{ dataDir: customDataDir }] },
        },
      });

      const result = await withoutNexusTest(() => finalizeInstallOrUpgrade({
        home,
        setupDir: "/nonexistent-setup-for-test",
        log: () => {},
        ensureDeps: () => true,
        reprobe: async () => ({ migrated: false }),
        refreshCatalog: async () => {},
        rename: async () => [],
        migrate: async () => [],
        reconcile: async () => [],
        codexSignIn: async () => [],
        claudeKeyHelper: async () => [],
        piRoamKeyHelper: async () => [],
        providerKeys: async () => [],
      }));

      assert.deepEqual(result.notes, [DROID_KEY_HELPER_MOVED_NOTE]);
      const raw = await readFile(target.settingsPath, "utf8");
      assert.equal(droidKeyHelperCommand(parseDroidSettings(raw)), currentDroid);
      assert.ok(!raw.includes(key));
      assert.equal(await disableDroidFireworks(target), "restored");
      assert.equal(await readFile(target.settingsPath, "utf8"), droidOriginal);
    });
  });
});

describe("refreshModelSources", () => {
  it("refreshes the cache when a key resolves and the fetch succeeds", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "fc-refresh-"));
    const prevHome = process.env.HOME;
    const prevKey = process.env.FIREWORKS_API_KEY;
    const previousFetch = globalThis.fetch;
    process.env.HOME = home;
    delete process.env.FIREWORKS_API_KEY;
    await writeGlobalConfig(home, { apiKey: "fw_test_refresh_key" });
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({ object: "list", data: [mockServerlessModel()] }),
    });
    try {
      assert.equal((await refreshModelSources(home)).serverless, true);
      assert.ok(
        readCatalogCache()?.snapshot.entries.some((entry) => entry.shortId === "glm-5p2"),
        "fetched rows are persisted",
      );
    } finally {
      globalThis.fetch = previousFetch;
      if (prevKey === undefined) delete process.env.FIREWORKS_API_KEY;
      else process.env.FIREWORKS_API_KEY = prevKey;
      process.env.HOME = prevHome;
      setServerlessCatalogSnapshot(null);
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("skips silently with no resolvable key", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "fc-refresh-nokey-"));
    const prevHome = process.env.HOME;
    const prevKey = process.env.FIREWORKS_API_KEY;
    process.env.HOME = home;
    delete process.env.FIREWORKS_API_KEY;
    try {
      assert.equal((await refreshModelSources(home)).serverless, false);
      assert.equal(readCatalogCache(), null);
    } finally {
      if (prevKey === undefined) delete process.env.FIREWORKS_API_KEY;
      else process.env.FIREWORKS_API_KEY = prevKey;
      process.env.HOME = prevHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps the old cache when the fetch fails", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "fc-refresh-offline-"));
    const prevHome = process.env.HOME;
    const prevKey = process.env.FIREWORKS_API_KEY;
    const previousFetch = globalThis.fetch;
    process.env.HOME = home;
    delete process.env.FIREWORKS_API_KEY;
    await writeGlobalConfig(home, { apiKey: "fw_test_refresh_key" });
    globalThis.fetch = async () => {
      throw new Error("network unreachable");
    };
    try {
      assert.equal((await refreshModelSources(home)).serverless, false);
      assert.equal(readCatalogCache(), null);
    } finally {
      globalThis.fetch = previousFetch;
      if (prevKey === undefined) delete process.env.FIREWORKS_API_KEY;
      else process.env.FIREWORKS_API_KEY = prevKey;
      process.env.HOME = prevHome;
      setServerlessCatalogSnapshot(null);
      rmSync(home, { recursive: true, force: true });
    }
  });
});
