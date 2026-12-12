import assert from "node:assert/strict";
import { chmod, lstat, mkdtemp, open, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { itIfPosix } from "../platform.mjs";

import { writeFileAtomic } from "../../lib/io/atomic-write.mjs";
import { readRawSnapshotIfExists, writeRawSnapshot } from "../../lib/io/raw-snapshot.mjs";

test("writes file content", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "atomic-"));
  const target = path.join(dir, "settings.json");
  await writeFileAtomic(target, '{"a":1}\n');
  assert.equal(await readFile(target, "utf8"), '{"a":1}\n');
});

test("creates parent directories", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "atomic-"));
  const target = path.join(dir, "nested", "deep", "config.json");
  await writeFileAtomic(target, "x");
  assert.equal(await readFile(target, "utf8"), "x");
});

test("replaces existing file", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "atomic-"));
  const target = path.join(dir, "f.json");
  await writeFileAtomic(target, "old");
  await writeFileAtomic(target, "new");
  assert.equal(await readFile(target, "utf8"), "new");
});

// POSIX permission bits: Windows reports every writable file as 0o666.
itIfPosix("applies mode", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "atomic-"));
  const target = path.join(dir, "secret");
  await writeFileAtomic(target, "s3cret", { mode: 0o600 });
  const { mode } = await stat(target);
  assert.equal(mode & 0o777, 0o600);
});

itIfPosix("preserves an existing target's mode when mode is omitted", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "atomic-"));
  const target = path.join(dir, "secret");
  await writeFile(target, "old", { mode: 0o600 });
  await writeFileAtomic(target, "new");
  assert.equal((await stat(target)).mode & 0o777, 0o600);
});

itIfPosix("writes legacy snapshots with private permissions without changing existing directories", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "atomic-"));
  const existing = path.join(dir, "existing");
  await writeFileAtomic(path.join(existing, "other.json"), "{}");
  const existingMode = (await stat(existing)).mode & 0o777;
  const target = path.join(existing, "new", "config.json");
  await writeRawSnapshot(target, { existed: true, raw: "{}\n" });
  assert.equal(await readFile(target, "utf8"), "{}\n");
  assert.equal((await stat(target)).mode & 0o777, 0o600);
  assert.equal((await stat(path.dirname(target))).mode & 0o777, 0o700);
  assert.equal((await stat(existing)).mode & 0o777, existingMode);
});

itIfPosix("drops group and other permissions when a snapshot has no saved group", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "atomic-"));
  const target = path.join(dir, "config.json");
  await writeRawSnapshot(target, { existed: true, raw: "{}\n", mode: 0o664 });
  assert.equal(await readFile(target, "utf8"), "{}\n");
  assert.equal((await stat(target)).mode & 0o777, 0o600);
});

for (const { chownFails, expectedMode, outcome } of [
  { chownFails: false, expectedMode: 0o640, outcome: "preserves the saved mode when chown succeeds" },
  { chownFails: true, expectedMode: 0o600, outcome: "restores privately when chown fails with EPERM" },
]) {
  itIfPosix(outcome, async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "atomic-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const target = path.join(dir, "config.json");
    const initial = await open(target, "w", 0o600);
    const info = await initial.stat().finally(() => initial.close());
    const savedGid = info.gid === 0 ? 1 : 0;
    const chown = t.mock.method(Object.getPrototypeOf(initial), "chown", async () => {
      if (chownFails) throw Object.assign(new Error("Operation not permitted"), { code: "EPERM" });
    });

    await writeRawSnapshot(target, { existed: true, raw: "{}\n", mode: 0o640, gid: savedGid });

    assert.equal(chown.mock.callCount(), 1);
    assert.deepEqual(chown.mock.calls[0].arguments, [info.uid, savedGid]);
    assert.equal(await readFile(target, "utf8"), "{}\n");
    assert.equal((await stat(target)).mode & 0o777, expectedMode);
  });
}

itIfPosix("snapshots a symlink target without its group or non-owner permissions", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "atomic-"));
  const target = path.join(dir, "target.json");
  const link = path.join(dir, "config.json");
  await writeFile(target, "{}\n");
  await chmod(target, 0o664);
  await symlink(target, link);

  const snapshot = await readRawSnapshotIfExists(link);
  assert.deepEqual(snapshot, { existed: true, raw: "{}\n", mode: 0o600 });
  await writeRawSnapshot(link, snapshot);
  const restored = await lstat(link);
  assert.equal(restored.isFile(), true);
  assert.equal(restored.mode & 0o777, 0o600);
  assert.equal(await readFile(link, "utf8"), "{}\n");
  assert.equal((await stat(target)).mode & 0o777, 0o664);
});

test("leaves no temp files behind", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "atomic-"));
  const target = path.join(dir, "f.json");
  await writeFileAtomic(target, "a");
  await writeFileAtomic(target, "b");
  const entries = await readdir(dir);
  assert.deepEqual(entries, ["f.json"]);
});

test("cleans up temp file when write fails", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "atomic-"));
  // Target is a directory → rename fails; temp must be removed.
  const target = path.join(dir, "sub");
  await writeFileAtomic(path.join(target, "placeholder"), "x"); // creates dir "sub"
  await assert.rejects(writeFileAtomic(target, "boom"));
  const entries = await readdir(dir);
  assert.deepEqual(entries.sort(), ["sub"]);
});
