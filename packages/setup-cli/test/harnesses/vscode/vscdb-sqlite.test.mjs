import assert from "node:assert/strict";
import { chmod, lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { withTempHome } from "../../helpers.mjs";
import {
  applyItemTableWrites, deleteItemTableValue, ensureItemTable, readItemTableValue,
  secureItemTableFiles, writeItemTableValue,
} from "../../../lib/harnesses/vscode/vscdb-sqlite.mjs";

const posix = { skip: process.platform === "win32" };
const suffixes = ["", "-wal", "-shm", "-journal"];
const refusal = { message: "Cannot secure IDE database files. Check ownership, permissions, and symlinks." };

test("database permissions: existing database and all sidecars become private", posix, async () => {
  await withTempHome("vscdb-private-", async (home) => {
    const dbPath = path.join(home, "state.vscdb");
    for (const suffix of suffixes) {
      await writeFile(dbPath + suffix, "example");
      await chmod(dbPath + suffix, 0o644);
    }
    secureItemTableFiles(dbPath);
    for (const suffix of suffixes) {
      assert.equal((await lstat(dbPath + suffix)).mode & 0o777, 0o600);
      assert.equal(await readFile(dbPath + suffix, "utf8"), "example");
    }
  });
});

test("database permissions: missing files and empty mutations are harmless", async () => {
  await withTempHome("vscdb-missing-", async (home) => {
    const dbPath = path.join(home, "state.vscdb");
    secureItemTableFiles(dbPath);
    await applyItemTableWrites(dbPath, []);
    assert.equal(await readItemTableValue(dbPath, "example"), "");
    await deleteItemTableValue(dbPath, "example");
    await assert.rejects(lstat(dbPath), { code: "ENOENT" });
  });
});

test("database permissions: a different owner is refused without chmod", posix, async (t) => {
  await withTempHome("vscdb-owner-", async (home) => {
    const dbPath = path.join(home, "state.vscdb");
    await writeFile(dbPath, "example");
    await chmod(dbPath, 0o644);
    const uid = process.getuid();
    const mocked = t.mock.method(process, "getuid", () => uid + 1);
    try {
      assert.throws(() => secureItemTableFiles(dbPath), refusal);
    } finally {
      mocked.mock.restore();
    }
    assert.equal((await lstat(dbPath)).mode & 0o777, 0o644);
    assert.equal(await readFile(dbPath, "utf8"), "example");
  });
});

test("database permissions: Windows leaves modes unchanged", posix, async () => {
  await withTempHome("vscdb-windows-", async (home) => {
    const dbPath = path.join(home, "state.vscdb");
    await writeFile(dbPath, "example");
    await chmod(dbPath, 0o644);
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      secureItemTableFiles(dbPath);
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
    assert.equal((await lstat(dbPath)).mode & 0o777, 0o644);
  });
});

for (const suffix of suffixes) {
  test(`database permissions: refuses a non-file ${suffix || "database"}`, posix, async () => {
    await withTempHome("vscdb-directory-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await mkdir(dbPath + suffix, { mode: 0o700 });
      assert.throws(() => secureItemTableFiles(dbPath), refusal);
      assert.equal((await lstat(dbPath + suffix)).mode & 0o777, 0o700);
    });
  });

  for (const [name, operation] of [
    ["ensure", ensureItemTable],
    ["write", (db) => writeItemTableValue(db, "example", "replacement")],
    ["delete", (db) => deleteItemTableValue(db, "example")],
    ["transaction", (db) => applyItemTableWrites(db, [{ op: "set", key: "example", value: "replacement" }])],
  ]) {
    for (const dangling of [false, true]) {
      test(`database permissions: ${name} refuses a ${dangling ? "dangling" : "live"} ${suffix || "database"} symlink`, posix, async () => {
        await withTempHome("vscdb-link-", async (home) => {
          const dbPath = path.join(home, "state.vscdb");
          const outside = path.join(home, "outside.txt");
          await ensureItemTable(dbPath);
          await chmod(dbPath, 0o644);
          if (!dangling) {
            await writeFile(outside, "keep me");
            await chmod(outside, 0o644);
          }
          if (!suffix) await rm(dbPath);
          await symlink(outside, dbPath + suffix);
          await assert.rejects(operation(dbPath), refusal);
          assert.equal((await lstat(dbPath + suffix)).isSymbolicLink(), true);
          if (dangling) await assert.rejects(lstat(outside), { code: "ENOENT" });
          else {
            assert.equal(await readFile(outside, "utf8"), "keep me");
            assert.equal((await lstat(outside)).mode & 0o777, 0o644);
          }
        });
      });
    }
  }
}

test("database reads: follows a database symlink without changing permissions", posix, async () => {
  await withTempHome("vscdb-read-link-", async (home) => {
    const dbPath = path.join(home, "state.vscdb");
    const alias = path.join(home, "alias.vscdb");
    await ensureItemTable(dbPath);
    await writeItemTableValue(dbPath, "example", "original");
    await chmod(dbPath, 0o644);
    await symlink(dbPath, alias);
    assert.equal(await readItemTableValue(alias, "example"), "original");
    assert.equal((await lstat(dbPath)).mode & 0o777, 0o644);
    await rm(dbPath);
    assert.equal(await readItemTableValue(alias, "example"), "");
  });
});

test("database reads: does not require the file owner to match the current user", posix, async (t) => {
  await withTempHome("vscdb-read-owner-", async (home) => {
    const dbPath = path.join(home, "state.vscdb");
    await ensureItemTable(dbPath);
    await writeItemTableValue(dbPath, "example", "original");
    await chmod(dbPath, 0o644);
    const uid = process.getuid();
    const mocked = t.mock.method(process, "getuid", () => uid + 1);
    try {
      assert.equal(await readItemTableValue(dbPath, "example"), "original");
    } finally {
      mocked.mock.restore();
    }
    assert.equal((await lstat(dbPath)).mode & 0o777, 0o644);
  });
});

/* ensureItemTable resolves to undefined on every path (node:sqlite or the CLI),
 * so "the existing table was reused" is asserted by the absence of a throw and
 * by the pre-existing row still being there afterwards. */
test("database ensures: an existing ItemTable under a held write lock is not a permission error", async () => {
  await withTempHome("vscdb-ensure-lock-", async (home) => {
    const dbPath = path.join(home, "state.vscdb");
    const builder = new DatabaseSync(dbPath);
    try {
      builder.exec("CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);");
      builder.prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)").run("example", "original");
    } finally {
      builder.close();
    }

    // A second connection takes the write lock and holds it for about a second,
    // which the product's own 5000 ms busy timeout absorbs.
    const holder = new DatabaseSync(dbPath);
    let ensured = false;
    try {
      holder.exec("PRAGMA busy_timeout = 5000");
      holder.exec("BEGIN IMMEDIATE");
      holder.prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)").run("locked", "pending");
      const pending = ensureItemTable(dbPath).then(() => true);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      holder.exec("ROLLBACK");
      ensured = await pending;
    } finally {
      try {
        holder.exec("ROLLBACK");
      } catch {
        // The transaction may already be rolled back.
      }
      holder.close();
    }

    assert.equal(ensured, true);
    const reader = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(reader.prepare("SELECT value FROM ItemTable WHERE key = ?").get("example").value, "original");
      assert.equal(reader.prepare("SELECT COUNT(*) AS n FROM ItemTable").get().n, 1);
    } finally {
      reader.close();
    }
  });
});

test("database reads: a WAL read finishes inside the busy timeout while a writer holds the lock", async () => {
  await withTempHome("vscdb-wal-read-", async (home) => {
    const dbPath = path.join(home, "state.vscdb");
    const builder = new DatabaseSync(dbPath);
    try {
      builder.exec("PRAGMA journal_mode = WAL");
      builder.exec("CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);");
      builder.prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)").run("example", "original");
    } finally {
      builder.close();
    }

    const writer = new DatabaseSync(dbPath);
    try {
      writer.exec("PRAGMA busy_timeout = 5000");
      writer.exec("BEGIN IMMEDIATE");
      writer.prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)").run("locked", "pending");
      const started = Date.now();
      assert.equal(await readItemTableValue(dbPath, "example"), "original");
      assert.ok(Date.now() - started < 4000, "read should finish inside the 5000 ms busy timeout");
    } finally {
      try {
        writer.exec("ROLLBACK");
      } catch {
        // The transaction may already be rolled back.
      }
      writer.close();
    }
  });
});
