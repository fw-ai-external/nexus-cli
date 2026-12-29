import assert from "node:assert/strict";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { describe, it } from "node:test";
import { canonicalConfigPath, resolveCanonicalPath } from "../../lib/io/safe-read.mjs";
import { itIfSymlinks, withTempHome } from "../helpers.mjs";

describe("resolveCanonicalPath", () => {
  itIfSymlinks("resolves existing, dangling, and multi-hop relative symlink targets against the link's real parent dir", async () => {
    await withTempHome("safe-read-relative-link-", async (home) => {
      const realHome = await realpath(home);
      const realDir = path.join(realHome, "nested", "real");
      const subDir = path.join(realHome, "nested", "sub");
      const midDir = path.join(realHome, "nested", "mid");
      const dirAlias = path.join(realHome, "sub-alias");
      await mkdir(realDir, { recursive: true });
      await mkdir(subDir, { recursive: true });
      await mkdir(midDir, { recursive: true });
      await symlink(subDir, dirAlias, "dir");

      const existingTarget = path.join(realDir, "existing.json");
      await writeFile(existingTarget, "{}");
      const existingLink = path.join(subDir, "existing-link.json");
      await symlink(path.join("..", "real", "existing.json"), existingLink);
      assert.equal(await resolveCanonicalPath(existingLink), existingTarget);
      assert.equal(await resolveCanonicalPath(path.join(dirAlias, "existing-link.json")), existingTarget);

      const danglingLink = path.join(subDir, "dangling-link.json");
      await symlink(path.join("..", "real", "missing.json"), danglingLink);
      const expectedDangling = path.join(realDir, "missing.json");
      assert.equal(await resolveCanonicalPath(danglingLink), expectedDangling);
      assert.equal(await resolveCanonicalPath(path.join(dirAlias, "dangling-link.json")), expectedDangling);

      const hop2 = path.join(midDir, "hop2.json");
      const hop1 = path.join(subDir, "hop1.json");
      await symlink(path.join("..", "real", "future", "settings.json"), hop2);
      await symlink(path.join("..", "mid", "hop2.json"), hop1);
      assert.equal(
        await resolveCanonicalPath(path.join(dirAlias, "hop1.json")),
        path.join(realDir, "future", "settings.json"),
      );
    });
  });

  itIfSymlinks("terminates cleanly on symlink loops and canonicalizes their real parent directory", async () => {
    await withTempHome("safe-read-link-loop-", async (home) => {
      const realHome = await realpath(home);
      const realDir = path.join(realHome, "real-dir");
      const dirAlias = path.join(realHome, "dir-alias");
      await mkdir(realDir, { recursive: true });
      await symlink(realDir, dirAlias, "dir");

      const loopA = path.join(realDir, "loop-a");
      const loopB = path.join(realDir, "loop-b");
      await symlink("loop-b", loopA);
      await symlink("loop-a", loopB);

      assert.equal(await resolveCanonicalPath(loopA), loopA);
      assert.equal(await resolveCanonicalPath(path.join(dirAlias, "loop-a")), loopA);

      const entry = path.join(realDir, "entry");
      await symlink("loop-a", entry);
      assert.equal(await resolveCanonicalPath(entry), loopA);

      const selfLoop = path.join(realDir, "self");
      await symlink("self", selfLoop);
      assert.equal(await resolveCanonicalPath(path.join(dirAlias, "self")), selfLoop);

      const dirLoop = path.join(realDir, "dir-loop");
      await symlink("dir-loop", dirLoop, "dir");
      assert.equal(
        await resolveCanonicalPath(path.join(dirAlias, "dir-loop", "sub", "config.yaml")),
        path.join(realDir, "dir-loop", "sub", "config.yaml"),
      );
    });
  });

  it("canonicalizes missing parent directories up to the deepest real ancestor", async () => {
    await withTempHome("safe-read-missing-parent-", async (home) => {
      const realHome = await realpath(home);
      const nestedMissing = path.join(home, "no-such-dir", "deeper", "config.yaml");
      assert.equal(
        await resolveCanonicalPath(nestedMissing),
        path.join(realHome, "no-such-dir", "deeper", "config.yaml"),
      );
    });
  });

  itIfSymlinks("canonicalizes missing parent directories beneath a symlinked ancestor", async () => {
    await withTempHome("safe-read-missing-parent-symlink-", async (home) => {
      const realHome = await realpath(home);
      const realDir = path.join(realHome, "real-base");
      const aliasDir = path.join(realHome, "alias-base");
      await mkdir(realDir, { recursive: true });
      await symlink(realDir, aliasDir, "dir");

      const candidate = path.join(aliasDir, "missing-parent", "nested", "config.yaml");
      const expected = path.join(realDir, "missing-parent", "nested", "config.yaml");
      assert.equal(await resolveCanonicalPath(candidate), expected);
      assert.equal(
        await canonicalConfigPath(candidate),
        process.platform === "win32" ? expected.toLowerCase() : expected,
      );
    });
  });

  it("handles ENOTDIR paths traversing through a regular file", async () => {
    await withTempHome("safe-read-enotdir-", async (home) => {
      const realHome = await realpath(home);
      const regularFile = path.join(realHome, "not-a-dir");
      await writeFile(regularFile, "plain file");

      assert.equal(
        await resolveCanonicalPath(path.join(regularFile, "child.json")),
        path.join(regularFile, "child.json"),
      );
      assert.equal(
        await resolveCanonicalPath(path.join(regularFile, "nested", "child.json")),
        path.join(regularFile, "nested", "child.json"),
      );
    });
  });

  itIfSymlinks("resolves symlinks involved in ENOTDIR paths", async () => {
    await withTempHome("safe-read-enotdir-symlink-", async (home) => {
      const realHome = await realpath(home);
      const regularFile = path.join(realHome, "actual-file");
      const fileLink = path.join(realHome, "file-link");
      await writeFile(regularFile, "plain file");
      await symlink("actual-file", fileLink);

      assert.equal(
        await resolveCanonicalPath(path.join(fileLink, "nested", "child.json")),
        path.join(regularFile, "nested", "child.json"),
      );

      const badTargetLink = path.join(realHome, "bad-target-link");
      await symlink(path.join("actual-file", "child.json"), badTargetLink);
      assert.equal(
        await resolveCanonicalPath(badTargetLink),
        path.join(regularFile, "child.json"),
      );
    });
  });
});
