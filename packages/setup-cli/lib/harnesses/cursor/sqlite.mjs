import { ensureIdeStopped, isIdeRunning, quitInstruction } from "../../io/ide-running.mjs";
import { openWithBusyTimeout } from "../../io/sqlite.mjs";
import { CURSOR_APP_BUNDLES, cursorAppLabel, cursorBundlePattern } from "./app-label.mjs";
import os from "node:os";
import process from "node:process";
import {
  applyItemTableWrites,
  ensureItemTable,
  readItemTableValue,
} from "../vscode/vscdb-sqlite.mjs";

/* Name Cursor in every busy/lock error this layer raises. */
const CURSOR_APPLICATION = "Cursor";

/* -------------------------------------------------------------------------- */
/* Cursor's `state.vscdb` is a VS Code `ItemTable` key/value store. The SQLite  */
/* access is IDE-agnostic and lives in `vscdb-sqlite.mjs`; these aliases keep   */
/* the historical Cursor-named API stable for callers.                          */
/* -------------------------------------------------------------------------- */

/** @param {string} dbPath @param {string} key */
export function readCursorValue(dbPath, key) {
  return readItemTableValue(dbPath, key, { application: CURSOR_APPLICATION });
}

/** @param {string} dbPath */
export function ensureCursorTable(dbPath) {
  return ensureItemTable(dbPath, { application: CURSOR_APPLICATION });
}

/**
 * Apply Cursor state writes, then fold the WAL back into the main DB file.
 *
 * The write goes through the shared ItemTable layer, which opens every
 * connection with `busy_timeout`, runs write transactions as BEGIN IMMEDIATE,
 * and retries SQLITE_BUSY/SQLITE_LOCKED. Callers run the running-Cursor guard
 * (ensureCursorStopped) before writing, so at this point Nexus owns the write.
 *
 * Win32 only: a TRUNCATE checkpoint reclaims the WAL after that owned write,
 * so a later Cursor start cannot resurrect stale WAL frames. The checkpoint is
 * best-effort — the write is already committed, so a checkpoint that stays
 * locked must not fail the command. journal_mode is never changed here.
 * @param {string} dbPath
 * @param {{ op: "set" | "del", key: string, value?: string }[]} mutations
 */
export async function applyCursorWrites(dbPath, mutations) {
  await applyItemTableWrites(dbPath, mutations, { application: CURSOR_APPLICATION });
  if (process.platform !== "win32" || mutations.length === 0) {
    return;
  }
  const db = await openWithBusyTimeout(dbPath);
  if (!db) {
    return; // No node:sqlite; the one-shot CLI invocation leaves no WAL to fold.
  }
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch {
    // Best-effort: the committed write stands even if the checkpoint stays locked.
  } finally {
    db.close();
  }
}

/* -------------------------------------------------------------------------- */
/* Running-Cursor guard — writes while Cursor is open get clobbered by its    */
/* WAL/in-memory state, so we refuse (with --force escape).                   */
/* -------------------------------------------------------------------------- */

export const CURSOR_PROCESS_SPEC = {
  // Grok Build is a Cursor build shipped as `Grok Build.app`: same `Cursor`
  // executable and the same state.vscdb, so its process guards the same store.
  // Built from CURSOR_APP_BUNDLES so the guard matches every detected name.
  darwinPattern: cursorBundlePattern(),
  // Unanchored + trailing boundary so it matches the real cmdline paths
  // (`/opt/cursor/cursor`, `/usr/share/cursor/cursor`, …) — the previous
  // `^cursor` anchor only matched a bare `cursor` at position 0 and never
  // detected Cursor on Linux, so `off`/`on` silently wrote while it was open.
  linuxPattern: "[/]cursor([[:space:]]|$)",
  // Ignore Electron helper/GPU/utility children (`--type=…`); only the main
  // process owns the on-disk store. Mirrors the VS Code spec.
  linuxCmdlineMatches: (cmdline) => !/\s--type=/.test(cmdline),
  windowsImage: "Cursor\\.exe",
};

/** Per-bundle macOS matchers, used only to name the app that is open. */
export const CURSOR_BUNDLE_SPECS = Object.freeze(CURSOR_APP_BUNDLES.map((name) => [
  name,
  { ...CURSOR_PROCESS_SPEC, darwinPattern: cursorBundlePattern([name]) },
]));

/**
 * The name to put in the "quit it first" prompt: the app that is open, so a
 * machine with both installed but only Grok Build running is told to quit
 * Grok Build. Falls back to the installed app's name when neither bundle can
 * be told apart (other platforms share one executable path).
 * @param {{ home?: string, platform?: string, isRunning?: (spec: object) => boolean }} [opts]
 * @returns {string}
 */
export function cursorRunningAppLabel({ home, platform = os.platform(), isRunning = isIdeRunning } = {}) {
  const installed = () => cursorAppLabel(home ? { home, platform } : { platform });
  if (platform !== "darwin") {
    return installed();
  }
  try {
    const open = CURSOR_BUNDLE_SPECS.filter(([, spec]) => isRunning(spec)).map(([name]) => name);
    if (open.length) return open.join(" and ");
  } catch {
    // fall through to the installed app's name
  }
  return installed();
}

/**
 * @param {string} [label] the app name shown to the user (see cursorRunningAppLabel)
 * @returns {string}
 */
export function cursorRunningMessage(label = "Cursor") {
  return `${label} is running. ${quitInstruction(label)} so the write isn't overwritten by its in-memory state, then rerun. Or pass --force to write anyway (not recommended).`;
}

/**
 * @returns {boolean} true if the Cursor (or Grok Build) GUI process is running.
 */
export function isCursorRunning() {
  return isIdeRunning(CURSOR_PROCESS_SPEC);
}

/**
 * Wait for Cursor to be quit before writing. Interactive: when Cursor is
 * running and stdin is a TTY, prints a "quit Cursor" message and re-prompts
 * (waiting for Enter) until Cursor is no longer running, then returns so the
 * caller's write proceeds. `force` skips the wait (warns instead).
 * Non-interactive throws `cursorRunningMessage()`. nexus does not close
 * or reopen Cursor — the user does.
 * @param {{ force?: boolean, home?: string }} [opts]
 */
export async function ensureCursorStopped({ force = false, home } = {}) {
  if (!isCursorRunning()) {
    return;
  }
  const label = cursorRunningAppLabel({ home });
  return ensureIdeStopped(CURSOR_PROCESS_SPEC, cursorRunningMessage(label), { force, label });
}
