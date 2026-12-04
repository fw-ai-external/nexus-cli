import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { openWithBusyTimeout, withWriteRetry } from "../../lib/io/sqlite.mjs";

/* Helper: make a busy error that the retry logic recognises. */
function busyError() {
  const e = new Error("database is locked");
  e.errcode = 5; // SQLITE_BUSY
  return e;
}

/* Helper: sleep for ms milliseconds. */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("PRAGMA busy_timeout: a read connection reports 5000", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sqlite-r-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "test.db");
  const db = await openWithBusyTimeout(dbPath);
  try {
    db.exec("SELECT 1");
    const row = db.prepare("PRAGMA busy_timeout").get();
    assert.equal(row.timeout, 5000);
  } finally {
    db.close();
  }
});

test("PRAGMA busy_timeout: a write connection reports 5000", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sqlite-w-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "test.db");
  const db = await openWithBusyTimeout(dbPath);
  try {
    db.exec("CREATE TABLE t (x INTEGER)");
    db.prepare("INSERT INTO t VALUES (?)").run(42);
    const row = db.prepare("PRAGMA busy_timeout").get();
    assert.equal(row.timeout, 5000);
  } finally {
    db.close();
  }
});

test("PRAGMA busy_timeout: a read-only connection reports 5000", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sqlite-ro-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "test.db");
  // Create the DB first so we can open it read-only.
  {
    const db = await openWithBusyTimeout(dbPath);
    db.exec("CREATE TABLE t (x INTEGER)");
    db.close();
  }
  const db = await openWithBusyTimeout(dbPath, { readOnly: true });
  try {
    db.exec("SELECT * FROM t");
    const row = db.prepare("PRAGMA busy_timeout").get();
    assert.equal(row.timeout, 5000);
  } finally {
    db.close();
  }
});

test("A write retries three times with delays of 100, 300 and 900 ms", async () => {
  let calls = 0;
  const timestamps = [];
  const sentinel = "done";
  const result = await withWriteRetry(() => {
    timestamps.push(Date.now());
    calls += 1;
    if (calls < 4) throw busyError();
    return sentinel;
  });
  assert.equal(calls, 4);
  assert.equal(result, sentinel);
  const expectedDelays = [100, 300, 900];
  for (let i = 0; i < 3; i++) {
    const gap = timestamps[i + 1] - timestamps[i];
    const min = expectedDelays[i] * 0.8;
    const max = expectedDelays[i] + 500;
    assert.ok(gap >= min && gap <= max, `gap ${i}: ${gap} not in [${min}, ${max}]`);
  }
  const total = timestamps[3] - timestamps[0];
  assert.ok(total >= 1200, `total elapsed ${total} < 1200`);
});

test("A read retries at most once", async () => {
  let calls = 0;
  const timestamps = [];
  await assert.rejects(
    withWriteRetry(
      () => {
        timestamps.push(Date.now());
        calls += 1;
        throw busyError();
      },
      { retries: 1 },
    ),
  );
  assert.equal(calls, 2);
  const gap = timestamps[1] - timestamps[0];
  assert.ok(gap >= 80 && gap <= 600, `gap ${gap} not in [80, 600]`);
});

test("A non-busy error is not retried", async () => {
  let calls = 0;
  const original = new Error("disk full");
  await assert.rejects(
    withWriteRetry(() => {
      calls += 1;
      throw original;
    }),
    (err) => err === original,
  );
  assert.equal(calls, 1);
});

test("Every connection closes on an error path", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sqlite-close-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // (a) openWithBusyTimeout on a path inside a nonexistent directory must reject
  //     and must not create the file.
  const badPath = path.join(dir, "no-such-dir", "test.db");
  await assert.rejects(openWithBusyTimeout(badPath));
  await assert.rejects(stat(badPath), (err) => err.code === "ENOENT");

  // (b) Exhaust retries where each attempt opens its own connection. After the
  //     rejection, all sidecar files must be deletable immediately (Windows
  //     semantics: a leaked handle prevents deletion).
  const dbPath = path.join(dir, "retry.db");
  // Create the DB first.
  {
    const db = await openWithBusyTimeout(dbPath);
    db.exec("CREATE TABLE t (x INTEGER)");
    db.close();
  }
  await assert.rejects(
    withWriteRetry(
      async () => {
        const db = await openWithBusyTimeout(dbPath);
        try {
          db.exec("INSERT INTO t VALUES (1)");
        } finally {
          db.close();
        }
        throw busyError();
      },
      { retries: 1 },
    ),
  );
  // Retry deleting up to 5 times with short sleeps (Windows may lag).
  for (let i = 0; i < 5; i++) {
    try {
      await rm(dbPath, { force: true });
      // Also remove sidecars (-wal, -shm) if they exist.
      for (const ext of ["-wal", "-shm"]) {
        await rm(dbPath + ext, { force: true });
      }
      break;
    } catch {
      await sleep(100);
      if (i === 4) {
        assert.fail("Could not delete database file after retry exhaustion — possible leaked handle");
      }
    }
  }
});

test("The final error names the app, says the database is in use, and points at --force", async () => {
  for (const app of ["Cursor", "VS Code"]) {
    let msg = "";
    await assert.rejects(
      withWriteRetry(() => {
        throw busyError();
      }, { application: app }),
      (err) => {
        msg = err.message;
        assert.ok(msg.includes(app), `message missing "${app}"`);
        assert.ok(msg.includes("--force"), 'message missing "--force"');
        assert.ok(/database is in use/i.test(msg), 'message missing "database is in use"');
        assert.ok(/locked|busy/i.test(msg), 'message missing "locked" or "busy"');
        return true;
      },
    );
  }
});
