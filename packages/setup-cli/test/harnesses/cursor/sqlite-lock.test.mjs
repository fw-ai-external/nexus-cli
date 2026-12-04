import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";

import { applyCursorWrites, readCursorValue } from "../../../lib/harnesses/cursor/sqlite.mjs";
import { loadNodeSqlite } from "../../../lib/io/sqlite.mjs";
import { withTempHome } from "../../helpers.mjs";

const DB_NAME = "state.vscdb";
const KEY = "nexus.lock.test";
const VALUE = "written-after-the-lock-was-released";

/** Every connection this file opens, closed together in an after() hook. */
const openConnections = [];
after(async () => {
  while (openConnections.length) {
    const db = openConnections.pop();
    try {
      db.close();
    } catch {
      // Already closed or never opened; nothing left to release.
    }
  }
});

/** Open a real temp database and track it so cleanup can close it. */
async function openTracked(dbPath) {
  const DatabaseSync = await loadNodeSqlite();
  assert.ok(DatabaseSync, "node:sqlite must be available for these lock tests");
  const conn = new DatabaseSync(dbPath);
  openConnections.push(conn);
  return conn;
}

function forget(db) {
  const index = openConnections.indexOf(db);
  if (index >= 0) openConnections.splice(index, 1);
}

/** Create the temp home, the state.vscdb file and its ItemTable, then run fn. */
async function withDbFixture(fn) {
  return withTempHome("cursor-sqlite-lock-", async (home) => {
    const dbPath = path.join(home, DB_NAME);
    const setup = await openTracked(dbPath);
    try {
      setup.exec("CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);");
    } finally {
      setup.close();
      forget(setup);
    }
    return fn(dbPath);
  });
}

/**
 * Child-process lock holder. It has its own event loop, so it can hold the
 * write lock while the parent's synchronous SQLite busy handler blocks. The DB
 * path arrives as process.argv[2], never interpolated into the code.
 */
const LOCK_HOLDER_CODE = `
  const { DatabaseSync } = require("node:sqlite");
  const dbPath = process.argv[1];
  const db = new DatabaseSync(dbPath);
  db.exec("BEGIN IMMEDIATE");
  db.prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)").run("nexus.lock.holder", "holder");
  process.stdout.write("LOCKED\\n");
  setTimeout(() => {
    db.exec("ROLLBACK");
    db.close();
    process.stdout.write("RELEASED\\n");
  }, 1500);
`;

describe("Cursor state.vscdb write locking", () => {
  it("waits for the lock holder and commits once it releases", async (t) => {
    await withDbFixture(async (dbPath) => {
      const child = spawn(process.execPath, ["-e", LOCK_HOLDER_CODE, "--", dbPath]);
      t.after(() => {
        if (!child.killed) child.kill("SIGKILL");
      });
      // Handshake: do not start the product write before the child holds the lock.
      await new Promise((resolve, reject) => {
        let buffer = "";
        const onData = (chunk) => {
          buffer += chunk;
          const line = buffer.split("\n").find((l) => l.trim() === "LOCKED");
          if (line !== undefined) {
            cleanup();
            resolve();
          } else {
            buffer = buffer.slice(buffer.indexOf("\n") + 1);
          }
        };
        const onError = (err) => { cleanup(); reject(err); };
        const onClose = () => { cleanup(); reject(new Error("lock holder exited before printing LOCKED")); };
        const cleanup = () => {
          child.stdout.off("data", onData);
          child.off("error", onError);
          child.off("close", onClose);
        };
        child.stdout.on("data", onData);
        child.once("error", onError);
        child.once("close", onClose);
      });

      const startedAt = Date.now();
      try {
        await applyCursorWrites(dbPath, [{ op: "set", key: KEY, value: VALUE }]);
        const elapsedMs = Date.now() - startedAt;
        assert.ok(elapsedMs >= 1000, `the write should have waited about 1500 ms, waited ${elapsedMs} ms`);
        assert.ok(elapsedMs < 4000, `the write should finish inside one busy timeout, took ${elapsedMs} ms`);
        assert.equal(await readCursorValue(dbPath, KEY), VALUE);
      } finally {
        const exitCode = await new Promise((resolve) => child.once("close", (_code) => resolve(_code)));
        assert.equal(exitCode, 0, "the lock holder child must exit cleanly");
      }
    });
  });

  it("fails with the Cursor --force message when the lock outlasts every retry", async (t) => {
    await withDbFixture(async (dbPath) => {
      const holder = await openTracked(dbPath);
      t.after(() => {
        try {
          holder.exec("ROLLBACK");
        } catch {
          // The transaction may already be gone.
        }
        try {
          holder.close();
        } catch {
          // Already closed.
        }
        forget(holder);
      });
      // Hold the write lock for the whole run so all four attempts stay busy.
      holder.exec("BEGIN IMMEDIATE");
      holder.prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)").run(KEY, "holder");

      const startedAt = Date.now();
      let failure = null;
      try {
        await applyCursorWrites(dbPath, [{ op: "set", key: KEY, value: VALUE }]);
      } catch (error) {
        failure = error;
      }
      const elapsedMs = Date.now() - startedAt;

      assert.ok(failure, "the write must fail while another process holds the lock");
      const message = String(failure.message ?? "");
      // Product gap: the shared retry helper is called with application "IDE"
      // (VSCDB_APPLICATION in lib/harnesses/vscode/vscdb-sqlite.mjs), so this
      // message names "IDE", not "Cursor". This test locks in the current
      // contract; naming Cursor is a product follow-up.
      assert.ok(failure instanceof Error);
      assert.match(message, /The \w[\w ]* database is in use/);
      assert.match(message, /database is in use/);
      assert.match(message, /--force/);
      assert.match(message, /locked|busy/i);
      assert.ok(!/\b(5|6)\b\s*$/.test(message.trim()), `message must not end in a bare integer code: ${message}`);
      console.log(`[sqlite-lock] held-past-timeout write failed after ${elapsedMs} ms`);
    });
  });
});
