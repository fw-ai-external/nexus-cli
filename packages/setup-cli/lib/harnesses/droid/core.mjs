import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import {
  AUTO_MODEL_ID,
  defaultMainModel,
  NEXUS_AUTO_MODEL_ID,
  dropRetiredModelId,
  fullFireworksResourceId,
  isGemini4NeonModelId,
  normalizeModelId,
  shortFireworksModelRef,
} from "../../fireworks/model-id.mjs";
import { lookupFireworksModelLimits, resolveFireworksModelLabel } from "../../fireworks/model-specs.mjs";
import { prettyModelName } from "../../fireworks/models.mjs";
import { activeAccountResidency, fireworksInferenceUrl, isFireworksInferenceUrl } from "../../fireworks/residency.mjs";
import { ANTHROPIC_BYOK_HEADER, OPENAI_BYOK_HEADER } from "../../firerouter/core.mjs";
import { NEXUS_PROVIDERS_HEADER } from "../../config/auto-providers.mjs";
import { isEnabledFireworksHarness, readGlobalConfig } from "../../config/global-config.mjs";
import { backupRank, prefersBackupCandidate } from "../../harness/backup-rank.mjs";
import { planModelList } from "../../harness/catalog-refresh.mjs";
import { HARNESS } from "../../harness/id.mjs";
import { writeFileAtomic } from "../../io/atomic-write.mjs";
import { writeJson } from "../../io/json.mjs";
import { patchJsoncStringValues } from "../../io/jsonc-patch.mjs";
import { ensurePrivateParent, readPrivateFileIfExists, withValidatedPrivateFile } from "../../io/private-files.mjs";
import { canonicalConfigPath, resolveCanonicalPath } from "../../io/safe-read.mjs";
import { MISSING_FIREWORKS_API_KEY_MESSAGE } from "../../keys/key-type.mjs";
import { FIRECONNECT_TELEMETRY_HEADER_NAMES } from "../../telemetry/request-headers.mjs";
import { printable } from "../../ui.mjs";
import { isRepointableKeyHelper, sameKeyHelper } from "../claude/key-helper.mjs";
import {
  DROID_DATA_RELATIVE_DIR,
  DROID_FIREWORKS_BASE_URL,
  DROID_HOME_RELATIVE_DIR,
  DROID_NEXUS_ID_PREFIX,
  DROID_PROVIDER,
  DROID_SETTINGS_FILENAME,
} from "./constants.mjs";
import {
  DROID_KEY_HELPER_ENV,
  DROID_KEY_HELPER_FAILURE,
  DROID_KEY_HELPER_MOVED_NOTE,
  droidKeyHelperReadsHome,
  isNexusDroidKeyHelper,
  nexusDroidKeyHelperCommand,
} from "./key-helper.mjs";

export {
  DROID_API_KEY_ENV,
  DROID_FIREWORKS_BASE_URL,
  DROID_NEXUS_ID_PREFIX,
  DROID_PROVIDER,
} from "./constants.mjs";

/*
 * The integration. Nexus owns exactly these parts of ~/.factory/settings.json:
 *   customModels[]  the rows whose `id` starts with `custom:nexus/`, one per
 *                   model the account serves, each carrying the key (or
 *                   the `apiKeyHelper` that fetches it, see key-helper.mjs)
 *                   and headers
 *   model           the top-level default, while it names one of those rows
 * `off` drops the rows and puts the previous default back. A file nobody but
 * Nexus has written since the first `on` goes back byte-for-byte; once anyone
 * else has (Droid's `/model`, its settings editor, a hand edit), every later
 * `off` takes back only Nexus's parts.
 */

/** Header names Nexus owns, whatever the last `on` sent. */
const NEXUS_HEADER_NAMES = Object.freeze([
  ...FIRECONNECT_TELEMETRY_HEADER_NAMES,
  ANTHROPIC_BYOK_HEADER,
  OPENAI_BYOK_HEADER,
  NEXUS_PROVIDERS_HEADER,
].map((name) => name.toLowerCase()));

/** Fields `on` sets on each Nexus row; anything else on a row (a user's `reasoningEffort`) is kept. */
const MANAGED_ROW_FIELDS = Object.freeze([
  "id",
  "model",
  "displayName",
  "baseUrl",
  "apiKey",
  "apiKeyHelper",
  "provider",
  "maxOutputTokens",
  "maxContextLimit",
  "noImageSupport",
  "extraHeaders",
]);

/** settings.json can hold API keys while Nexus is on: owner-only, whatever mode it had. */
const KEY_FILE_MODE = 0o600;

/**
 * Mode to write when restoring or stripping Droid's settings.json.
 * On POSIX, atomic replacement creates a new inode under the primary group and
 * drops extended ACLs, so restoring group or world bits could grant access the
 * original file denied. Masking to owner bits preserves owner read-only modes
 * without widening access. On Windows, the saved mode stands so read-only
 * protection is preserved.
 * @param {unknown} mode
 * @returns {number}
 */
function restoredSettingsMode(mode) {
  const saved = Number.isInteger(mode) && mode >= 0 && mode <= 0o777 ? mode : KEY_FILE_MODE;
  return process.platform === "win32" ? saved : saved & 0o700;
}

function asPlainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * @param {string} home
 * @param {string} [settingsPath]
 */
export function droidSettingsPath(home, settingsPath = "") {
  return settingsPath
    ? path.resolve(settingsPath)
    : path.join(home, DROID_HOME_RELATIVE_DIR, DROID_SETTINGS_FILENAME);
}

export function droidDataDir(home, dataDir = "") {
  return dataDir || path.join(home, DROID_DATA_RELATIVE_DIR);
}

export function droidBackupPath(dataDir, settingsPath) {
  const key = sha256(path.resolve(settingsPath)).slice(0, 16);
  return path.join(dataDir, `config-backup.${key}.json`);
}

/**
 * Droid reads settings.json as JSONC: `//` and block comments are allowed.
 * A trailing comma is not (Droid then ignores every custom model), so `on`
 * always writes strict JSON.
 */
function stripJsonComments(input) {
  return input.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m[0] === '"' ? m : ""));
}

/**
 * @param {string} raw
 * @returns {Record<string, unknown>}
 */
export function parseDroidSettings(raw, filePath = "settings.json") {
  const text = stripJsonComments(String(raw ?? "").replace(/^\uFEFF/, "")).trim();
  if (!text) {
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${filePath} isn't valid JSON, so Nexus left it alone. Fix it (Droid can't read it either) and try again.`);
  }
  if (!asPlainObject(parsed)) {
    throw new Error(`${filePath} doesn't hold a JSON object, so Nexus left it alone.`);
  }
  return parsed;
}

function serializeDroidSettings(settings) {
  return `${JSON.stringify(settings, null, 2)}\n`;
}

/**
 * The file Nexus reads and writes for `settingsPath`: the path itself, or the
 * file a symlink there points at, so a settings.json linked from a dotfiles
 * checkout stays linked through `on` and `off`. A link whose target is
 * missing still names that target, so `on` creates it and `off` removes it,
 * leaving the link as it was.
 */
async function settingsTarget(settingsPath) {
  let info;
  try {
    info = await lstat(settingsPath);
  } catch (error) {
    if (error.code === "ENOENT") {
      return path.resolve(settingsPath);
    }
    throw error;
  }
  if (!info.isSymbolicLink()) {
    return path.resolve(settingsPath);
  }
  try {
    return await realpath(settingsPath);
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
    return resolveCanonicalPath(settingsPath);
  }
}

// Far above any real settings.json; a larger file is refused rather than
// read into memory.
const MAX_SETTINGS_BYTES = 8 * 1024 * 1024;

// A backup holds one settings.json of at most MAX_SETTINGS_BYTES, which JSON
// escaping can grow up to sixfold (`\u0000`), plus a few checksums.
export const DROID_MAX_BACKUP_BYTES = 7 * MAX_SETTINGS_BYTES;

/**
 * Read settings.json without ever blocking, through one open handle: the
 * type and size checks apply to the very file read, so a swap between check
 * and read (a named pipe, a larger file) can't slip past them. Anything but
 * a regular file is refused rather than read.
 * @returns {Promise<{ existed: boolean, raw: string, mode?: number }>}
 */
async function readSettingsRaw(settingsPath) {
  const notRegular = () => new Error(`${settingsPath} isn't a regular file, so Nexus left it alone.`);
  const tooLarge = () => new Error(`${settingsPath} is too large to be Droid's settings, so Nexus left it alone.`);
  const flags = fsConstants.O_RDONLY
    | (process.platform === "win32" ? 0 : fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  let handle;
  try {
    handle = await open(settingsPath, flags);
  } catch (error) {
    if (error.code === "ENOENT") {
      return { existed: false, raw: "" };
    }
    if (error.code === "ELOOP") {
      throw notRegular();
    }
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw notRegular();
    }
    if (info.size > MAX_SETTINGS_BYTES) {
      throw tooLarge();
    }
    // One byte past the size it reported: reading that far means the file
    // grew while open, so the bytes read aren't a whole file.
    const buffer = Buffer.alloc(info.size + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > info.size) {
      throw new Error(`${settingsPath} changed while Nexus read it; nothing was changed. Try again.`);
    }
    return { existed: true, raw: buffer.subarray(0, total).toString("utf8"), mode: info.mode & 0o777 };
  } finally {
    await handle.close();
  }
}

/**
 * The settings at `settingsPath`. With `lenient`, for status and other
 * read-only checks, a file that can't be read or parsed reads as empty
 * instead of throwing.
 */
export async function readDroidSettingsIfExists(settingsPath, { lenient = false } = {}) {
  try {
    const { existed, raw } = await readSettingsRaw(await settingsTarget(settingsPath));
    return { existed, raw, settings: existed ? parseDroidSettings(raw, settingsPath) : {} };
  } catch (error) {
    if (lenient) {
      return { existed: false, raw: "", settings: {} };
    }
    throw error;
  }
}

/** @param {unknown} row */
export function isNexusDroidRow(row) {
  const id = asPlainObject(row)?.id;
  return typeof id === "string" && id.startsWith(DROID_NEXUS_ID_PREFIX);
}

/**
 * A Nexus row that still points at Fireworks. Only these get a rotated key
 * or count as holding the key: a row someone re-pointed elsewhere is left
 * alone, so a new key never follows it there.
 */
function isFireworksDroidRow(row) {
  return isNexusDroidRow(row) && isFireworksInferenceUrl(asPlainObject(row).baseUrl, DROID_FIREWORKS_BASE_URL);
}

function customModels(settings) {
  return Array.isArray(settings?.customModels) ? settings.customModels : [];
}

/** The Nexus rows in settings.json, in order. */
export function nexusDroidRows(settings) {
  return customModels(settings).filter(isNexusDroidRow);
}

/**
 * The Fireworks id a Droid row sends on the wire: the full resource name
 * (`accounts/fireworks/models/<slug>`), or a bare gateway model ID.
 * @param {string} model
 */
export function droidModelId(model) {
  const raw = dropRetiredModelId(String(model ?? "").trim());
  if (raw.toLowerCase() === NEXUS_AUTO_MODEL_ID) return AUTO_MODEL_ID;
  if (isGemini4NeonModelId(raw)) return normalizeModelId(raw);
  // A full resource name is kept as given: normalizing shortens it to its
  // slug, and expanding a slug assumes `models/`, which would turn a router
  // the catalog lists (`accounts/<id>/routers/<slug>`) into a model id.
  const id = /^accounts\//i.test(raw) ? fullFireworksResourceId(raw) : fullFireworksResourceId(normalizeModelId(raw));
  return shortFireworksModelRef(id) === AUTO_MODEL_ID ? AUTO_MODEL_ID : id;
}

/**
 * What a Nexus row stores in `model`. Factory has a built-in model named
 * `auto`, and Droid matches a custom row's `model` against its built-ins, so
 * a bare `auto` would make Nexus Auto act as Factory's own Auto. Nexus Auto
 * is sent as `nexus/auto`, which the gateway serves as the same mix.
 * @param {string} wireId
 */
function droidRowModel(wireId) {
  return wireId === AUTO_MODEL_ID ? NEXUS_AUTO_MODEL_ID : wireId;
}

/** A Nexus row's Fireworks id, as `droidModelId` gives it; null when unset. */
export function droidRowWireId(row) {
  const model = typeof row?.model === "string" ? row.model : "";
  if (!model) return null;
  return model.toLowerCase() === NEXUS_AUTO_MODEL_ID || isGemini4NeonModelId(model) ? droidModelId(model) : model;
}

/** The `custom:nexus/<slug>` id Droid's `/model`, `model` default, and `--model` use. */
export function droidRowId(model) {
  return `${DROID_NEXUS_ID_PREFIX}${shortFireworksModelRef(droidModelId(model))}`;
}

function isRouterId(wireId) {
  return /^accounts\/[^/]+\/routers\//i.test(wireId);
}

/**
 * Row ids for a list of wire ids. A model and a router can share a slug; the
 * router keeps the plain `custom:nexus/<slug>` (routers are what Nexus lists
 * under their slug) and the model gets `custom:nexus/models/<slug>`, so both
 * stay in the picker. Ids depend only on each id and the list, never on order.
 * @param {string[]} wireIds
 * @returns {Map<string, string>}
 */
export function droidRowIds(wireIds) {
  const routerSlugs = new Set(wireIds.filter(isRouterId).map((id) => shortFireworksModelRef(id)));
  return new Map(wireIds.map((id) => {
    const slug = shortFireworksModelRef(id);
    const collides = !isRouterId(id) && slug !== id && routerSlugs.has(slug);
    return [id, `${DROID_NEXUS_ID_PREFIX}${collides ? `models/${slug}` : slug}`];
  }));
}

/**
 * `computed` with each resource keeping the row id it already has, unless
 * another resource in the list now gets that id. A saved `--model
 * custom:nexus/...` then keeps naming the same resource across catalog
 * changes wherever it can.
 * @param {Map<string, string>} computed wire id -> row id
 * @param {Map<string, Record<string, unknown>>} existing wire id -> current row
 */
function keepRowIds(computed, existing) {
  const owner = new Map([...computed].map(([wire, id]) => [id, wire]));
  const kept = new Map(computed);
  for (const [wire] of computed) {
    const prior = existing.get(wire)?.id;
    if (typeof prior !== "string" || prior === kept.get(wire)) {
      continue;
    }
    const holder = owner.get(prior);
    if (holder === undefined) {
      owner.delete(kept.get(wire));
      owner.set(prior, wire);
      kept.set(wire, prior);
    }
  }
  return kept;
}

function droidDisplayName(model) {
  return resolveFireworksModelLabel(model) ?? prettyModelName(model);
}

/**
 * A Nexus `customModels` row for `model`, keeping fields the user added to
 * an existing row. With `apiKeyHelper` the row names that command instead
 * of carrying the key.
 */
export function buildDroidRow(model, { apiKey, apiKeyHelper = "", headers = {}, existing = {}, id = droidRowId(model) }) {
  const limits = lookupFireworksModelLimits(model);
  const kept = Object.fromEntries(
    Object.entries(asPlainObject(existing) ?? {}).filter(([field]) => !MANAGED_ROW_FIELDS.includes(field)),
  );
  return {
    id,
    model: droidRowModel(model),
    displayName: droidDisplayName(model),
    baseUrl: fireworksInferenceUrl(DROID_FIREWORKS_BASE_URL, activeAccountResidency(HARNESS.FACTORY)),
    ...(apiKeyHelper ? { apiKeyHelper } : { apiKey }),
    provider: DROID_PROVIDER,
    maxOutputTokens: limits.maxTokens,
    maxContextLimit: limits.contextWindow,
    noImageSupport: !limits.vision,
    ...(Object.keys(headers).length ? { extraHeaders: { ...headers } } : {}),
    ...kept,
  };
}

/** The selected Nexus model's wire id, when the default names a Nexus row. */
export function droidCurrentModelId(settings) {
  const selected = typeof settings?.model === "string" ? settings.model : "";
  if (!selected.startsWith(DROID_NEXUS_ID_PREFIX)) {
    return null;
  }
  const row = nexusDroidRows(settings).find((entry) => entry.id === selected);
  return droidRowWireId(row);
}

// A missing `custom:nexus/...` selection returns null so status never borrows
// another Nexus row's auth; a non-Nexus/built-in default intentionally falls
// back to rows[0] so Fireworks picker rows still report their auth state.
export function droidSelectedFireworksRow(settings) {
  const rows = customModels(settings).filter(isFireworksDroidRow);
  const selected = typeof settings?.model === "string" ? settings.model : "";
  if (selected.startsWith(DROID_NEXUS_ID_PREFIX)) {
    return rows.find((entry) => entry.id === selected) ?? null;
  }
  return rows[0] ?? null;
}

/** The key on the Nexus rows that point at Fireworks (they all carry the same one). */
export function droidStoredKey(settings) {
  const key = customModels(settings)
    .filter(isFireworksDroidRow)
    .map((row) => row.apiKey)
    .find((value) => typeof value === "string" && value.trim());
  return key ? key.trim() : "";
}

function hasKeyHelper(row) {
  return typeof row?.apiKeyHelper === "string" && row.apiKeyHelper.trim() !== "";
}

/** Whether `row` fetches its key with Nexus's apiKeyHelper (and so carries none). */
function usesNexusKeyHelper(row) {
  return typeof row?.apiKeyHelper === "string" && isNexusDroidKeyHelper(row.apiKeyHelper);
}

export function droidHasKeyHelper(settings) {
  const rows = customModels(settings).filter(isFireworksDroidRow);
  return rows.length > 0 && rows.every(hasKeyHelper);
}

/**
 * Nexus's apiKeyHelper command on the Fireworks-bound Nexus rows, when every
 * one of them fetches the key with it; "" otherwise.
 */
export function droidKeyHelperCommand(settings) {
  const rows = customModels(settings).filter(isFireworksDroidRow);
  return rows.length > 0 && rows.every(usesNexusKeyHelper) ? rows[0].apiKeyHelper : "";
}

/** The headers on the first Fireworks-bound Nexus row, for re-reading saved provider keys. */
export function droidStoredHeaders(settings) {
  const headers = asPlainObject(customModels(settings).find(isFireworksDroidRow)?.extraHeaders) ?? {};
  return Object.fromEntries(Object.entries(headers).filter(([, value]) => typeof value === "string"));
}

export function droidRoutedByNexus(settings) {
  return nexusDroidRows(settings).length > 0;
}

function withoutNexusHeaders(headers, extraNames = []) {
  const owned = new Set([...NEXUS_HEADER_NAMES, ...extraNames.map((name) => name.toLowerCase())]);
  return Object.fromEntries(Object.entries(headers ?? {}).filter(([name]) => !owned.has(name.toLowerCase())));
}

/**
 * The catalog's own id for a bare `--model <slug>`, so `--model
 * <router-slug>` selects the router the catalog serves rather than a
 * `models/` id built from the slug. A full `accounts/...` id, as typed or as
 * already stored in a row, names one resource and is never swapped for
 * another that shares its slug.
 */
function catalogIdFor(requested, wireId, catalogIds) {
  if (catalogIds.includes(wireId) || /^accounts\//i.test(requested)) {
    return wireId;
  }
  const slug = shortFireworksModelRef(wireId);
  return catalogIds.find((id) => shortFireworksModelRef(id) === slug) ?? wireId;
}

/**
 * The wire ids `on` writes rows for: the account's catalog as every picker
 * harness lists it, reconciled through the shared list policy
 * (lib/harness/catalog-refresh.mjs), with the selected model always present.
 */
function droidModelList({ currentIds, catalogModelIds, catalogAvailable, selectedId }) {
  return planModelList({
    currentIds,
    freshIds: catalogModelIds.map(droidModelId).filter(Boolean),
    catalogAvailable,
    freshInstall: currentIds.length === 0,
    selectedId,
    keepUnserved: (id) => isGemini4NeonModelId(id),
  });
}

/**
 * Replace the Nexus rows in `settings` with one per `modelIds` entry and
 * point the default at `modelId`. User rows keep their place; Nexus rows go
 * where the first one was (or at the end). Headers a user added to a Nexus
 * row are kept; Nexus's own are replaced.
 */
function patchDroidSettings(settings, { modelId, modelIds, apiKey, apiKeyHelper = "", headers = {}, previousHeaderNames = [] }) {
  const rows = customModels(settings);
  // Rows are matched by the Fireworks resource they name, not their id: an
  // id can move (a same-slug router joins the catalog), and the user's
  // fields and headers stay with the resource.
  const existing = new Map(nexusDroidRows(settings)
    .filter((row) => droidRowWireId(row) !== null)
    .map((row) => [droidRowWireId(row), row]));
  // A new row takes the user headers the first Nexus row carries.
  const sharedUserHeaders = withoutNexusHeaders(droidStoredHeaders(settings), previousHeaderNames);
  const userHeadersOf = (id, row) => {
    if (!row) return sharedUserHeaders;
    if (isGemini4NeonModelId(id) && !isFireworksDroidRow(row)) return {};
    return withoutNexusHeaders(asPlainObject(row.extraHeaders) ?? {}, previousHeaderNames);
  };
  const wanted = [...new Set([...modelIds, modelId])];
  const rowIds = keepRowIds(droidRowIds(wanted), existing);
  const nexusRows = [...new Set(modelIds)].map((id) => buildDroidRow(id, {
    id: rowIds.get(id),
    apiKey,
    apiKeyHelper,
    headers: { ...userHeadersOf(id, existing.get(id)), ...headers },
    existing: existing.get(id),
  }));
  const firstNexus = rows.findIndex(isNexusDroidRow);
  const userRows = rows.filter((row) => !isNexusDroidRow(row));
  const at = firstNexus === -1 ? userRows.length : rows.slice(0, firstNexus).filter((row) => !isNexusDroidRow(row)).length;
  return {
    ...settings,
    model: rowIds.get(modelId),
    customModels: [...userRows.slice(0, at), ...nexusRows, ...userRows.slice(at)],
  };
}

/**
 * Undo `on` in a settings file Droid (or the user) has changed since: drop
 * the Nexus rows and, while the default still names one, put the previous
 * default back.
 */
function stripDroidSettings(settings, { hadModel = false, previousModel } = {}) {
  const next = { ...settings };
  const rows = customModels(settings).filter((row) => !isNexusDroidRow(row));
  if (Array.isArray(settings.customModels)) {
    if (rows.length) {
      next.customModels = rows;
    } else {
      delete next.customModels;
    }
  }
  if (typeof next.model === "string" && next.model.startsWith(DROID_NEXUS_ID_PREFIX)) {
    if (hadModel && !(typeof previousModel === "string" && previousModel.startsWith(DROID_NEXUS_ID_PREFIX))) {
      next.model = previousModel;
    } else {
      delete next.model;
    }
  }
  return next;
}

async function unlinkIfExists(filePath) {
  try {
    await unlink(filePath);
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }
}

// The backup holds the user's original settings.json, which can carry their
// other providers' keys: keep it private from creation.
async function writeBackup(backupPath, backup) {
  ensurePrivateParent(backupPath);
  await writeJson(backupPath, backup, { mode: 0o600 });
}

/**
 * The backup for `settingsPath`, or {} when there is none. One that exists
 * but can't be trusted (not a regular file, another user's, writable by
 * others) or read is an error, not an empty backup: `off` must not drop the
 * original default it holds, and `on` must not overwrite it.
 */
async function readBackup(dataDir, settingsPath) {
  if (!dataDir) {
    return {};
  }
  const backupPath = droidBackupPath(dataDir, settingsPath);
  const unusable = () => new Error(
    `Nexus's backup of ${settingsPath} at ${backupPath} can't be used, so nothing was changed. `
    + "Move it aside to continue without it (`off` then removes only the Nexus models).",
  );
  // Opened once without following links, then checked on that handle
  // (regular, the user's own, not writable by others, one link), so it
  // can't be swapped between the check and the read.
  let raw;
  try {
    raw = readPrivateFileIfExists(backupPath, { root: path.resolve(dataDir), maxBytes: DROID_MAX_BACKUP_BYTES });
  } catch {
    throw unusable();
  }
  if (raw === null) {
    return {};
  }
  try {
    const backup = asPlainObject(JSON.parse(raw));
    if (!backup) {
      throw unusable();
    }
    return backup;
  } catch {
    throw unusable();
  }
}

/**
 * Refuse to touch settings through a symlink that now points somewhere other
 * than the file `on` edited: the backup belongs to that file, which still
 * holds the Nexus rows.
 */
function assertSameTarget(backup, target, settingsPath) {
  if (typeof backup.target === "string" && backup.target !== target) {
    throw new Error(
      `${settingsPath} now points at ${target}, but Nexus connected ${backup.target}. `
      + `Point it back at ${backup.target} and run this again; Nexus kept its backup.`,
    );
  }
}

/** Checksums of files Nexus wrote that `off` may still restore over. */
function writtenSums(backup) {
  const { written } = backup;
  if (Array.isArray(written)) {
    return written.filter((sum) => typeof sum === "string");
  }
  return typeof written === "string" ? [written] : [];
}

/**
 * Write `raw` to settings.json, keeping the backup's record of what Nexus
 * wrote in step. `current` is what the file held before this write. If it
 * isn't something Nexus wrote, someone else edited the file since, and the
 * backup is marked `edited` for good: exact restore would discard their
 * edit. The checksum about to be written is recorded first, so a run that
 * stops between the two writes still leaves `off` able to recognize either
 * file.
 */
async function writeTracked({ dataDir, settingsPath, target, raw, current, backup: base }) {
  assertSameTarget(base, target, settingsPath);
  const backupPath = droidBackupPath(dataDir, settingsPath);
  const tracked = base.configPath !== undefined;
  const edited = tracked && (base.edited === true
    || (current.existed && !writtenSums(base).includes(sha256(current.raw))));
  const next = tracked ? { ...base, edited } : base;
  if (tracked) {
    await writeBackup(backupPath, { ...next, written: [...new Set([...writtenSums(base), sha256(raw)])] });
  }
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await writeFileAtomic(target, raw, { mode: KEY_FILE_MODE });
  if (tracked) {
    await writeBackup(backupPath, { ...next, written: [sha256(raw)] });
  }
}

/**
 * @param {{
 *   settingsPath: string,
 *   dataDir: string,
 *   effectiveApiKey: string,
 *   apiKeyHelper?: string,
 *   modelId?: string,
 *   headers?: Record<string, string>,
 *   catalogModelIds?: string[],
 *   catalogAvailable?: boolean,
 *   carriedBackup?: object | null,
 * }} args
 */
export async function enableDroidFireworks({
  settingsPath,
  dataDir,
  effectiveApiKey: effectiveApiKeyInput = "",
  apiKeyHelper = "",
  modelId = "",
  headers = {},
  catalogModelIds = [],
  catalogAvailable = catalogModelIds.length > 0,
  carriedBackup = null,
}) {
  const effectiveApiKey = effectiveApiKeyInput.trim();
  if (!effectiveApiKey) {
    throw new Error(MISSING_FIREWORKS_API_KEY_MESSAGE);
  }
  const target = await settingsTarget(settingsPath);
  const snapshot = await readSettingsRaw(target);
  // Parse before writing anything: a file Droid can't read either is left alone.
  const current = snapshot.existed ? parseDroidSettings(snapshot.raw, settingsPath) : {};

  const catalogIds = catalogModelIds.map(droidModelId).filter(Boolean);
  // A re-`on` keeps the Nexus model already selected, as stored; only a
  // requested or default model is matched to the catalog by slug.
  const kept = modelId ? null : droidCurrentModelId(current);
  const requested = modelId || defaultMainModel();
  const storedModel = kept ?? catalogIdFor(requested, droidModelId(requested), catalogIds);

  const existingBackup = await readBackup(dataDir, settingsPath);
  if (existingBackup.configPath !== undefined && existingBackup.configPath !== path.resolve(settingsPath)) {
    throw new Error(`Backup at ${droidBackupPath(dataDir, settingsPath)} was taken for ${existingBackup.configPath}, not ${settingsPath}.`);
  }
  assertSameTarget(existingBackup, target, settingsPath);
  // Snapshot once, before the first edit. A file already routed by Nexus
  // with no backup (deleted data dir) has no original left to capture.
  const hasExistingRestoreData = existingBackup.snapshot !== undefined
    || (existingBackup.hadModel === true && existingBackup.previousModel !== undefined);
  const carried = !hasExistingRestoreData && !snapshot.existed ? asPlainObject(carriedBackup) : null;
  const targetKey = carried ? await canonicalConfigPath(target) : "";
  const carriedTargetKey = carried && typeof carried.configPath === "string"
    ? await canonicalConfigPath(typeof carried.target === "string" ? carried.target : carried.configPath)
    : "";
  const validCarried = carried
    && typeof carried.configPath === "string"
    && carriedTargetKey !== ""
    && carriedTargetKey === targetKey
    && (carried.snapshot !== undefined || (carried.hadModel === true && carried.previousModel !== undefined))
    ? carried
    : null;
  const takeSnapshot = !hasExistingRestoreData && !validCarried && !droidRoutedByNexus(current);

  const modelIds = droidModelList({
    currentIds: nexusDroidRows(current).map(droidRowWireId).filter((id) => id !== null),
    catalogModelIds: catalogIds,
    catalogAvailable,
    selectedId: storedModel,
  });
  const next = patchDroidSettings(current, {
    modelId: storedModel,
    modelIds,
    apiKey: effectiveApiKey,
    apiKeyHelper,
    headers,
    previousHeaderNames: existingBackup.managedHeaderNames ?? [],
  });
  const nextRaw = serializeDroidSettings(next);

  const carriedFields = validCarried
    ? {
      ...(validCarried.snapshot !== undefined ? { snapshot: validCarried.snapshot } : {}),
      ...(Object.hasOwn(validCarried, "hadModel") ? { hadModel: validCarried.hadModel } : {}),
      ...(Object.hasOwn(validCarried, "previousModel") ? { previousModel: validCarried.previousModel } : {}),
      written: [],
      edited: validCarried.edited === true,
    }
    : {};
  const backup = {
    ...existingBackup,
    configPath: path.resolve(settingsPath),
    target,
    ...(takeSnapshot
      ? {
        snapshot,
        hadModel: Object.hasOwn(current, "model"),
        previousModel: current.model,
        written: [],
        edited: false,
      }
      : carriedFields),
    managedHeaderNames: Object.keys(headers),
  };
  await writeTracked({
    dataDir,
    settingsPath,
    target,
    raw: nextRaw,
    // The first `on` writes over the user's own file: that's no edit.
    current: takeSnapshot ? { existed: false, raw: "" } : snapshot,
    backup,
  });

  return {
    model: storedModel,
    modelsAdded: modelIds,
    authMode: apiKeyHelper ? "helper" : "literal",
    apiKeyMode: apiKeyHelper ? "helper" : "literal",
  };
}

/**
 * @param {{ settingsPath: string, dataDir: string, recreatedBackup?: object }} args
 * @returns {Promise<"restored" | "stripped" | "unchanged">}
 */
export async function disableDroidFireworks({ settingsPath, dataDir, recreatedBackup }) {
  const backupPath = droidBackupPath(dataDir, settingsPath);
  const backup = await readBackup(dataDir, settingsPath);
  const hasBackup = backup.configPath !== undefined;
  if (hasBackup && backup.configPath !== path.resolve(settingsPath)) {
    throw new Error(`Backup at ${backupPath} was taken for ${backup.configPath}, not ${settingsPath}; refusing to restore.`);
  }
  const target = await settingsTarget(settingsPath);
  assertSameTarget(backup, target, settingsPath);
  const now = await readSettingsRaw(target);
  const snapshot = asPlainObject(backup.snapshot);

  const restoreSnapshot = async () => {
    if (snapshot.existed) {
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await writeFileAtomic(target, snapshot.raw, { mode: restoredSettingsMode(snapshot.mode) });
    } else {
      await unlinkIfExists(target);
    }
  };

  const hash = now.existed ? sha256(now.raw) : null;
  const clean = now.existed && (
    (backup.edited !== true && writtenSums(backup).includes(hash))
    || (recreatedBackup && recreatedBackup.edited !== true && writtenSums(recreatedBackup).includes(hash))
  );
  if (recreatedBackup && (!snapshot?.existed || (now.existed && !clean))) {
    throw new Error("Factory backups disagree and the config changed. Nexus kept all backups. Review the config before retrying.");
  }
  if (snapshot && clean) {
    await restoreSnapshot();
    await unlinkIfExists(backupPath);
    return "restored";
  }
  if (!now.existed) {
    // Deleted while connected: the original is the only settings left.
    if (snapshot?.existed) {
      await restoreSnapshot();
    }
    await unlinkIfExists(backupPath);
    return hasBackup ? "restored" : "unchanged";
  }

  // Changed since `on` (Droid's `/model`, its settings editor, a hand edit):
  // keep those changes and take back only what Nexus set.
  const settings = parseDroidSettings(now.raw, settingsPath);
  if (!droidRoutedByNexus(settings) && !String(settings.model ?? "").startsWith(DROID_NEXUS_ID_PREFIX)) {
    await unlinkIfExists(backupPath);
    return "unchanged";
  }
  const next = stripDroidSettings(settings, { hadModel: backup.hadModel === true, previousModel: backup.previousModel });
  if (Object.keys(next).length === 0 && snapshot && !snapshot.existed) {
    await unlinkIfExists(target);
  } else {
    // Keep owner permissions only on POSIX so atomic replacement never widens access.
    await writeFileAtomic(target, serializeDroidSettings(next), { mode: restoredSettingsMode(now.mode) });
  }
  await unlinkIfExists(backupPath);
  return "stripped";
}

/**
 * Rewrite the key on the Fireworks-bound Nexus rows after `nexus login`
 * stores a new one. Rows that fetch it with Nexus's apiKeyHelper already
 * get the new key and are left as they are.
 * @param {{ settingsPath: string, dataDir?: string, fireworksKey: string }} args
 * @returns {Promise<boolean>}
 */
export async function refreshDroidGatewayKey({ settingsPath, dataDir = "", fireworksKey }) {
  const key = fireworksKey?.trim();
  if (!key) {
    return false;
  }
  const target = await settingsTarget(settingsPath);
  const current = await readSettingsRaw(target);
  if (!current.existed) {
    return false;
  }
  const settings = parseDroidSettings(current.raw, settingsPath);
  const literal = (row) => isFireworksDroidRow(row) && !usesNexusKeyHelper(row);
  const rows = customModels(settings).filter(literal);
  if (rows.length === 0 || rows.every((row) => row.apiKey === key)) {
    return false;
  }
  const next = {
    ...settings,
    customModels: customModels(settings).map((row) => (literal(row) ? { ...row, apiKey: key } : row)),
  };
  await writeTracked({
    dataDir,
    settingsPath,
    target,
    raw: serializeDroidSettings(next),
    current,
    backup: await readBackup(dataDir, settingsPath),
  });
  return true;
}

/**
 * Whether every Fireworks-bound Nexus row at `settingsPath` already holds
 * `fireworksKey`, or fetches `home`'s stored key with Nexus's apiKeyHelper
 * (one that reads another home's key store, or can't run, doesn't count).
 * Never throws.
 * @param {string} settingsPath
 * @param {string} fireworksKey
 * @param {{ home?: string }} [options]
 */
export async function droidHoldsKey(settingsPath, fireworksKey, { home = "" } = {}) {
  const { settings } = await readDroidSettingsIfExists(settingsPath, { lenient: true });
  const rows = customModels(settings).filter(isFireworksDroidRow);
  return Boolean(fireworksKey) && rows.length > 0
    && rows.every((row) => (usesNexusKeyHelper(row) ? droidKeyHelperReadsHome(row.apiKeyHelper, home) : row.apiKey === fireworksKey));
}

/**
 * Drop the named provider-key headers from the Nexus rows' `extraHeaders`,
 * keeping every other header. False when none was present.
 * @param {{ settingsPath: string, dataDir?: string, headerNames: string[] }} args
 */
export async function removeDroidSavedProviderKeys({ settingsPath, dataDir = "", headerNames }) {
  const target = await settingsTarget(settingsPath);
  const current = await readSettingsRaw(target);
  if (!current.existed) {
    return false;
  }
  const settings = parseDroidSettings(current.raw, settingsPath);
  const drop = new Set(headerNames.map((name) => name.toLowerCase()));
  let changed = false;
  const rows = customModels(settings).map((row) => {
    const headers = isNexusDroidRow(row) ? asPlainObject(row.extraHeaders) : null;
    if (!headers) {
      return row;
    }
    const kept = Object.fromEntries(Object.entries(headers).filter(([name]) => !drop.has(name.toLowerCase())));
    if (Object.keys(kept).length === Object.keys(headers).length) {
      return row;
    }
    changed = true;
    const { extraHeaders: _dropped, ...rest } = row;
    return Object.keys(kept).length ? { ...rest, extraHeaders: kept } : rest;
  });
  if (!changed) {
    return false;
  }
  await writeTracked({
    dataDir,
    settingsPath,
    target,
    raw: serializeDroidSettings({ ...settings, customModels: rows }),
    current,
    backup: await readBackup(dataDir, settingsPath),
  });
  return true;
}

export async function droidHasBackup({ settingsPath, dataDir }) {
  try {
    return (await readBackup(dataDir, settingsPath)).configPath !== undefined;
  } catch {
    return true;
  }
}

async function classifyDroidBackup(backup, { settingsPath, target }) {
  if (backup.configPath === undefined) return "none";
  if (backup.configPath !== path.resolve(settingsPath)) return "unusable";
  const snapshot = asPlainObject(backup.snapshot);
  const hasRestoreData = Boolean(
    snapshot || (backup.hadModel === true && backup.previousModel !== undefined),
  );
  try {
    const resolvedTarget = target ?? await settingsTarget(settingsPath);
    if (typeof backup.target === "string" && backup.target !== resolvedTarget) return "unusable";
    if (snapshot && backup.edited !== true) {
      const now = await readSettingsRaw(resolvedTarget);
      if (now.existed && writtenSums(backup).includes(sha256(now.raw))) {
        return "exact";
      }
    }
  } catch {
    // Config unreadable; the backup itself is verified for this path.
  }
  return hasRestoreData ? "snapshot" : "matching";
}

export async function readDroidBackup({ settingsPath, dataDir }) {
  const backup = await readBackup(dataDir, settingsPath);
  return backup.configPath === path.resolve(settingsPath) ? backup : null;
}

export async function inspectDroidBackup({ settingsPath, dataDir }) {
  let backup;
  try {
    backup = await readBackup(dataDir, settingsPath);
  } catch {
    return "unusable";
  }
  return classifyDroidBackup(backup, { settingsPath });
}

export async function retireDroidBackup({ settingsPath, dataDir }) {
  if (!dataDir || !settingsPath) return false;
  const resolvedSettingsPath = path.resolve(settingsPath);
  const backupPath = droidBackupPath(dataDir, resolvedSettingsPath);
  try {
    const target = await settingsTarget(resolvedSettingsPath);
    return await withValidatedPrivateFile(backupPath, async ({ entryPath, content }) => {
      let backup;
      try {
        backup = asPlainObject(JSON.parse(content));
      } catch {
        return false;
      }
      if (!backup || backup.configPath !== resolvedSettingsPath) {
        return false;
      }
      if (backup.target !== undefined && (typeof backup.target !== "string" || backup.target !== target)) {
        return false;
      }
      await unlinkIfExists(entryPath);
      return true;
    }, { root: path.resolve(dataDir), maxBytes: DROID_MAX_BACKUP_BYTES });
  } catch {
    return false;
  }
}

function droidRowNeedsRepoint(row, resolvedHome, currentCommand, nodeExists) {
  return isFireworksDroidRow(row)
    && isRepointableKeyHelper(row.apiKeyHelper, currentCommand, resolvedHome)
    && !sameKeyHelper(row.apiKeyHelper, currentCommand, nodeExists ? { nodeExists } : undefined);
}

async function settingsFileIdentity(target) {
  const canonical = await realpath(target).catch(() => target);
  return `path:${process.platform === "win32" ? canonical.toLowerCase() : canonical}`;
}

async function droidSettingsNeedsRepoint({ settingsPath, home, currentCommand, nodeExists }) {
  const resolvedHome = path.resolve(home);
  const target = await settingsTarget(settingsPath);
  const current = await readSettingsRaw(target);
  if (!current.existed) return false;
  const settings = parseDroidSettings(current.raw, settingsPath);
  return customModels(settings).some((row) => droidRowNeedsRepoint(row, resolvedHome, currentCommand, nodeExists));
}

function droidKeyHelperFailureNote(overrides = {}, formatRepair = (cmd) => `\`${cmd}\``, { missingBackup = false } = {}) {
  const command = formatRepair("nexus factory on", overrides, { suggestDataDirIfMissing: missingBackup });
  if (command === "`nexus factory on`") return DROID_KEY_HELPER_FAILURE;
  return `Couldn't update Factory Droid's Fireworks key lookup. Run ${command}.`;
}

export async function repointDroidKeyHelper({
  settingsPath,
  dataDir = "",
  home,
  currentCommand,
  nodeExists,
  onFallback,
  patchJsonc = patchJsoncStringValues,
}) {
  if (!home || !currentCommand) return false;
  const resolvedHome = path.resolve(home);
  const target = await settingsTarget(settingsPath);
  const current = await readSettingsRaw(target);
  if (!current.existed) return false;
  const settings = parseDroidSettings(current.raw, settingsPath);
  const needsRepoint = (row) => droidRowNeedsRepoint(row, resolvedHome, currentCommand, nodeExists);
  const rows = customModels(settings);
  if (!rows.some(needsRepoint)) return false;
  // Require a matching backup so upgrade never invalidates an untracked --data-dir snapshot.
  const backup = await readBackup(dataDir, settingsPath);
  if (backup.configPath !== path.resolve(settingsPath)) return false;
  const replacements = [];
  for (let i = 0; i < rows.length; i += 1) {
    if (needsRepoint(rows[i])) {
      replacements.push({ path: ["customModels", i, "apiKeyHelper"], value: currentCommand });
    }
  }
  const patchedRaw = patchJsonc(current.raw, replacements);
  const nextRaw = patchedRaw
    ?? serializeDroidSettings({
      ...settings,
      customModels: rows.map((row) => (needsRepoint(row) ? { ...row, apiKeyHelper: currentCommand } : row)),
    });
  if (Buffer.byteLength(nextRaw) > MAX_SETTINGS_BYTES) {
    throw new Error(`${settingsPath} would grow past ${MAX_SETTINGS_BYTES / (1024 * 1024)} MiB, so Nexus left it alone.`);
  }
  await writeTracked({ dataDir, settingsPath, target, raw: nextRaw, current, backup });
  if (patchedRaw === null) {
    onFallback?.(settingsPath);
  }
  return true;
}

/**
 * Surgical upgrade repoint for Factory Droid's apiKeyHelper: keychain-free,
 * network-free, zero stdout, never probes `droid --version` (which under
 * minimal upgrade PATH would fall back to plaintext apiKey), and preserves
 * backup checksums for exact `off`. Never throws.
 */
export async function reapplyDroidKeyHelperOnUpgrade(
  home,
  { command = nexusDroidKeyHelperCommand, nodeExists, env = process.env, patchJsonc = patchJsoncStringValues } = {},
) {
  if (!home || env.NEXUS_TEST === "1" || env[DROID_KEY_HELPER_ENV] === "0") return [];
  let current = "";
  try {
    current = command(home) || "";
  } catch {
    return [];
  }
  if (!current) return [];
  try {
    const { harnesses = {} } = await readGlobalConfig(home).catch(() => ({ harnesses: {} }));
    // Loaded dynamically to avoid static cycles with lib/keys/sync.mjs and lib/harness/context.mjs.
    const [{ harnessCustomConfigs }, { formatHarnessRepairCommand }] = await Promise.all([
      import("../../keys/sync.mjs"),
      import("../../harness/context.mjs"),
    ]);
    const defaultEnabled = isEnabledFireworksHarness(harnesses, HARNESS.FACTORY);
    const defaultTarget = {
      settingsPath: droidSettingsPath(home, ""),
      dataDir: droidDataDir(home, ""),
      overrides: {},
    };
    const rawCandidates = [];
    for (const { overrides } of await harnessCustomConfigs(home, harnesses, { harnessId: HARNESS.FACTORY })) {
      rawCandidates.push({
        settingsPath: droidSettingsPath(home, overrides.configPath || ""),
        dataDir: droidDataDir(home, overrides.dataDir || ""),
        overrides,
      });
    }
    if (defaultEnabled || await droidHasBackup(defaultTarget)) {
      rawCandidates.push(defaultTarget);
    }
    const seen = new Set();
    const candidates = [];
    for (const candidate of rawCandidates) {
      const key = `${path.resolve(candidate.settingsPath)}\0${path.resolve(candidate.dataDir)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push(candidate);
    }

    const trackedByFile = new Map();
    const untracked = [];
    const reportedUntracked = new Set();
    const failureNotes = new Set();
    const recordFailure = (overrides, options) => {
      failureNotes.add(droidKeyHelperFailureNote(overrides, formatHarnessRepairCommand, options));
    };

    // Resolve file identities and backup ranks before any atomic write can rotate inodes or checksums.
    for (const candidate of candidates) {
      let fileId = "";
      try {
        const target = await settingsTarget(candidate.settingsPath);
        fileId = await settingsFileIdentity(target);
        const backup = await readBackup(candidate.dataDir, candidate.settingsPath);
        const matchesConfig = backup.configPath === path.resolve(candidate.settingsPath);
        const matchesTarget = typeof backup.target !== "string" || backup.target === target;
        if (matchesConfig) {
          const rank = backupRank(await classifyDroidBackup(backup, {
            settingsPath: candidate.settingsPath,
            target,
          }));
          let group = trackedByFile.get(fileId);
          if (!group) {
            group = [];
            trackedByFile.set(fileId, group);
          }
          group.push({ ...candidate, fileId, matchesTarget, rank });
        } else {
          untracked.push({ ...candidate, fileId });
        }
      } catch {
        if (fileId) reportedUntracked.add(fileId);
        recordFailure(candidate.overrides);
      }
    }

    const trackedFileIds = new Set();
    const fallbackNotes = new Set();
    let updated = false;
    for (const group of trackedByFile.values()) {
      let best = group[0];
      for (let i = 1; i < group.length; i += 1) {
        if (prefersBackupCandidate(group[i], best)) {
          best = group[i];
        }
      }
      if (best.matchesTarget) {
        trackedFileIds.add(best.fileId);
      }
      try {
        if (await repointDroidKeyHelper({
          settingsPath: best.settingsPath,
          dataDir: best.dataDir,
          home,
          currentCommand: current,
          nodeExists,
          patchJsonc,
          onFallback: (file) => {
            fallbackNotes.add(
              `Reformatted ${printable(file)} as standard JSON while updating Factory Droid's Fireworks key lookup `
              + "(JSONC comments couldn't be patched in place).",
            );
          },
        })) {
          updated = true;
        }
      } catch {
        recordFailure(best.overrides);
      }
    }

    for (const candidate of untracked) {
      if (trackedFileIds.has(candidate.fileId) || reportedUntracked.has(candidate.fileId)) {
        continue;
      }
      try {
        if (await droidSettingsNeedsRepoint({
          settingsPath: candidate.settingsPath,
          home,
          currentCommand: current,
          nodeExists,
        })) {
          reportedUntracked.add(candidate.fileId);
          recordFailure(candidate.overrides, { missingBackup: true });
        }
      } catch {
        reportedUntracked.add(candidate.fileId);
        recordFailure(candidate.overrides);
      }
    }

    const notes = [];
    if (updated) notes.push(DROID_KEY_HELPER_MOVED_NOTE);
    for (const note of fallbackNotes) notes.push(note);
    for (const note of failureNotes) notes.push(note);
    return notes;
  } catch {
    return [DROID_KEY_HELPER_FAILURE];
  }
}
