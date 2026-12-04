import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { IS_WINDOWS, itIfPosix } from "../platform.mjs";

import { writeFileAtomic } from "../../lib/io/atomic-write.mjs";
import { writeJson } from "../../lib/io/json.mjs";

/** Empty on win32; a skip reason elsewhere, so win32-only cases skip cleanly. */
const win32Only = IS_WINDOWS ? {} : { skip: "Windows-only rename lock behavior" };

/**
 * Swaps `fs[method]` for `wrap` so the named ESM imports inside atomic-write
 * pick up the stub (atomic-write imports `renameSync`, `openSync` and
 * `fsyncSync` by name), then restores the real function after the test.
 * @param {import("node:test").TestContext} t
 */
function stubFsSync(t, method, wrap) {
  const original = fs[method];
  fs[method] = (...args) => wrap(original, ...args);
  syncBuiltinESMExports();
  t.after(() => {
    fs[method] = original;
    syncBuiltinESMExports();
  });
}

/** Names of temp files left in `dir`. */
async function tempFiles(dir) {
  return (await readdir(dir)).filter((name) => name.endsWith(".tmp"));
}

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

// M2.R12: an empty home must not turn `.nexus` into a relative destination.
test("refuses a relative .nexus destination (M2.R12)", async () => {
  const relative = path.join("relative-home", ".nexus", "config.json");
  await assert.rejects(writeFileAtomic(relative, "x"), (error) => /absolute path/.test(error.message) && error.message.includes(relative));
  await assert.rejects(writeJson(relative, { a: 1 }), /absolute path/);
});

test("still writes an absolute .nexus destination", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "atomic-"));
  const target = path.join(dir, ".nexus", "config.json");
  await writeFileAtomic(target, "x");
  assert.equal(await readFile(target, "utf8"), "x");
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

// --- M3: busy destinations, retry budget, and the win32 fallbacks ---

// A rename that loses to another program's open handle must retry and land once
// that program lets go. The handle is held on a worker thread: the writer waits
// synchronously, so a timer on this thread could not run until the loop ended.
test("retries a destination another program holds open and lands after it is released", win32Only, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "atomic-"));
  const target = path.join(dir, "settings.json");
  await writeFileAtomic(target, "old");

  const holder = new Worker(
    "const { openSync, closeSync, workerData, parentPort } = require('node:worker_threads');\n"
    + "const handle = require('node:fs').openSync(workerData, 'r');\n"
    + "parentPort.postMessage('held');\n"
    + "setTimeout(() => { closeSync(handle); parentPort.postMessage('released'); }, 100);",
    { eval: true, workerData: target },
  );
  const attempts = [];
  stubFsSync(t, "renameSync", (original, ...args) => {
    try {
      const result = original(...args);
      attempts.push("ok");
      return result;
    } catch (error) {
      attempts.push(error.code);
      throw error;
    }
  });
  try {
    await new Promise((resolve, reject) => {
      holder.once("error", reject);
      holder.once("message", (state) => (state === "held" ? resolve() : reject(new Error(String(state)))));
    });
    await writeFileAtomic(target, "new");
  } finally {
    await holder.terminate();
  }

  assert.equal(await readFile(target, "utf8"), "new");
  assert.ok(attempts.length >= 2, `expected the busy rename to be retried, saw ${attempts.length} attempt(s)`);
  assert.equal(attempts[0], "EPERM", "the first attempt must lose to the held handle");
  assert.equal(attempts.at(-1), "ok", "the write must land on a retried rename, not the fallback");
  assert.deepEqual(await tempFiles(dir), []);
});

// Past the retry budget the writer must report a locked file, not a raw EPERM.
// The held handle also survives the in-place fallback, so the stub keeps the
// destination unopenable for the rewrite and forces the busy-file error.
test("reports a destination that stays locked instead of a raw EPERM", win32Only, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "atomic-"));
  const target = path.join(dir, "settings.json");
  await writeFileAtomic(target, "old");
  const handle = fs.openSync(target, "r");
  stubFsSync(t, "openSync", (original, file, ...rest) => {
    if (file === target) {
      const error = new Error("spawn EACCES");
      error.code = "EACCES";
      error.errno = -4082;
      throw error;
    }
    return original(file, ...rest);
  });
  try {
    await assert.rejects(writeFileAtomic(target, "new"), (error) => {
      assert.equal(
        error.message,
        `Nexus could not replace ${target} because another program holds it open. Close the program and retry.`,
      );
      assert.doesNotMatch(error.message, /EPERM|EBUSY|EACCES|errno/);
      return true;
    });
    assert.equal(await readFile(target, "utf8"), "old", "a rejected write must leave the old bytes");
  } finally {
    fs.closeSync(handle);
  }
  assert.deepEqual(await tempFiles(dir), []);
});

// win32 refuses to rename over a read-only file; the writer clears the flag.
test("clears the read-only flag on a destination it cannot rename over", win32Only, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "atomic-"));
  const target = path.join(dir, "settings.json");
  await writeFileAtomic(target, "old");
  fs.chmodSync(target, 0o444);
  await writeFileAtomic(target, "new");
  assert.equal(await readFile(target, "utf8"), "new");
  const { mode } = await stat(target);
  assert.ok(mode & 0o200, "the read-only attribute should be cleared");
  assert.deepEqual(await tempFiles(dir), []);
});

// Off win32 the retry loop is not entered at all, even for a busy code.
itIfPosix("rethrows the first rename error unchanged instead of retrying", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "atomic-"));
  const target = path.join(dir, "settings.json");
  const sentinel = Object.assign(new Error("forced rename failure"), {
    code: "EPERM",
    errno: -1,
    syscall: "rename",
  });
  const attempts = [];
  stubFsSync(t, "renameSync", (original, ...args) => {
    attempts.push(args);
    throw sentinel;
  });
  await assert.rejects(writeFileAtomic(target, "x"), (error) => error === sentinel);
  assert.equal(attempts.length, 1, "a non-win32 rename must not be retried");
  assert.deepEqual(await tempFiles(dir), []);
});

for (const code of ["ENOSPC", "ENOENT"]) {
  test(`${code} fails immediately without a retry`, async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "atomic-"));
    const target = path.join(dir, "settings.json");
    const sentinel = Object.assign(new Error(`forced ${code}`), { code, errno: -1, syscall: "rename" });
    const attempts = [];
    stubFsSync(t, "renameSync", (original, ...args) => {
      attempts.push(args);
      throw sentinel;
    });
    await assert.rejects(writeFileAtomic(target, "x"), (error) => error === sentinel);
    assert.equal(attempts.length, 1, `${code} must not be retried`);
    assert.deepEqual(await tempFiles(dir), []);
  });
}

test("leaves no temp file beside the destination after any successful write", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "atomic-"));
  const writes = [
    path.join(dir, "first.json"),
    path.join(dir, "nested", "second.json"),
    path.join(dir, "third.json"),
  ];
  for (const target of writes) {
    await writeFileAtomic(target, "a");
    await writeFileAtomic(target, "ab");
    assert.deepEqual(await tempFiles(path.dirname(target)), [], `${target} left a temp file behind`);
  }
  await writeJson(writes[0], { a: 1 });
  assert.deepEqual(await tempFiles(dir), []);
  assert.deepEqual(JSON.parse(await readFile(writes[0], "utf8")), { a: 1 });
});

// A parent-directory sync that the kernel rejects is not a write failure.
itIfPosix("ignores EINVAL from the parent directory sync", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "atomic-"));
  const target = path.join(dir, "settings.json");
  const parent = path.dirname(target);
  let syncs = 0;
  stubFsSync(t, "openSync", (original, file, ...rest) => {
    if (file === parent) {
      syncs += 1;
      const error = new Error("invalid argument");
      error.code = "EINVAL";
      error.errno = -22;
      throw error;
    }
    return original(file, ...rest);
  });
  await writeFileAtomic(target, "x");
  assert.equal(syncs, 1, "the parent directory should have been synced");
  assert.equal(await readFile(target, "utf8"), "x");
  assert.deepEqual(await tempFiles(dir), []);
});

itIfPosix("treats EISDIR from the parent directory sync as success", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "atomic-"));
  const target = path.join(dir, "settings.json");
  const parent = path.dirname(target);
  const directoryHandles = new Set();
  stubFsSync(t, "openSync", (original, file, ...rest) => {
    const fd = original(file, ...rest);
    if (file === parent) directoryHandles.add(fd);
    return fd;
  });
  let syncs = 0;
  stubFsSync(t, "fsyncSync", (original, fd, ...rest) => {
    if (!directoryHandles.has(fd)) return original(fd, ...rest);
    syncs += 1;
    const error = new Error("is a directory");
    error.code = "EISDIR";
    error.errno = -21;
    throw error;
  });
  await writeFileAtomic(target, "x");
  assert.equal(syncs, 1, "the parent directory should have been synced");
  assert.equal(await readFile(target, "utf8"), "x");
  assert.deepEqual(await tempFiles(dir), []);
});
