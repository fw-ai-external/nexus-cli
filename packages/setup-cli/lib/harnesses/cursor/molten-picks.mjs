// Grok Build's agent window ("molten") keeps its own model picks in
// `<app data>/molten/prefs.json`, apart from the editor's modelConfig. A pick
// naming a row Nexus hid or replaced falls back to the app's own Auto, which
// answers from the app's backend instead of Fireworks.
import { createHash } from "node:crypto";
import { lstat, unlink } from "node:fs/promises";
import path from "node:path";

import { readPrivateFileIfExists, writePrivateFileAtomic } from "../../io/private-files.mjs";

/** The local-surface picks; cloud agents never go through Nexus. */
export const MOLTEN_PICK_FIELDS = Object.freeze([
  ["newChatModels", "local"],
  ["lastUsedModels", "local"],
  ["planExecutionModel"],
]);

const ABSENT = { absent: true };
const MAX_PREFS_BYTES = 4 * 1024 * 1024;

/**
 * `prefs.json` beside the app's `User/globalStorage/state.vscdb`, or "" when
 * the database isn't laid out that way (a custom `--db-path`): never guess a
 * path outside the app's own data directory.
 * @param {string} dbPath
 */
export function moltenPrefsPath(dbPath) {
  const resolved = path.resolve(dbPath);
  const globalStorage = path.dirname(resolved);
  const user = path.dirname(globalStorage);
  if (path.basename(globalStorage) !== "globalStorage" || path.basename(user) !== "User") {
    return "";
  }
  return path.join(path.dirname(user), "molten", "prefs.json");
}

/** @param {string} backupDir @param {string} dbPath */
export function moltenPicksBackupPath(backupDir, dbPath) {
  const key = createHash("sha256").update(path.resolve(dbPath)).digest("hex").slice(0, 16);
  return path.join(backupDir, `molten-picks.${key}.json`);
}

function getField(prefs, field) {
  let value = prefs;
  for (const key of field) {
    if (!value || typeof value !== "object" || !(key in value)) return ABSENT;
    value = value[key];
  }
  return value;
}

function setField(prefs, field, value) {
  let parent = prefs;
  for (const key of field.slice(0, -1)) {
    if (!parent[key] || typeof parent[key] !== "object" || Array.isArray(parent[key])) parent[key] = {};
    parent = parent[key];
  }
  parent[field[field.length - 1]] = value;
}

function removeField(prefs, field, { pruneParent }) {
  const parentField = field.slice(0, -1);
  const parent = parentField.length ? getField(prefs, parentField) : prefs;
  if (!parent || typeof parent !== "object" || parent === ABSENT) return;
  delete parent[field[field.length - 1]];
  // Drop a parent object only Nexus created, once nothing is left in it.
  if (pruneParent && parentField.length && Object.keys(parent).length === 0) removeField(prefs, parentField, { pruneParent: false });
}

const fieldKey = (field) => field.join(".");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const pickId = (value) => (value && typeof value === "object" && typeof value.id === "string" ? value.id.trim() : "");

// Both files go through the private-file checks: a symlinked leaf, a
// writable parent or a file owned by someone else is refused, never followed.
function readJsonText(filePath) {
  try {
    const text = readPrivateFileIfExists(filePath, { maxBytes: MAX_PREFS_BYTES });
    return text === null ? { state: "missing" } : { state: "ok", text };
  } catch {
    return { state: "unreadable" };
  }
}

const jsonText = (value) => `${JSON.stringify(value, null, 2)}\n`;

async function readPrefs(prefsPath) {
  const read = readJsonText(prefsPath);
  if (read.state !== "ok") return read;
  const { text } = read;
  try {
    const prefs = JSON.parse(text);
    if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) return { state: "unreadable" };
    return { state: "ok", prefs };
  } catch {
    return { state: "unreadable" };
  }
}

async function readBackup(backupPath) {
  const read = readJsonText(backupPath);
  if (read.state !== "ok") return null;
  try {
    const backup = JSON.parse(read.text);
    return backup && typeof backup.original === "object" && typeof backup.written === "object" ? backup : null;
  } catch {
    return null;
  }
}

async function writePrefs(prefsPath, prefs) {
  // The app's own file mode is kept; the read above already refused a link.
  const { mode } = await lstat(prefsPath);
  await writePrivateFileAtomic(prefsPath, jsonText(prefs), { mode: mode & 0o644 });
}

/**
 * Point the agent window's local picks at `modelId` when they name nothing
 * the picker serves (unset, the app's own Auto, or a row `keep` rejects).
 * The first value Nexus replaced in each field is kept in the backup for
 * `off`. Never throws: the editor route is already written.
 * @param {{ dbPath: string, backupDir: string, modelId: string, keep: (id: string) => boolean }} opts
 * @returns {Promise<"set" | "unchanged" | "missing" | "unreadable" | "failed">}
 */
export async function enableMoltenPicks({ dbPath, backupDir, modelId, keep }) {
  try {
    const prefsPath = moltenPrefsPath(dbPath);
    if (!prefsPath) return "missing";
    const read = await readPrefs(prefsPath);
    if (read.state !== "ok") return read.state;
    const { prefs } = read;
    const backupPath = moltenPicksBackupPath(backupDir, dbPath);
    const backup = (await readBackup(backupPath)) ?? { prefsPath, original: {}, written: {} };
    const target = { id: modelId, params: {} };
    let changed = false;
    for (const field of MOLTEN_PICK_FIELDS) {
      const current = getField(prefs, field);
      const id = pickId(current);
      if (same(current, target) || (id && id !== "default" && keep(id))) continue;
      const key = fieldKey(field);
      // A field Nexus already set keeps the value from before the first `on`.
      if (!(key in backup.original)) {
        backup.original[key] = current === ABSENT
          ? { absent: true, parentAbsent: field.length > 1 && getField(prefs, field.slice(0, -1)) === ABSENT }
          : current;
      }
      backup.written[key] = target;
      setField(prefs, field, target);
      changed = true;
    }
    if (!changed) return "unchanged";
    await writePrivateFileAtomic(backupPath, jsonText(backup), { mode: 0o600 });
    await writePrefs(prefsPath, prefs);
    return "set";
  } catch {
    return "failed";
  }
}

/**
 * Put back the picks Nexus replaced, each only while it still holds what
 * Nexus wrote (a pick the user changed since stays). Never throws; on a write
 * failure the backup stays for the next `off`.
 * @param {{ dbPath: string, backupDir: string }} opts
 * @returns {Promise<"restored" | "none" | "failed">}
 */
export async function disableMoltenPicks({ dbPath, backupDir }) {
  try {
    const backupPath = moltenPicksBackupPath(backupDir, dbPath);
    const backup = await readBackup(backupPath);
    if (!backup) return "none";
    const prefsPath = moltenPrefsPath(dbPath);
    const read = prefsPath ? await readPrefs(prefsPath) : { state: "missing" };
    if (read.state === "unreadable") return "failed";
    if (read.state === "ok") {
      let changed = false;
      for (const field of MOLTEN_PICK_FIELDS) {
        const key = fieldKey(field);
        if (!(key in backup.written) || !same(getField(read.prefs, field), backup.written[key])) continue;
        const original = backup.original[key];
        if (original && original.absent === true) removeField(read.prefs, field, { pruneParent: original.parentAbsent === true });
        else setField(read.prefs, field, original);
        changed = true;
      }
      if (changed) await writePrefs(prefsPath, read.prefs);
    }
    await unlink(backupPath).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    return "restored";
  } catch {
    return "failed";
  }
}
