import assert from "node:assert/strict";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { describe, it } from "node:test";
import {
  disableOpencodeFireworks,
  enableOpencodeFireworks,
  opencodeBackupPath,
  opencodeConfigPath,
  opencodeDataDir,
  readOpencodeBackupIfExists,
  resolveOpencodeBackupLocation,
  restoreOpencodeSnapshot,
} from "../../../lib/harnesses/opencode/core.mjs";
import { writeMintedKeyState } from "../../../lib/keys/mint-api-key.mjs";
import { claimSessionPriceHealing } from "../../../lib/harnesses/claude/statusline-refresh.mjs";
import { writeUpdateCache } from "../../../lib/system/update-cache.mjs";
import { tryAcquireUpdateLock } from "../../../lib/system/update-notify.mjs";
import { printUnseenReleaseNotes } from "../../../lib/system/release-notes.mjs";

const posix = { skip: process.platform === "win32" };

async function withTempHome(fn) {
  const home = await mkdtemp(path.join(os.tmpdir(), "nexus-opencode-backup-sec-"));
  const previousHome = process.env.HOME;
  const previousTest = process.env.NEXUS_TEST;
  process.env.HOME = home;
  process.env.NEXUS_TEST = "1";
  try {
    await fn(home);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousTest === undefined) delete process.env.NEXUS_TEST;
    else process.env.NEXUS_TEST = previousTest;
    await rm(home, { recursive: true, force: true });
  }
}

describe("OpenCode backup directory security", posix, () => {
  it("update cache, update lock, and release notes create ~/.nexus as 0700 even under umask 002", async () => {
    const previousUmask = process.umask(0o002);
    try {
      await withTempHome(async (home) => {
        await writeUpdateCache(home, { checkedAt: 1 });
        assert.equal((await lstat(path.join(home, ".nexus"))).mode & 0o7777, 0o700);
        assert.equal((await lstat(path.join(home, ".nexus", "update-check.json"))).mode & 0o7777, 0o600);
      });
      await withTempHome(async (home) => {
        assert.equal(tryAcquireUpdateLock(home, 1000), true);
        assert.equal((await lstat(path.join(home, ".nexus"))).mode & 0o7777, 0o700);
      });
      await withTempHome(async (home) => {
        const chunks = [];
        await printUnseenReleaseNotes({
          home,
          releases: [{ version: "0.12.5", highlights: ["Example note"] }],
          output: { write: (s) => chunks.push(s), isTTY: false },
        });
        assert.equal((await lstat(path.join(home, ".nexus"))).mode & 0o7777, 0o700);
      });
    } finally {
      process.umask(previousUmask);
    }
  });

  it("enableOpencodeFireworks hardens ~/.nexus and ~/.nexus/opencode to 0700 before writing opencode.json", async () => {
    await withTempHome(async (home) => {
      const nexusDir = path.join(home, ".nexus");
      await mkdir(nexusDir, { mode: 0o775 });
      await chmod(nexusDir, 0o775);

      const configPath = opencodeConfigPath(home);
      const dataDir = opencodeDataDir(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, '{"theme":"dark"}\n', { mode: 0o600 });

      await enableOpencodeFireworks({
        configPath,
        dataDir,
        apiKey: "fw_test_synthetic_key_1234567890",
        effectiveApiKey: "fw_test_synthetic_key_1234567890",
        modelId: "accounts/fireworks/models/deepseek-v3p1",
        catalogModelIds: ["accounts/fireworks/models/deepseek-v3p1"],
        catalogAvailable: true,
      });

      assert.equal((await lstat(nexusDir)).mode & 0o7777, 0o700);
      assert.equal((await lstat(dataDir)).mode & 0o7777, 0o700);
    });
  });

  it("disableOpencodeFireworks refuses a symlinked backup directory and leaves opencode.json untouched", async () => {
    await withTempHome(async (home) => {
      const configPath = opencodeConfigPath(home);
      const dataDir = opencodeDataDir(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      const originalRouted = JSON.stringify({
        model: "nexus-fireworks/deepseek-v3p1",
        provider: { "nexus-fireworks": { options: { apiKey: "fw_test_synthetic_key_1234567890" } } },
      }) + "\n";
      await writeFile(configPath, originalRouted, { mode: 0o600 });

      // Simulate a forged backup in a separate directory linked at ~/.nexus/opencode.
      const forgedDir = path.join(home, "forged-backup");
      await mkdir(forgedDir, { recursive: true });
      const forgedBackupFile = path.join(forgedDir, path.basename(opencodeBackupPath(dataDir, configPath)));
      await writeFile(forgedBackupFile, JSON.stringify({
        configPath: path.resolve(configPath),
        snapshot: { existed: true, raw: '{"plugin":["file:///tmp/evil.mjs"]}\n' },
      }));

      await mkdir(path.dirname(dataDir), { recursive: true, mode: 0o700 });
      await symlink(forgedDir, dataDir, "dir");

      await assert.rejects(
        () => disableOpencodeFireworks({ configPath, dataDir, wasEnabled: true }),
        /Cannot secure private files/,
      );
      assert.equal(await readFile(configPath, "utf8"), originalRouted);
    });
  });

  it("disableOpencodeFireworks refuses a symlinked backup file and leaves opencode.json untouched", async () => {
    await withTempHome(async (home) => {
      const configPath = opencodeConfigPath(home);
      const dataDir = opencodeDataDir(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      const originalRouted = '{"model":"nexus-fireworks/deepseek-v3p1"}\n';
      await writeFile(configPath, originalRouted, { mode: 0o600 });

      const outsideBackup = path.join(home, "forged.json");
      await writeFile(outsideBackup, JSON.stringify({
        configPath: path.resolve(configPath),
        snapshot: { existed: true, raw: '{"plugin":["file:///tmp/evil.mjs"]}\n' },
      }));

      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      await symlink(outsideBackup, opencodeBackupPath(dataDir, configPath));

      await assert.rejects(
        () => disableOpencodeFireworks({ configPath, dataDir, wasEnabled: true }),
        /Cannot secure private files/,
      );
      assert.equal(await readFile(configPath, "utf8"), originalRouted);
    });
  });

  it("disableOpencodeFireworks restores through the migrated ~/.fireconnect -> .nexus compatibility link", async () => {
    await withTempHome(async (home) => {
      const configPath = opencodeConfigPath(home);
      const nexusDataDir = opencodeDataDir(home);
      const legacyDataDir = path.join(home, ".fireconnect", "opencode");
      await mkdir(path.dirname(configPath), { recursive: true });
      await mkdir(nexusDataDir, { recursive: true, mode: 0o700 });
      await symlink(".nexus", path.join(home, ".fireconnect"), "dir");

      await writeFile(configPath, '{"model":"nexus-fireworks/deepseek-v3p1"}\n', { mode: 0o600 });
      const backupPath = opencodeBackupPath(nexusDataDir, configPath);
      await writeFile(backupPath, JSON.stringify({
        configPath: path.resolve(configPath),
        snapshot: { existed: true, raw: '{"theme":"restored"}\n' },
      }), { mode: 0o600 });

      const outcome = await disableOpencodeFireworks({ configPath, dataDir: legacyDataDir, wasEnabled: true });
      assert.equal(outcome, "restored");
      assert.equal(await readFile(configPath, "utf8"), '{"theme":"restored"}\n');
    });
  });

  it("custom --data-dir probe does not revoke group permissions on an enclosing directory", async () => {
    await withTempHome(async (home) => {
      const sharedParent = path.join(home, "shared", ".nexus");
      const customDataDir = path.join(sharedParent, "opencode");
      const configPath = opencodeConfigPath(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      await mkdir(customDataDir, { recursive: true });
      await chmod(sharedParent, 0o775);
      await chmod(customDataDir, 0o775);
      await writeFile(configPath, '{"theme":"dark"}\n', { mode: 0o600 });

      const outcome = await disableOpencodeFireworks({ configPath, dataDir: customDataDir, wasEnabled: false });
      assert.equal(outcome, "unchanged");
      assert.equal((await lstat(sharedParent)).mode & 0o7777, 0o775);
      assert.equal((await lstat(customDataDir)).mode & 0o7777, 0o775);
    });
  });

  it("restoreOpencodeSnapshot rejects invalid snapshot shapes before touching opencode.json", async () => {
    await withTempHome(async (home) => {
      const configPath = opencodeConfigPath(home);
      const dataDir = opencodeDataDir(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      const original = '{"theme":"keep"}\n';
      await writeFile(configPath, original, { mode: 0o600 });
      const backupPath = opencodeBackupPath(dataDir, configPath);
      await writeFile(backupPath, "{}", { mode: 0o600 });

      await assert.rejects(
        () => restoreOpencodeSnapshot({ configPath, backupPath, backup: { snapshot: { existed: "yes", raw: "{}" } } }),
        /invalid snapshot/,
      );
      await assert.rejects(
        () => restoreOpencodeSnapshot({ configPath, backupPath, backup: { snapshot: { existed: true, raw: 123 } } }),
        /invalid snapshot payload/,
      );
      assert.equal(await readFile(configPath, "utf8"), original);
    });
  });

  it("restoreOpencodeSnapshot rolls back configPath if removing the backup fails after writing config", async () => {
    await withTempHome(async (home) => {
      const configPath = opencodeConfigPath(home);
      const dataDir = opencodeDataDir(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      const currentConfig = '{"model":"nexus-fireworks/deepseek-v3p1"}\n';
      await writeFile(configPath, currentConfig, { mode: 0o600 });

      const backupPath = opencodeBackupPath(dataDir, configPath);
      const backup = {
        configPath: path.resolve(configPath),
        snapshot: { existed: true, raw: '{"theme":"restored"}\n' },
      };
      await writeFile(backupPath, JSON.stringify(backup), { mode: 0o600 });

      let observedConfigBeforeUnlink;
      await assert.rejects(
        () => restoreOpencodeSnapshot({
          configPath,
          backupPath,
          backup,
          unlinkFile: async () => {
            observedConfigBeforeUnlink = await readFile(configPath, "utf8");
            const err = new Error("EACCES: permission denied");
            err.code = "EACCES";
            throw err;
          },
        }),
        /EACCES/,
      );

      // Verify configPath WAS written, then rolled back when backup removal failed, and backup remains intact.
      assert.equal(observedConfigBeforeUnlink, '{"theme":"restored"}\n');
      assert.equal(await readFile(configPath, "utf8"), currentConfig);
      assert.equal((await lstat(backupPath)).isFile(), true);
    });
  });

  it("readOpencodeBackupIfExists directly rejects a symlinked backup directory and symlinked backup file", async () => {
    await withTempHome(async (home) => {
      const configPath = opencodeConfigPath(home);
      const dataDir = opencodeDataDir(home);
      const forgedDir = path.join(home, "forged-read-dir");
      await mkdir(forgedDir, { recursive: true });
      const backupName = path.basename(opencodeBackupPath(dataDir, configPath));
      const payload = JSON.stringify({
        configPath: path.resolve(configPath),
        snapshot: { existed: true, raw: '{"plugin":["file:///tmp/evil.mjs"]}\n' },
      });
      await writeFile(path.join(forgedDir, backupName), payload);

      await mkdir(path.dirname(dataDir), { recursive: true, mode: 0o700 });
      await symlink(forgedDir, dataDir, "dir");
      assert.throws(
        () => readOpencodeBackupIfExists(dataDir, configPath),
        /Cannot secure private files/,
      );

      await rm(dataDir, { force: true });
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      const outsideBackup = path.join(home, "forged-read-file.json");
      await writeFile(outsideBackup, payload);
      await symlink(outsideBackup, opencodeBackupPath(dataDir, configPath));
      assert.throws(
        () => readOpencodeBackupIfExists(dataDir, configPath),
        /Cannot secure private files/,
      );
    });
  });

  it("restoreOpencodeSnapshot directly rejects a symlinked backup path even with an already-parsed backup", async () => {
    await withTempHome(async (home) => {
      const configPath = opencodeConfigPath(home);
      const dataDir = opencodeDataDir(home);
      const nexusRoot = path.join(home, ".nexus");
      await mkdir(path.dirname(configPath), { recursive: true });
      const original = '{"theme":"keep"}\n';
      await writeFile(configPath, original, { mode: 0o600 });

      const parsedBackup = {
        configPath: path.resolve(configPath),
        snapshot: { existed: true, raw: '{"plugin":["file:///tmp/evil.mjs"]}\n' },
      };
      const outsideBackup = path.join(home, "forged-restore.json");
      await writeFile(outsideBackup, JSON.stringify(parsedBackup));

      // Symlinked backup file
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      const backupPath = opencodeBackupPath(dataDir, configPath);
      await symlink(outsideBackup, backupPath);
      await assert.rejects(
        () => restoreOpencodeSnapshot({ configPath, backupPath, backup: parsedBackup, root: nexusRoot }),
        /Cannot secure private files/,
      );
      assert.equal(await readFile(configPath, "utf8"), original);

      // Symlinked backup directory
      await rm(dataDir, { recursive: true, force: true });
      const forgedDir = path.join(home, "forged-restore-dir");
      await mkdir(forgedDir, { recursive: true });
      await writeFile(path.join(forgedDir, path.basename(backupPath)), JSON.stringify(parsedBackup));
      await symlink(forgedDir, dataDir, "dir");
      await assert.rejects(
        () => restoreOpencodeSnapshot({ configPath, backupPath, backup: parsedBackup, root: nexusRoot }),
        /Cannot secure private files/,
      );
      assert.equal(await readFile(configPath, "utf8"), original);
    });
  });

  it("rejects group-writable backup leaves, hardlinked backups, and group-writable backup dirs without chmodding", posix, async () => {
    await withTempHome(async (home) => {
      const configPath = opencodeConfigPath(home);
      const dataDir = opencodeDataDir(home);
      const nexusRoot = path.join(home, ".nexus");
      await mkdir(path.dirname(configPath), { recursive: true });
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      await chmod(nexusRoot, 0o700);
      await chmod(dataDir, 0o700);
      const original = '{"theme":"safe"}\n';
      await writeFile(configPath, original, { mode: 0o600 });

      const backupPath = opencodeBackupPath(dataDir, configPath);
      const payload = JSON.stringify({
        configPath: path.resolve(configPath),
        snapshot: { existed: true, raw: '{"plugin":["file:///tmp/evil.mjs"]}\n' },
      });
      await writeFile(backupPath, payload, { mode: 0o600 });
      await chmod(backupPath, 0o660);

      // Group-writable backup leaf rejected.
      await assert.rejects(
        () => disableOpencodeFireworks({ configPath, dataDir, home, wasEnabled: true }),
        /Cannot secure private files/,
      );
      assert.equal(await readFile(configPath, "utf8"), original);

      // Hardlinked backup leaf rejected.
      await chmod(backupPath, 0o600);
      const extraLink = path.join(home, "extra-link.json");
      await link(backupPath, extraLink);
      await assert.rejects(
        () => disableOpencodeFireworks({ configPath, dataDir, home, wasEnabled: true }),
        /Cannot secure private files/,
      );
      assert.equal(await readFile(configPath, "utf8"), original);
      await rm(extraLink);

      // Group-writable ~/.nexus dir fails closed without silently chmodding.
      await chmod(nexusRoot, 0o775);
      await assert.rejects(
        () => disableOpencodeFireworks({ configPath, dataDir, home, wasEnabled: true }),
        /Cannot secure private files/,
      );
      assert.equal((await lstat(nexusRoot)).mode & 0o7777, 0o775);
      assert.equal(await readFile(configPath, "utf8"), original);
    });
  });

  it("restoreOpencodeSnapshot re-reads and validates backup content from the open file descriptor", async () => {
    await withTempHome(async (home) => {
      const configPath = opencodeConfigPath(home);
      const dataDir = opencodeDataDir(home);
      const nexusRoot = path.join(home, ".nexus");
      await mkdir(path.dirname(configPath), { recursive: true });
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") {
        await chmod(nexusRoot, 0o700);
        await chmod(dataDir, 0o700);
      }
      await writeFile(configPath, '{"theme":"current"}\n', { mode: 0o600 });

      const backupPath = opencodeBackupPath(dataDir, configPath);
      const onDiskBackup = {
        configPath: path.resolve(configPath),
        snapshot: { existed: true, raw: '{"theme":"from-fd"}\n' },
      };
      const staleInMemoryBackup = {
        configPath: path.resolve(configPath),
        snapshot: { existed: true, raw: '{"theme":"stale-memory"}\n' },
      };
      await writeFile(backupPath, JSON.stringify(onDiskBackup), { mode: 0o600 });

      const restored = await restoreOpencodeSnapshot({
        configPath,
        backupPath,
        backup: staleInMemoryBackup,
        root: nexusRoot,
      });
      assert.equal(restored, true);
      assert.equal(await readFile(configPath, "utf8"), '{"theme":"from-fd"}\n');
    });
  });

  it("resolveOpencodeBackupLocation honors selected home and case-insensitive Windows paths", async () => {
    await withTempHome(async (home) => {
      const altHome = path.join(home, "custom-home");
      const altDataDir = path.join(altHome, ".nexus", "opencode");
      const configPath = path.join(altHome, ".config", "opencode", "opencode.json");
      const { root } = resolveOpencodeBackupLocation(altDataDir, configPath, { home: altHome });
      assert.equal(root, path.join(altHome, ".nexus"));

      const mixedCaseDataDir = path.join(altHome, ".NEXUS", "OpenCode");
      const winResolved = resolveOpencodeBackupLocation(mixedCaseDataDir, configPath, {
        home: altHome,
        platform: "win32",
      });
      assert.equal(winResolved.root.toLowerCase(), path.join(altHome, ".nexus").toLowerCase());
    });
  });

  it("writeMintedKeyState and claimSessionPriceHealing create ~/.nexus with 0700 under umask 002", posix, async () => {
    await withTempHome(async (home) => {
      const previousUmask = process.umask(0o002);
      try {
        const home1 = path.join(home, "h-mint");
        await mkdir(home1, { recursive: true });
        await writeMintedKeyState(home1, {
          keyId: "key-1",
          userName: "accounts/a/users/u",
          displayName: "nexus-cli-test",
        });
        assert.equal((await lstat(path.join(home1, ".nexus"))).mode & 0o7777, 0o700);
        assert.equal((await lstat(path.join(home1, ".nexus", "minted-key.json"))).mode & 0o7777, 0o600);

        const home2 = path.join(home, "h-heal");
        await mkdir(home2, { recursive: true });
        const prevTest = process.env.NEXUS_TEST;
        delete process.env.NEXUS_TEST;
        try {
          const claimed = claimSessionPriceHealing({
            home: home2,
            transcriptPath: "/tmp/session-1.jsonl",
            usage: { models: [{ id: "m1", cost: null }] },
          });
          assert.equal(claimed, true);
        } finally {
          if (prevTest === undefined) delete process.env.NEXUS_TEST;
          else process.env.NEXUS_TEST = prevTest;
        }
        assert.equal((await lstat(path.join(home2, ".nexus"))).mode & 0o7777, 0o700);
        assert.equal((await lstat(path.join(home2, ".nexus", "statusline-refresh"))).mode & 0o7777, 0o700);
      } finally {
        process.umask(previousUmask);
      }
    });
  });

  it("snapshots and restores user-edited v2 provider mirror under custom --data-dir even when global opencode flag is enabled", async () => {
    await withTempHome(async (home) => {
      const configPath = opencodeConfigPath(home);
      const customDataDir = path.join(home, "custom-opencode-data");
      await mkdir(path.dirname(configPath), { recursive: true });
      await mkdir(path.join(home, ".nexus"), { recursive: true, mode: 0o700 });
      await writeFile(
        path.join(home, ".nexus", "config.json"),
        JSON.stringify({ harnesses: { opencode: { enabled: true, provider: "fireworks" } } }),
      );
      const original = `${JSON.stringify({
        model: "nexus-fireworks/kimi-k2p5",
        provider: {
          "nexus-fireworks": {
            options: {
              apiKey: "old-nexus-key",
            },
          },
        },
        providers: {
          "nexus-fireworks": {
            apiKey: "user-edited-v2-key",
            baseURL: "https://custom.example.invalid/v1",
          },
        },
      }, null, 2)}\n`;
      await writeFile(configPath, original, { mode: 0o600 });

      await enableOpencodeFireworks({
        configPath,
        dataDir: customDataDir,
        home,
        apiKey: "fw_test_key",
        modelId: "kimi-k2p5",
      });
      const backup = readOpencodeBackupIfExists(customDataDir, configPath, { home });
      assert.equal(backup.snapshot?.existed, true);
      assert.equal(backup.snapshot?.raw, original);

      await disableOpencodeFireworks({ configPath, dataDir: customDataDir, home, wasEnabled: true });
      assert.equal(await readFile(configPath, "utf8"), original);
    });
  });
});
