/**
 * Shared pieces of the zero-dependency SQLite access used by the VS Code
 * state DB and the Copilot app DB: node:sqlite when this Node has it, and
 * SQL text literals that are safe for the sqlite3-CLI fallback too.
 */

let NodeSqlite = null;
let nodeSqliteChecked = false;

/** node:sqlite's DatabaseSync, or null when this Node doesn't ship it. */
export async function loadNodeSqlite() {
  if (nodeSqliteChecked) {
    return NodeSqlite;
  }
  nodeSqliteChecked = true;
  try {
    // `node:sqlite` emits an ExperimentalWarning on import. It is filtered by
    // the persistent handler installed in bin/nexus.mjs — suppressing it
    // around this import does not work, because `process.emitWarning` defers
    // to `process.nextTick`, so the warning fires after any local window here
    // would have closed.
    const mod = await import("node:sqlite");
    NodeSqlite = mod.DatabaseSync;
  } catch {
    NodeSqlite = null;
  }
  return NodeSqlite;
}

/**
 * A JS string as a SQL text literal: quoted with single quotes doubled, as
 * always. A value holding a control character (newline, NUL) is written as
 * a hex blob cast to TEXT instead, so nothing in it can end the literal or
 * start a line of its own for the sqlite3 shell to interpret.
 * @param {unknown} s
 */
export function sqlText(s) {
  const text = String(s);
  if (!/[\u0000-\u001f\u007f]/.test(text)) return `'${text.replace(/'/g, "''")}'`;
  return `CAST(X'${Buffer.from(text, "utf8").toString("hex")}' AS TEXT)`;
}

/* -------------------------------------------------------------------------- */
/* Busy/lock handling                                                          */
/* -------------------------------------------------------------------------- */

/* SQLITE_BUSY = 5 and SQLITE_LOCKED = 6. Extended result codes pack the
 * primary code into the low byte (517 = BUSY + SNAPSHOT, for example), so
 * mask the low byte before comparing. */
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

/* Writes get three retries after delays of 100, 300 and 900 ms (four attempts
 * total). Reads pass `retries: 1` and retry at most once. */
const RETRY_DELAYS_MS = [100, 300, 900];

/** True for SQLITE_BUSY / SQLITE_LOCKED in any shape: node:sqlite's numeric
 * errcode/errno, the sqlite3 CLI's message text, or a hand-built error. */
function isBusyOrLockedError(error) {
  if (!error) {
    return false;
  }
  if (error.code === "SQLITE_BUSY" || error.code === "SQLITE_LOCKED") {
    return true;
  }
  for (const value of [error.errcode, error.errno]) {
    if (typeof value === "number") {
      const primary = value & 0xff;
      if (primary === SQLITE_BUSY || primary === SQLITE_LOCKED) {
        return true;
      }
    }
  }
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(
    String(error.message ?? ""),
  );
}

/** The error thrown once the busy retries run out. It names the application,
 * says the database is in use (locked or busy), points at --force, and never
 * carries a bare integer error code. */
function databaseInUseError(application) {
  return new Error(
    `The ${application} database is in use: another process holds it locked or busy. ` +
      `Quit ${application} and retry, or pass --force to write anyway.`,
  );
}

/**
 * Open a node:sqlite database and run `PRAGMA busy_timeout = 5000` right after
 * the open, on every connection — read-only or not — so a transient lock held
 * by the IDE/app holds this connection for up to five seconds instead of
 * failing at once. Returns null when this Node has no node:sqlite, so the
 * caller can fall back to the `sqlite3` CLI. Any error after the open closes
 * the connection before rethrowing.
 * @param {string} dbPath a file path (or a file: URI where node supports it)
 * @param {{ readOnly?: boolean }} [options] DatabaseSync constructor options
 */
export async function openWithBusyTimeout(dbPath, options = {}) {
  const DatabaseSync = await loadNodeSqlite();
  if (!DatabaseSync) {
    return null;
  }
  let db = null;
  try {
    db = new DatabaseSync(dbPath, options);
    db.exec("PRAGMA busy_timeout = 5000");
    return db;
  } catch (error) {
    if (db) {
      try {
        db.close();
      } catch {
        // A failed open may have left nothing to close.
      }
    }
    throw error;
  }
}

/**
 * Run a database operation with retries on SQLITE_BUSY / SQLITE_LOCKED. The
 * default gives a write three retries after delays of 100, 300 and 900 ms;
 * reads pass `retries: 1`. The operation must be idempotent — each attempt
 * re-runs `fn` from scratch with its own connection. When the retries run out,
 * the thrown error names the application, says the database is in use (locked
 * or busy), points at --force, and never carries a bare integer code.
 * @param {() => unknown} fn
 * @param {{ application?: string, retries?: number }} [options]
 */
export async function withWriteRetry(fn, { application = "application", retries = RETRY_DELAYS_MS.length } = {}) {
  const delays = RETRY_DELAYS_MS.slice(0, Math.max(0, retries));
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (!isBusyOrLockedError(error)) {
        throw error;
      }
      if (attempt >= delays.length) {
        throw databaseInUseError(application);
      }
      await new Promise((resolve) => {
        setTimeout(resolve, delays[attempt]);
      });
    }
  }
}
