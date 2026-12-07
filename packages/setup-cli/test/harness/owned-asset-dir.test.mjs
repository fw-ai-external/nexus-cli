import assert from "node:assert/strict";
import { existsSync, lstatSync, openSync, readdirSync, realpathSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import {
  OWNED_MARKER,
  canInstallOwnedDir,
  installOwnedDir,
  isNexusOwnedDir,
  readSmallRegularFile,
  removeOwnedDir,
  removeTreeEntryWin32,
} from "../../lib/harness/owned-asset-dir.mjs";
import { withTempHome } from "../helpers.mjs";

describe("Nexus-owned asset folders", () => {
  it("installs with a marker, refreshes its own folder, and removes it", async () => {
    await withTempHome("owned-dir", async (home) => {
      const source = path.join(home, "src");
      await mkdir(source, { recursive: true });
      await writeFile(path.join(source, "a.txt"), "one");
      const dir = path.join(home, "plugins", "fireworks-nexus");

      assert.equal(await installOwnedDir(dir, source, ["a.txt"]), true);
      assert.ok(isNexusOwnedDir(dir));
      await writeFile(path.join(source, "a.txt"), "two");
      assert.equal(await installOwnedDir(dir, source, ["a.txt"]), true);
      assert.equal(await readFile(path.join(dir, "a.txt"), "utf8"), "two");

      assert.equal(await removeOwnedDir(dir), true);
      assert.equal(existsSync(dir), false);
      assert.equal(await removeOwnedDir(dir), false, "nothing left to remove");
    });
  });

  it("never replaces or deletes a folder at that path that Nexus did not create", async () => {
    await withTempHome("owned-dir-user", async (home) => {
      const source = path.join(home, "src");
      await mkdir(source, { recursive: true });
      await writeFile(path.join(source, "a.txt"), "ours");
      const dir = path.join(home, "pets", "fireworks-nexus");
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "a.txt"), "theirs");

      assert.equal(await installOwnedDir(dir, source, ["a.txt"]), false);
      assert.equal(await removeOwnedDir(dir), false);
      assert.equal(await readFile(path.join(dir, "a.txt"), "utf8"), "theirs");
      assert.equal(existsSync(path.join(dir, OWNED_MARKER)), false);
    });
  });

  it("adopts a folder an earlier build installed without the marker, and an empty one", async () => {
    await withTempHome("owned-dir-legacy", async (home) => {
      const source = path.join(home, "src");
      await mkdir(source, { recursive: true });
      await writeFile(path.join(source, "id.txt"), "nexus");
      const recognize = (dir) => existsSync(path.join(dir, "id.txt"));

      const legacy = path.join(home, "legacy");
      await mkdir(legacy, { recursive: true });
      await writeFile(path.join(legacy, "id.txt"), "nexus");
      assert.equal(await removeOwnedDir(legacy, { recognize }), true);
      assert.equal(existsSync(legacy), false);

      const empty = path.join(home, "empty");
      await mkdir(empty, { recursive: true });
      assert.equal(await installOwnedDir(empty, source, ["id.txt"]), true, "an interrupted install can be retried");
      assert.ok(isNexusOwnedDir(empty));
    });
  });

  it("with NEXUS_DEBUG=1, says why it left a folder alone", async () => {
    await withTempHome("owned-dir-debug", async (home) => {
      const dir = path.join(home, "theirs");
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "x"), "user");
      const writes = [];
      const original = process.stderr.write;
      const previous = process.env.NEXUS_DEBUG;
      process.env.NEXUS_DEBUG = "1";
      process.stderr.write = (chunk) => { writes.push(String(chunk)); return true; };
      try {
        assert.equal(await installOwnedDir(dir, home, []), false);
      } finally {
        process.stderr.write = original;
        if (previous === undefined) delete process.env.NEXUS_DEBUG;
        else process.env.NEXUS_DEBUG = previous;
      }
      assert.match(writes.join(""), /left .* alone/);
    });
  });

  it("with NEXUS_DEBUG=1, logs when removeOwnedDir skips an existing unrecognized folder", async () => {
    await withTempHome("owned-dir-remove-debug", async (home) => {
      const dir = path.join(home, "extensions", "fireworks-nexus");
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "index.js"), "// marker removed\n");
      const writes = [];
      const original = process.stderr.write;
      const previous = process.env.NEXUS_DEBUG;
      process.stderr.write = (chunk) => { writes.push(String(chunk)); return true; };
      try {
        delete process.env.NEXUS_DEBUG;
        assert.equal(await removeOwnedDir(dir), false);
        assert.equal(writes.length, 0, "silent without NEXUS_DEBUG=1");

        process.env.NEXUS_DEBUG = "1";
        assert.equal(await removeOwnedDir(dir), false);
      } finally {
        process.stderr.write = original;
        if (previous === undefined) delete process.env.NEXUS_DEBUG;
        else process.env.NEXUS_DEBUG = previous;
      }
      const output = writes.join("");
      assert.ok(output.includes(`skipped removing ${dir}`), `expected log naming ${dir}, got: ${output}`);
      assert.match(output, /missing \.nexus-owned and not recognized as Nexus-owned/);
      assert.equal(existsSync(path.join(dir, "index.js")), true);
    });
  });

  it("refuses a symlink at the folder's path: no mode change or writes through it", { skip: process.platform === "win32" }, async () => {
    await withTempHome("owned-dir-symlink", async (home) => {
      const source = path.join(home, "src");
      await mkdir(source, { recursive: true });
      await writeFile(path.join(source, "a.txt"), "ours");
      const target = path.join(home, "shared");
      await mkdir(target, { recursive: true });
      await chmod(target, 0o755);
      await mkdir(path.join(home, "plugins"), { recursive: true });
      const dir = path.join(home, "plugins", "fireworks-nexus");

      for (const [label, link] of [["to an empty folder", target], ["dangling", path.join(home, "missing")]]) {
        await symlink(link, dir);
        assert.equal(canInstallOwnedDir(dir), false, label);
        assert.equal(await installOwnedDir(dir, source, ["a.txt"], { mode: 0o700 }), false, label);
        assert.equal(lstatSync(dir).isSymbolicLink(), true, label);
        await unlink(dir);
      }
      assert.deepEqual(readdirSync(target), []);
      assert.equal(lstatSync(target).mode & 0o777, 0o755);
    });
  });

  it("removes non-marker entries before .nexus-owned so an interrupted removal stays recognizable and recovers on retry", async () => {
    await withTempHome("owned-dir-partial-remove", async (home) => {
      const source = path.join(home, "src");
      await mkdir(source, { recursive: true });
      await writeFile(path.join(source, "a.txt"), "one");
      await writeFile(path.join(source, "b.txt"), "two");
      await writeFile(path.join(source, "c.txt"), "three");
      const dir = path.join(home, "extensions", "fireworks-nexus");

      assert.equal(await installOwnedDir(dir, source, ["a.txt", "b.txt", "c.txt"]), true);
      await mkdir(path.join(dir, "sub"), { recursive: true });
      await writeFile(path.join(dir, "sub", "nested.txt"), "nested");

      const firstAttempt = [];
      await assert.rejects(
        removeOwnedDir(dir, {
          removeEntry: async (target, options) => {
            const name = path.basename(target);
            firstAttempt.push(name);
            if (name === "b.txt") throw new Error("simulated crash mid-removal");
            return rm(target, options);
          },
        }),
        /simulated crash mid-removal/,
      );
      assert.ok(!firstAttempt.includes(OWNED_MARKER), "marker must not be deleted while other entries remain");
      assert.equal(existsSync(path.join(dir, OWNED_MARKER)), true);
      assert.equal(existsSync(path.join(dir, "b.txt")), true);
      assert.equal(isNexusOwnedDir(dir), true);

      const retryOrder = [];
      assert.equal(
        await removeOwnedDir(dir, {
          removeEntry: async (target, options) => {
            retryOrder.push(path.basename(target));
            return rm(target, options);
          },
        }),
        true,
      );
      assert.equal(retryOrder.at(-1), OWNED_MARKER, "marker is deleted last before rmdir");
      assert.equal(existsSync(dir), false);
    });
  });

  it("preserves ownership across an interrupted removal of a legacy recognized folder", async () => {
    await withTempHome("owned-dir-legacy-partial", async (home) => {
      const legacy = path.join(home, "legacy");
      await mkdir(legacy, { recursive: true });
      await writeFile(path.join(legacy, "id.txt"), "nexus");
      await writeFile(path.join(legacy, "extra.txt"), "payload");
      const recognize = (dir) => existsSync(path.join(dir, "id.txt"));

      await assert.rejects(
        removeOwnedDir(legacy, {
          recognize,
          removeEntry: async (target, options) => {
            if (path.basename(target) === "extra.txt") throw new Error("disk busy");
            return rm(target, options);
          },
        }),
        /disk busy/,
      );
      assert.equal(existsSync(path.join(legacy, OWNED_MARKER)), true);
      assert.equal(isNexusOwnedDir(legacy), true, "stamped marker preserves ownership even without recognize");

      assert.equal(await removeOwnedDir(legacy, { recognize }), true);
      assert.equal(existsSync(legacy), false);
    });
  });

  it("refuses to remove a symlink at the folder's path even if it points to an owned folder", { skip: process.platform === "win32" }, async () => {
    await withTempHome("owned-dir-remove-symlink", async (home) => {
      const source = path.join(home, "src");
      await mkdir(source, { recursive: true });
      await writeFile(path.join(source, "a.txt"), "ours");
      const real = path.join(home, "real-owned");
      assert.equal(await installOwnedDir(real, source, ["a.txt"]), true);

      const link = path.join(home, "link-owned");
      await symlink(real, link);
      assert.equal(await removeOwnedDir(link), false);
      assert.equal(lstatSync(link).isSymbolicLink(), true);
      assert.equal(existsSync(path.join(real, "a.txt")), true);
    });
  });

  it("treats EACCES on initial lookup (before ownership is established) as a no-op, rethrows for owned dirs, and logs under NEXUS_DEBUG=1", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
    await withTempHome("owned-dir-eacces-parent", async (home) => {
      const parent = path.join(home, "locked-extensions");
      const dir = path.join(parent, "fireworks-nexus");
      await mkdir(parent, { recursive: true });
      await chmod(parent, 0o000);
      const source = path.join(home, "src");
      await mkdir(source, { recursive: true });
      await writeFile(path.join(source, "a.txt"), "one");
      const ownedLocked = path.join(home, "locked-owned");
      assert.equal(await installOwnedDir(ownedLocked, source, ["a.txt"]), true);
      await chmod(ownedLocked, 0o100);
      const writes = [];
      const originalWrite = process.stderr.write;
      const previousDebug = process.env.NEXUS_DEBUG;
      process.stderr.write = (chunk) => { writes.push(String(chunk)); return true; };
      try {
        delete process.env.NEXUS_DEBUG;
        assert.equal(await removeOwnedDir(dir), false);
        assert.equal(writes.length, 0, "silent without NEXUS_DEBUG=1");
        await assert.rejects(removeOwnedDir(ownedLocked), { code: "EACCES" });
        assert.equal(writes.length, 0, "owned-dir EACCES silent without NEXUS_DEBUG=1");

        process.env.NEXUS_DEBUG = "1";
        assert.equal(await removeOwnedDir(dir), false);
        assert.match(writes.join(""), /skipped removing /);

        writes.length = 0;
        await assert.rejects(removeOwnedDir(ownedLocked), { code: "EACCES" });
        assert.ok(
          writes.join("").includes(`could not open ${ownedLocked} to remove it`),
          "owned-dir EACCES logs a diagnostic line naming the directory under NEXUS_DEBUG=1",
        );

        // Missing paths (ENOENT) stay silent even with NEXUS_DEBUG=1.
        writes.length = 0;
        assert.equal(await removeOwnedDir(path.join(home, "does-not-exist")), false);
        assert.equal(writes.length, 0, "ENOENT stays silent under NEXUS_DEBUG=1");
      } finally {
        process.stderr.write = originalWrite;
        if (previousDebug === undefined) delete process.env.NEXUS_DEBUG;
        else process.env.NEXUS_DEBUG = previousDebug;
        await chmod(parent, 0o700);
        await chmod(ownedLocked, 0o700);
      }
    });
  });

  it("aborts cleanup without touching target files if dir is swapped for a symlink mid-removal", { skip: process.platform === "win32" }, async () => {
    await withTempHome("owned-dir-symlink-swap", async (home) => {
      const source = path.join(home, "src");
      await mkdir(source, { recursive: true });
      await writeFile(path.join(source, "a.txt"), "one");
      await writeFile(path.join(source, "b.txt"), "two");
      const dir = path.join(home, "extensions", "fireworks-nexus");
      const displaced = path.join(home, "extensions", "fireworks-nexus-displaced");
      const victim = path.join(home, "victim");
      await mkdir(victim, { recursive: true });
      await writeFile(path.join(victim, "b.txt"), "victim-b");
      await writeFile(path.join(victim, OWNED_MARKER), "victim-marker");
      await writeFile(path.join(victim, "important.txt"), "keep-me");

      assert.equal(await installOwnedDir(dir, source, ["a.txt", "b.txt"]), true);

      let swapped = false;
      await assert.rejects(
        removeOwnedDir(dir, {
          removeEntry: async (target, options) => {
            await rm(target, options);
            if (!swapped) {
              swapped = true;
              await rename(dir, displaced);
              await symlink(victim, dir);
            }
          },
        }),
        /directory changed or became a symlink/,
      );
      assert.equal(lstatSync(dir).isSymbolicLink(), true);
      assert.equal(await readFile(path.join(victim, "b.txt"), "utf8"), "victim-b");
      assert.equal(await readFile(path.join(victim, OWNED_MARKER), "utf8"), "victim-marker");
      assert.equal(await readFile(path.join(victim, "important.txt"), "utf8"), "keep-me");
    });
  });

  it("aborts cleanup without touching replacement files if dir is swapped for a different real directory mid-removal", { skip: process.platform === "win32" }, async () => {
    await withTempHome("owned-dir-real-swap", async (home) => {
      const source = path.join(home, "src");
      await mkdir(source, { recursive: true });
      await writeFile(path.join(source, "a.txt"), "one");
      await writeFile(path.join(source, "b.txt"), "two");
      const dir = path.join(home, "extensions", "fireworks-nexus");
      const displaced = path.join(home, "extensions", "fireworks-nexus-displaced");

      assert.equal(await installOwnedDir(dir, source, ["a.txt", "b.txt"]), true);

      let swapped = false;
      await assert.rejects(
        removeOwnedDir(dir, {
          removeEntry: async (target, options) => {
            await rm(target, options);
            if (!swapped) {
              swapped = true;
              await rename(dir, displaced);
              await mkdir(dir, { recursive: true });
              await writeFile(path.join(dir, "a.txt"), "replacement-a");
              await writeFile(path.join(dir, "b.txt"), "replacement-b");
              await writeFile(path.join(dir, OWNED_MARKER), "replacement-marker");
            }
          },
        }),
        /directory changed or became a symlink/,
      );
      assert.equal(lstatSync(dir).isDirectory(), true);
      assert.equal(lstatSync(dir).isSymbolicLink(), false);
      assert.equal(await readFile(path.join(dir, "a.txt"), "utf8"), "replacement-a");
      assert.equal(await readFile(path.join(dir, "b.txt"), "utf8"), "replacement-b");
      assert.equal(await readFile(path.join(dir, OWNED_MARKER), "utf8"), "replacement-marker");
    });
  });

  it("removes nested subdirectories and unlinks symlinks inside an owned dir without touching symlink targets", { skip: process.platform === "win32" }, async () => {
    await withTempHome("owned-dir-nested-symlink", async (home) => {
      const source = path.join(home, "src");
      await mkdir(source, { recursive: true });
      await writeFile(path.join(source, "a.txt"), "one");
      const dir = path.join(home, "extensions", "fireworks-nexus");
      const external = path.join(home, "external-target");
      await mkdir(external, { recursive: true });
      await writeFile(path.join(external, "keep.txt"), "untouched");

      assert.equal(await installOwnedDir(dir, source, ["a.txt"]), true);
      await mkdir(path.join(dir, "nested", "deep"), { recursive: true });
      await writeFile(path.join(dir, "nested", "deep", "leaf.txt"), "leaf");
      await symlink(external, path.join(dir, "nested", "link-to-external"));

      assert.equal(await removeOwnedDir(dir), true);
      assert.equal(existsSync(dir), false);
      assert.equal(await readFile(path.join(external, "keep.txt"), "utf8"), "untouched");
    });
  });

  it("removes non-UTF-8 filenames and nested non-UTF-8 entries completely on POSIX", { skip: process.platform === "win32" }, async (t) => {
    await withTempHome("owned-dir-non-utf8", async (home) => {
      const source = path.join(home, "src");
      await mkdir(source, { recursive: true });
      await writeFile(path.join(source, "a.txt"), "one");
      const dir = path.join(home, "extensions", "fireworks-nexus");
      assert.equal(await installOwnedDir(dir, source, ["a.txt"]), true);

      const dirBuf = Buffer.from(dir, "utf8");
      const sepBuf = Buffer.from("/");
      const rawFile = Buffer.concat([dirBuf, sepBuf, Buffer.from([0x62, 0x61, 0x64, 0xff, 0xfe])]);
      const rawSubDir = Buffer.concat([dirBuf, sepBuf, Buffer.from([0x73, 0x75, 0x62, 0x80, 0x99])]);
      const rawNestedFile = Buffer.concat([rawSubDir, sepBuf, Buffer.from([0x6c, 0x65, 0x61, 0x66, 0xc0, 0xaf])]);
      try {
        await writeFile(rawFile, "raw");
        await mkdir(rawSubDir);
        await writeFile(rawNestedFile, "nested-raw");
      } catch (error) {
        if (error?.code === "EILSEQ" || error?.code === "EINVAL") {
          t.skip("filesystem rejects non-UTF-8 filenames");
          return;
        }
        throw error;
      }

      assert.equal(await removeOwnedDir(dir), true);
      assert.equal(existsSync(dir), false);
    });
  });

  it("identifies and removes a staged-marker-only directory on POSIX and Windows", async () => {
    await withTempHome("owned-dir-staged-marker", async (home) => {
      const staged = path.join(home, "staged-only");
      await mkdir(staged, { recursive: true });
      await writeFile(path.join(staged, "..nexus-owned.nexus-4242-0123456789ab.tmp"), "Installed by Nexus.");
      assert.equal(canInstallOwnedDir(staged), true);
      assert.equal(await removeOwnedDir(staged), true);
      assert.equal(existsSync(staged), false);
    });
  });

  it("rejects a staged-marker symlink (including without O_NOFOLLOW) without deleting the symlink or target", async (t) => {
    await withTempHome("owned-dir-staged-marker-symlink", async (home) => {
      const target = path.join(home, "marker-target.txt");
      await writeFile(target, "Installed by Nexus.");

      const staged = path.join(home, "staged-symlink-only");
      await mkdir(staged, { recursive: true });
      const stagedLink = path.join(staged, "..nexus-owned.nexus-4242-0123456789ab.tmp");
      try {
        await symlink(target, stagedLink, "file");
      } catch (error) {
        if (process.platform === "win32" && error?.code === "EPERM") {
          t.skip("Windows environment does not permit creating file symlinks");
          return;
        }
        throw error;
      }

      assert.equal(readSmallRegularFile(stagedLink), null);
      assert.equal(readSmallRegularFile(stagedLink, undefined, { noFollowFlag: 0 }), null);
      assert.equal(canInstallOwnedDir(staged), false);
      assert.equal(await removeOwnedDir(staged), false);
      assert.equal(await removeOwnedDir(staged, { platform: "win32" }), false);
      assert.equal(lstatSync(stagedLink).isSymbolicLink(), true);
      assert.equal(await readFile(target, "utf8"), "Installed by Nexus.");

      assert.equal(
        readSmallRegularFile(target, undefined, { noFollowFlag: 0 })?.toString("utf8"),
        "Installed by Nexus.",
      );

      const swappedDifferent = path.join(home, "raced-different.tmp");
      await writeFile(swappedDifferent, "harmless");
      assert.equal(
        readSmallRegularFile(swappedDifferent, undefined, {
          noFollowFlag: 0,
          openFn: (file, flags) => {
            unlinkSync(swappedDifferent);
            symlinkSync(target, swappedDifferent, "file");
            return openSync(file, flags);
          },
        }),
        null,
      );

      const swappedSameInode = path.join(home, "raced-same-inode.tmp");
      const movedSameInode = path.join(home, "raced-same-inode-moved.tmp");
      await writeFile(swappedSameInode, "Installed by Nexus.");
      assert.equal(
        readSmallRegularFile(swappedSameInode, undefined, {
          noFollowFlag: 0,
          openFn: (file, flags) => {
            renameSync(swappedSameInode, movedSameInode);
            symlinkSync(movedSameInode, swappedSameInode, "file");
            return openSync(file, flags);
          },
        }),
        null,
      );
    });
  });

  it("removes an unreadable (0o000) empty subdirectory and keeps ownership intact if it is non-empty", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
    await withTempHome("owned-dir-locked-subdir", async (home) => {
      const source = path.join(home, "src");
      await mkdir(source, { recursive: true });
      await writeFile(path.join(source, "a.txt"), "one");

      const emptyCase = path.join(home, "extensions", "fireworks-nexus-empty");
      assert.equal(await installOwnedDir(emptyCase, source, ["a.txt"]), true);
      const lockedEmpty = path.join(emptyCase, "locked-empty");
      await mkdir(lockedEmpty);
      await chmod(lockedEmpty, 0o000);
      try {
        assert.equal(await removeOwnedDir(emptyCase), true);
        assert.equal(existsSync(emptyCase), false);
      } finally {
        if (existsSync(lockedEmpty)) await chmod(lockedEmpty, 0o700);
      }

      const nonEmptyCase = path.join(home, "extensions", "fireworks-nexus-nonempty");
      assert.equal(await installOwnedDir(nonEmptyCase, source, ["a.txt"]), true);
      const lockedNonEmpty = path.join(nonEmptyCase, "locked-nonempty");
      await mkdir(lockedNonEmpty);
      await writeFile(path.join(lockedNonEmpty, "child.txt"), "still-here");
      await chmod(lockedNonEmpty, 0o000);
      try {
        await assert.rejects(
          removeOwnedDir(nonEmptyCase),
          (err) => Boolean(err?.code) && Boolean(err?.cause) && err.message.includes(lockedNonEmpty),
        );
        assert.equal(existsSync(path.join(nonEmptyCase, OWNED_MARKER)), true, "marker stays intact on non-empty locked subdir failure");
        assert.equal(isNexusOwnedDir(nonEmptyCase), true);
        await chmod(lockedNonEmpty, 0o700);
        assert.equal(await removeOwnedDir(nonEmptyCase), true);
        assert.equal(existsSync(nonEmptyCase), false);
      } finally {
        if (existsSync(lockedNonEmpty)) await chmod(lockedNonEmpty, 0o700);
      }
    });
  });

  it("wraps rmdir errors for a non-empty 0o000 subdirectory with its path, code, and cause", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
    await withTempHome("owned-dir-locked-subdir-error", async (home) => {
      const source = path.join(home, "src");
      await mkdir(source, { recursive: true });
      await writeFile(path.join(source, "a.txt"), "one");
      const dir = path.join(home, "extensions", "fireworks-nexus");
      assert.equal(await installOwnedDir(dir, source, ["a.txt"]), true);
      const lockedSubdir = path.join(dir, "unreadable-child");
      await mkdir(lockedSubdir);
      await writeFile(path.join(lockedSubdir, "inside.txt"), "data");
      await chmod(lockedSubdir, 0o000);
      try {
        await assert.rejects(
          removeOwnedDir(dir),
          (err) => {
            assert.match(err.message, /unreadable subdirectory/);
            assert.ok(err.message.includes(lockedSubdir), `expected error to name ${lockedSubdir}, got: ${err.message}`);
            assert.ok(err.code, "preserves rmdir error code");
            assert.ok(err.cause instanceof Error, "preserves underlying rmdir cause");
            assert.equal(err.code, err.cause.code);
            return true;
          },
        );
      } finally {
        if (existsSync(lockedSubdir)) await chmod(lockedSubdir, 0o700);
      }
    });
  });

  it("retains ownership evidence in a legacy recognized folder when stamping .nexus-owned fails", async () => {
    await withTempHome("owned-dir-legacy-stamp-fail", async (home) => {
      const recognize = (dir) => existsSync(path.join(dir, "id.txt"));

      // Case 1 (cross-platform): a directory at `.nexus-owned` prevents stamping a regular marker file.
      const blockedMarkerDir = path.join(home, "legacy-dir-marker");
      await mkdir(path.join(blockedMarkerDir, OWNED_MARKER), { recursive: true });
      await writeFile(path.join(blockedMarkerDir, "id.txt"), "nexus");
      await writeFile(path.join(blockedMarkerDir, "extra.txt"), "payload");
      const removed = [];
      await assert.rejects(
        removeOwnedDir(blockedMarkerDir, {
          recognize,
          removeEntry: async (target, options) => {
            removed.push(target);
            return rm(target, options);
          },
        }),
      );
      assert.deepEqual(removed, [], "must not delete any legacy entries before .nexus-owned is stamped");
      assert.equal(existsSync(path.join(blockedMarkerDir, "id.txt")), true);
      assert.equal(existsSync(path.join(blockedMarkerDir, "extra.txt")), true);
      assert.equal(isNexusOwnedDir(blockedMarkerDir, recognize), true);

      // Case 2 (POSIX non-root): read-only legacy folder fails stamping and recovers cleanly once writable.
      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        const readOnlyLegacy = path.join(home, "legacy-readonly");
        await mkdir(readOnlyLegacy, { recursive: true });
        await writeFile(path.join(readOnlyLegacy, "id.txt"), "nexus");
        await writeFile(path.join(readOnlyLegacy, "extra.txt"), "payload");
        await chmod(readOnlyLegacy, 0o500);
        try {
          await assert.rejects(removeOwnedDir(readOnlyLegacy, { recognize }), { code: "EACCES" });
          assert.equal(existsSync(path.join(readOnlyLegacy, "id.txt")), true);
          assert.equal(existsSync(path.join(readOnlyLegacy, "extra.txt")), true);
          assert.equal(isNexusOwnedDir(readOnlyLegacy, recognize), true);
          await chmod(readOnlyLegacy, 0o700);
          assert.equal(await removeOwnedDir(readOnlyLegacy, { recognize }), true);
          assert.equal(existsSync(readOnlyLegacy), false);
        } finally {
          if (existsSync(readOnlyLegacy)) await chmod(readOnlyLegacy, 0o700);
        }
      }
    });
  });

  it("on non-Linux POSIX, fails closed on writable/foreign ancestors, root, or subdirs while allowing sticky parents and trusted symlinks", { skip: process.platform === "win32" }, async () => {
    await withTempHome("owned-dir-posix-trust", async (home) => {
      const source = path.join(home, "src");
      await mkdir(source, { recursive: true });
      await writeFile(path.join(source, "a.txt"), "one");

      // 1. Group-writable / world-writable parent or ancestor fails closed without touching files.
      const shared = path.join(home, "shared");
      const extensions = path.join(shared, "extensions");
      const dir = path.join(extensions, "fireworks-nexus");
      assert.equal(await installOwnedDir(dir, source, ["a.txt"], { mode: 0o700 }), true);

      await chmod(extensions, 0o775);
      try {
        const realExtensions = realpathSync(extensions);
        await assert.rejects(
          removeOwnedDir(dir, { platform: "darwin" }),
          (err) => {
            assert.match(err.message, /cannot safely remove directory via unpinned path/);
            assert.ok(err.message.includes(realExtensions), `expected offending ancestor ${realExtensions}, got: ${err.message}`);
            assert.ok(err.message.includes("0o775"), `expected mode 0o775, got: ${err.message}`);
            assert.ok(err.message.includes(`chmod go-w ${realExtensions}`), `expected chmod go-w remedy, got: ${err.message}`);
            return true;
          },
        );
        assert.equal(existsSync(path.join(dir, "a.txt")), true);
        assert.equal(existsSync(path.join(dir, OWNED_MARKER)), true);
      } finally {
        await chmod(extensions, 0o700);
      }

      await chmod(shared, 0o777);
      try {
        const realShared = realpathSync(shared);
        await assert.rejects(
          removeOwnedDir(dir, { platform: "darwin" }),
          (err) => {
            assert.match(err.message, /cannot safely remove directory via unpinned path/);
            assert.ok(err.message.includes(realShared), `expected offending ancestor ${realShared}, got: ${err.message}`);
            assert.ok(err.message.includes("0o777"), `expected mode 0o777, got: ${err.message}`);
            assert.ok(err.message.includes(`chmod go-w ${realShared}`), `expected chmod go-w remedy, got: ${err.message}`);
            return true;
          },
        );
        assert.equal(existsSync(path.join(dir, "a.txt")), true);

        // A user-owned (non-Nexus) folder inside a shared parent still returns false without failing `off`.
        const userDir = path.join(shared, "not-ours");
        await mkdir(userDir, { recursive: true });
        await writeFile(path.join(userDir, "user.txt"), "keep");
        assert.equal(await removeOwnedDir(userDir, { platform: "darwin" }), false);
        assert.equal(await readFile(path.join(userDir, "user.txt"), "utf8"), "keep");

        // Sticky ancestor (like /tmp) is trusted when owned by current user/root and `dir` is private.
        await chmod(shared, 0o1777);
        assert.equal(await removeOwnedDir(dir, { platform: "darwin" }), true);
        assert.equal(existsSync(dir), false);
      } finally {
        await chmod(shared, 0o755);
      }

      // 1b. Ancestor path with spaces is shell-quoted in the chmod remedy.
      const spacedParent = path.join(home, "my codex");
      const spacedDir = path.join(spacedParent, "pets", "fireworks-nexus");
      assert.equal(await installOwnedDir(spacedDir, source, ["a.txt"], { mode: 0o700 }), true);
      await chmod(spacedParent, 0o775);
      try {
        const realSpacedParent = realpathSync(spacedParent);
        await assert.rejects(
          removeOwnedDir(spacedDir, { platform: "darwin" }),
          (err) => {
            assert.match(err.message, /cannot safely remove directory via unpinned path/);
            assert.ok(err.message.includes(`chmod go-w '${realSpacedParent}'`), `expected shell-quoted chmod remedy, got: ${err.message}`);
            return true;
          },
        );
      } finally {
        await chmod(spacedParent, 0o700);
      }
      assert.equal(await removeOwnedDir(spacedDir, { platform: "darwin" }), true);

      // 2. Owned directory itself writable by group/others or owned by another user fails closed.
      const looseDir = path.join(home, "loose-owned");
      assert.equal(await installOwnedDir(looseDir, source, ["a.txt"]), true);
      await chmod(looseDir, 0o777);
      try {
        const realLooseDir = realpathSync(looseDir);
        await assert.rejects(
          removeOwnedDir(looseDir, { platform: "darwin" }),
          (err) => {
            assert.match(err.message, /cannot safely remove directory via unpinned path/);
            assert.ok(err.message.includes(realLooseDir), `expected directory ${realLooseDir}, got: ${err.message}`);
            assert.ok(err.message.includes("0o777"), `expected mode 0o777, got: ${err.message}`);
            assert.ok(err.message.includes(`chmod go-w ${realLooseDir}`), `expected chmod go-w remedy, got: ${err.message}`);
            return true;
          },
        );
        assert.equal(existsSync(path.join(looseDir, "a.txt")), true);
        await chmod(looseDir, 0o700);
        if (process.getuid?.() !== 0) {
          const expectedUid = process.getuid() + 12345;
          await assert.rejects(
            removeOwnedDir(looseDir, { platform: "darwin", uid: expectedUid }),
            (err) => {
              assert.match(err.message, /cannot safely remove directory via unpinned path/);
              assert.ok(err.message.includes(`owned by uid ${process.getuid()}`), `expected owner uid diagnostic, got: ${err.message}`);
              assert.ok(err.message.includes(`expected uid ${expectedUid}`), `expected expected uid, got: ${err.message}`);
              return true;
            },
          );
          assert.equal(existsSync(path.join(looseDir, "a.txt")), true);
        }
        assert.equal(await removeOwnedDir(looseDir, { platform: "darwin" }), true);
        assert.equal(existsSync(looseDir), false);
      } finally {
        if (existsSync(looseDir)) await chmod(looseDir, 0o700);
      }

      // 3. World-writable subdirectory fails closed and preserves .nexus-owned for retry.
      const nestedOwner = path.join(home, "nested-trust");
      assert.equal(await installOwnedDir(nestedOwner, source, ["a.txt"], { mode: 0o700 }), true);
      const looseSub = path.join(nestedOwner, "sub");
      await mkdir(looseSub);
      await writeFile(path.join(looseSub, "leaf.txt"), "leaf");
      await chmod(looseSub, 0o777);
      try {
        const realLooseSub = realpathSync(looseSub);
        await assert.rejects(
          removeOwnedDir(nestedOwner, { platform: "darwin" }),
          (err) => {
            assert.match(err.message, /cannot safely remove directory via unpinned path/);
            assert.ok(err.message.includes(realLooseSub), `expected subdir ${realLooseSub}, got: ${err.message}`);
            assert.ok(err.message.includes("0o777"), `expected mode 0o777, got: ${err.message}`);
            assert.ok(err.message.includes(`chmod go-w ${realLooseSub}`), `expected chmod go-w remedy, got: ${err.message}`);
            return true;
          },
        );
        assert.equal(existsSync(path.join(nestedOwner, OWNED_MARKER)), true);
        assert.equal(existsSync(path.join(looseSub, "leaf.txt")), true);
        await chmod(looseSub, 0o700);
        assert.equal(await removeOwnedDir(nestedOwner, { platform: "darwin" }), true);
        assert.equal(existsSync(nestedOwner), false);
      } finally {
        if (existsSync(looseSub)) await chmod(looseSub, 0o700);
      }

      // 4. Trusted symlinked ancestor (dotfiles) succeeds; symlink through world-writable dir fails closed.
      const realBase = path.join(home, "dotfiles");
      await mkdir(realBase, { recursive: true, mode: 0o755 });
      const linkedBase = path.join(home, "linked-config");
      await symlink(realBase, linkedBase);
      const viaLink = path.join(linkedBase, "plugins", "fireworks-nexus");
      assert.equal(await installOwnedDir(viaLink, source, ["a.txt"], { mode: 0o700 }), true);
      await chmod(realBase, 0o777);
      try {
        const realBaseCanon = realpathSync(realBase);
        await assert.rejects(
          removeOwnedDir(viaLink, { platform: "darwin" }),
          (err) => {
            assert.match(err.message, /cannot safely remove directory via unpinned path/);
            assert.ok(err.message.includes(realBaseCanon), `expected real symlink ancestor ${realBaseCanon}, got: ${err.message}`);
            assert.ok(err.message.includes("0o777"), `expected mode 0o777, got: ${err.message}`);
            assert.ok(err.message.includes(`chmod go-w ${realBaseCanon}`), `expected chmod go-w remedy, got: ${err.message}`);
            return true;
          },
        );
        assert.equal(existsSync(path.join(viaLink, "a.txt")), true);
        await chmod(realBase, 0o755);
        assert.equal(await removeOwnedDir(viaLink, { platform: "darwin" }), true);
        assert.equal(existsSync(viaLink), false);
      } finally {
        await chmod(realBase, 0o755);
      }
    });
  });

  it("on Windows, traverses non-recursively, preserves external symlink targets, and aborts on directory/entry swaps", async () => {
    await withTempHome("owned-dir-win32-traversal", async (home) => {
      const source = path.join(home, "src");
      await mkdir(source, { recursive: true });
      await writeFile(path.join(source, "a.txt"), "one");

      // 1. Nested traversal + symlink preservation via removeOwnedDir({ platform: "win32" }).
      const dir = path.join(home, "extensions", "fireworks-nexus");
      assert.equal(await installOwnedDir(dir, source, ["a.txt"]), true);
      await mkdir(path.join(dir, "nested", "deep"), { recursive: true });
      await writeFile(path.join(dir, "nested", "deep", "leaf.txt"), "leaf");
      const external = path.join(home, "external-target");
      await mkdir(external, { recursive: true });
      await writeFile(path.join(external, "keep.txt"), "untouched");
      if (process.platform !== "win32") {
        await symlink(external, path.join(dir, "nested", "link-to-external"));
      }
      assert.equal(await removeOwnedDir(dir, { platform: "win32" }), true);
      assert.equal(existsSync(dir), false);
      assert.equal(await readFile(path.join(external, "keep.txt"), "utf8"), "untouched");

      // 2. Root directory swap mid-removal aborts cleanly under platform: "win32".
      const swapDir = path.join(home, "extensions", "swap-root");
      const displaced = path.join(home, "extensions", "swap-root-displaced");
      assert.equal(await installOwnedDir(swapDir, source, ["a.txt"]), true);
      await writeFile(path.join(swapDir, "b.txt"), "two");
      let rootSwapped = false;
      await assert.rejects(
        removeOwnedDir(swapDir, {
          platform: "win32",
          removeEntry: async (target, options) => {
            await rm(target, options);
            if (!rootSwapped) {
              rootSwapped = true;
              await rename(swapDir, displaced);
              await mkdir(swapDir, { recursive: true });
              await writeFile(path.join(swapDir, "b.txt"), "replacement-b");
            }
          },
        }),
        /directory changed or became a symlink/,
      );
      assert.equal(await readFile(path.join(swapDir, "b.txt"), "utf8"), "replacement-b");

      // 3. Nested subdirectory swap mid-traversal aborts before deleting victim files.
      if (process.platform !== "win32") {
        const treeRoot = path.join(home, "tree-root");
        const sub = path.join(treeRoot, "sub");
        const subDisplaced = path.join(treeRoot, "sub-displaced");
        const victim = path.join(home, "sub-victim");
        await mkdir(sub, { recursive: true });
        await writeFile(path.join(sub, "first.txt"), "1");
        await writeFile(path.join(sub, "second.txt"), "2");
        await mkdir(victim, { recursive: true });
        await writeFile(path.join(victim, "first.txt"), "victim-1");
        await writeFile(path.join(victim, "second.txt"), "victim-2");

        let subSwapped = false;
        await assert.rejects(
          removeTreeEntryWin32(treeRoot, "sub", () => {}, {
            unlinkFn: async (target) => {
              await unlink(target);
              if (!subSwapped) {
                subSwapped = true;
                await rename(sub, subDisplaced);
                await symlink(victim, sub);
              }
            },
          }),
          /directory changed or became a symlink/,
        );
        assert.equal(lstatSync(sub).isSymbolicLink(), true);
        assert.equal(await readFile(path.join(victim, "first.txt"), "utf8"), "victim-1");
        assert.equal(await readFile(path.join(victim, "second.txt"), "utf8"), "victim-2");

        // 4. Directory symlink / NTFS junction fallback: unlink EPERM -> verified rmdir removes link only,
        //    and swapping the symlink for a real directory between unlink and rmdir fails closed.
        const junctionParent = path.join(home, "junction-parent");
        await mkdir(junctionParent, { recursive: true });
        const linkPath = path.join(junctionParent, "dir-link");
        await symlink(external, linkPath);
        let rmdirCalled = false;
        await removeTreeEntryWin32(junctionParent, "dir-link", () => {}, {
          unlinkFn: async () => {
            const err = new Error("EPERM: operation not permitted");
            err.code = "EPERM";
            throw err;
          },
          rmdirFn: async (target) => {
            rmdirCalled = true;
            // On POSIX, remove the symlink directly to emulate Windows rmdir(junction).
            await unlink(target);
          },
        });
        assert.equal(rmdirCalled, true);
        assert.equal(existsSync(linkPath), false);
        assert.equal(await readFile(path.join(external, "keep.txt"), "utf8"), "untouched");

        const racedLink = path.join(junctionParent, "raced-link");
        await symlink(external, racedLink);
        let racedRmdirCalled = false;
        await assert.rejects(
          removeTreeEntryWin32(junctionParent, "raced-link", () => {}, {
            unlinkFn: async (target) => {
              await unlink(target);
              await mkdir(target);
              const err = new Error("EPERM: operation not permitted");
              err.code = "EPERM";
              throw err;
            },
            rmdirFn: async () => {
              racedRmdirCalled = true;
            },
          }),
          /directory changed or became a symlink/,
        );
        assert.equal(racedRmdirCalled, false);
        assert.equal(lstatSync(racedLink).isDirectory(), true);
      }
    });
  });
});
