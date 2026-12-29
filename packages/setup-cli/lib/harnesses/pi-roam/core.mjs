import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import {
  defaultMainModel,
  dropRetiredModelId,
  fullFireworksResourceId,
  isGemini4NeonModelId,
  shortFireworksModelRef,
} from "../../fireworks/model-id.mjs";
import { resolveManagedDisplayName } from "../../fireworks/model-display.mjs";
import { fireworksInferenceUrl, isFireworksInferenceUrl } from "../../fireworks/residency.mjs";
import { xdgConfigHomeForRealHome } from "../../io/xdg-config-home.mjs";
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
import { buildPiCustomFireworksModelEntry } from "../pi/core.mjs";
import {
  PI_ROAM_API,
  PI_ROAM_CONFIG_RELATIVE_DIR,
  PI_ROAM_DATA_RELATIVE_DIR,
  PI_ROAM_FIREWORKS_BASE_URL,
  PI_ROAM_MODELS_FILENAME,
  PI_ROAM_PROVIDER_ID,
  PI_ROAM_PROVIDER_NAME,
} from "./constants.mjs";
import {
  PI_ROAM_KEY_COMMAND_FAILURE,
  PI_ROAM_KEY_COMMAND_MOVED_NOTE,
  PI_ROAM_KEY_HELPER_ENV,
  nexusPiRoamKeyCommand,
  piRoamApiKeyFromCommand,
  piRoamKeyCommand,
  piRoamKeyCommandReadsHome,
} from "./key-helper.mjs";

/*
 * The integration. Nexus owns one entry of Pi Roam's models.json:
 *   providers["fireworks-nexus"]  a compatible endpoint at Fireworks with one
 *                                 model per model the account serves, and the
 *                                 key command (see key-helper.mjs) or the key
 * Roam reads the file live, so no restart is needed. Its sessions' models are
 * chosen in the app; Nexus never touches Roam's own store. `off` drops the
 * entry. A file nobody but Nexus has written since the first `on` goes back
 * byte-for-byte; once anyone else has, `off` takes back only the entry.
 */

/** Header names Nexus owns on the entry, whatever the last `on` sent. */
const NEXUS_HEADER_NAMES = Object.freeze([
  ...FIRECONNECT_TELEMETRY_HEADER_NAMES,
  NEXUS_PROVIDERS_HEADER,
].map((name) => name.toLowerCase()));

/** Fields `on` sets on the entry; any other (a hand-added `modelOverrides`) is kept. */
const MANAGED_FIELDS = Object.freeze(["name", "baseUrl", "api", "apiKey", "headers", "models"]);

/** models.json can hold the key while Nexus is on: owner-only, whatever mode it had. */
const KEY_FILE_MODE = 0o600;

/** Far above any real models.json; a larger file is refused rather than read into memory. */
const MAX_MODELS_BYTES = 8 * 1024 * 1024;

/**
 * A backup holds one models.json of at most MAX_MODELS_BYTES, which JSON
 * escaping can grow up to sixfold (`\u0000`), plus a few checksums.
 */
export const PI_ROAM_MAX_BACKUP_BYTES = 7 * MAX_MODELS_BYTES;

function asPlainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * On POSIX an atomic replace makes a new inode, so restoring group or world
 * bits could grant access the original file denied: keep owner bits only.
 */
function restoredMode(mode) {
  const saved = Number.isInteger(mode) && mode >= 0 && mode <= 0o777 ? mode : KEY_FILE_MODE;
  return process.platform === "win32" ? saved : saved & 0o700;
}

/** Roam's server puts its config under XDG_CONFIG_HOME on Linux, ~/.config on macOS. */
export function piRoamModelsPath(home, configPath = "", { platform = process.platform, env = process.env, realHome } = {}) {
  if (configPath) return path.resolve(configPath);
  const xdg = platform === "linux" ? xdgConfigHomeForRealHome(home, { env, ...(realHome === undefined ? {} : { realHome }) }) : "";
  return xdg
    ? path.join(xdg, path.relative(".config", PI_ROAM_CONFIG_RELATIVE_DIR), PI_ROAM_MODELS_FILENAME)
    : path.join(home, PI_ROAM_CONFIG_RELATIVE_DIR, PI_ROAM_MODELS_FILENAME);
}

export function piRoamDataDir(home, dataDir = "") {
  return dataDir || path.join(home, PI_ROAM_DATA_RELATIVE_DIR);
}

export function piRoamBackupPath(dataDir, modelsPath) {
  const key = sha256(path.resolve(modelsPath)).slice(0, 16);
  return path.join(dataDir, `config-backup.${key}.json`);
}

/** Roam reads models.json as pi does (comments, trailing commas); `on` writes strict JSON. */
function stripJsonc(input) {
  const noComments = input.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m[0] === '"' ? m : ""));
  return noComments.replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (m, tail) => (m[0] === '"' ? m : tail));
}

export const PI_ROAM_INVALID_JSON_FIX_HINT = " Fix it (Pi Roam can't read it either)";
export const PI_ROAM_AND_TRY_AGAIN_SUFFIX = " and try again.";
export const PI_ROAM_TRY_AGAIN_SUFFIX = " Try again.";

/**
 * @param {string} raw
 * @returns {Record<string, unknown>}
 */
export function parsePiRoamModels(raw, filePath = PI_ROAM_MODELS_FILENAME) {
  const text = stripJsonc(String(raw ?? "").replace(/^\uFEFF/, "")).trim();
  if (!text) {
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // No parser detail: it can quote the file, keys included.
    throw new Error(
      `${filePath} isn't valid JSON, so Nexus left it alone.${PI_ROAM_INVALID_JSON_FIX_HINT}${PI_ROAM_AND_TRY_AGAIN_SUFFIX}`,
    );
  }
  const models = asPlainObject(parsed);
  if (!models || (models.providers !== undefined && !asPlainObject(models.providers))) {
    throw new Error(`${filePath} isn't a models.json Pi Roam reads (no \`providers\` object), so Nexus left it alone.`);
  }
  return models;
}

function serializeModels(models) {
  return `${JSON.stringify(models, null, 2)}\n`;
}

/** The file a link at `modelsPath` points at, or `modelsPath` itself. */
async function modelsTarget(modelsPath) {
  let info;
  try {
    info = await lstat(modelsPath);
  } catch (error) {
    if (error.code === "ENOENT") return path.resolve(modelsPath);
    throw error;
  }
  if (!info.isSymbolicLink()) return path.resolve(modelsPath);
  try {
    return await realpath(modelsPath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return resolveCanonicalPath(modelsPath);
  }
}

/**
 * Read models.json through one non-blocking handle, so the type and size
 * checks apply to the very file read.
 * @returns {Promise<{ existed: boolean, raw: string, mode?: number }>}
 */
async function readModelsRaw(filePath) {
  const notRegular = () => new Error(`${filePath} isn't a regular file, so Nexus left it alone.`);
  const flags = fsConstants.O_RDONLY
    | (process.platform === "win32" ? 0 : fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  let handle;
  try {
    handle = await open(filePath, flags);
  } catch (error) {
    if (error.code === "ENOENT") return { existed: false, raw: "" };
    if (error.code === "ELOOP") throw notRegular();
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw notRegular();
    if (info.size > MAX_MODELS_BYTES) {
      throw new Error(`${filePath} is too large to be Pi Roam's models.json, so Nexus left it alone.`);
    }
    // One byte past the reported size: reading it means the file grew mid-read.
    const buffer = Buffer.alloc(info.size + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > info.size) {
      throw new Error(`${filePath} changed while Nexus read it; nothing was changed.${PI_ROAM_TRY_AGAIN_SUFFIX}`);
    }
    return { existed: true, raw: buffer.subarray(0, total).toString("utf8"), mode: info.mode & 0o777 };
  } finally {
    await handle.close();
  }
}

/**
 * With `lenient` (status, which never throws), an unreadable file reads as no
 * models plus the reason, so it isn't mistaken for an unconnected one.
 * @returns {Promise<{ models: Record<string, unknown>, error?: string }>}
 */
export async function readPiRoamModelsIfExists(modelsPath, { lenient = false } = {}) {
  try {
    const { raw } = await readModelsRaw(await modelsTarget(modelsPath));
    return { models: parsePiRoamModels(raw, modelsPath) };
  } catch (error) {
    if (lenient) return { models: {}, error: error instanceof Error ? error.message : String(error) };
    throw error;
  }
}

export function piRoamNexusEntry(models) {
  return asPlainObject(asPlainObject(asPlainObject(models)?.providers)?.[PI_ROAM_PROVIDER_ID]);
}

/**
 * Only an entry still pointed at Fireworks counts: one re-pointed elsewhere
 * never gets a rotated key, and one the user made under this name isn't Nexus's.
 */
export function piRoamRoutedByNexus(models) {
  const entry = piRoamNexusEntry(models);
  return entry !== null && isFireworksInferenceUrl(entry.baseUrl, PI_ROAM_FIREWORKS_BASE_URL);
}

/** "" for a command or a `$VARIABLE`: only a literal is a copy of the key. */
export function piRoamStoredKey(models) {
  const apiKey = piRoamNexusEntry(models)?.apiKey;
  if (typeof apiKey !== "string" || !apiKey.trim()) return "";
  return /^[!$]/u.test(apiKey) ? "" : apiKey.trim();
}

export function piRoamEntryKeyCommand(models) {
  return piRoamKeyCommand(piRoamNexusEntry(models)?.apiKey);
}

export function piRoamModelIds(models) {
  const rows = piRoamNexusEntry(models)?.models;
  return Array.isArray(rows)
    ? rows.map((row) => (typeof row?.id === "string" ? row.id : "")).filter(Boolean)
    : [];
}

/** Pi sends the full resource id. */
export function piRoamModelId(modelId) {
  const ref = fullFireworksResourceId(String(modelId ?? "").trim());
  return isGemini4NeonModelId(ref) ? shortFireworksModelRef(ref) : ref;
}

function withoutNexusHeaders(headers, extraNames = []) {
  const owned = new Set([...NEXUS_HEADER_NAMES, ...extraNames.map((name) => name.toLowerCase())]);
  return Object.fromEntries(Object.entries(headers ?? {}).filter(([name]) => !owned.has(name.toLowerCase())));
}

function buildEntry(prior, { modelIds, apiKey, headers, baseUrl, previousHeaderNames }) {
  const kept = Object.fromEntries(Object.entries(prior ?? {}).filter(([field]) => !MANAGED_FIELDS.includes(field)));
  const allHeaders = {
    ...withoutNexusHeaders(asPlainObject(prior?.headers) ?? {}, previousHeaderNames),
    ...headers,
  };
  return {
    name: PI_ROAM_PROVIDER_NAME,
    baseUrl,
    api: PI_ROAM_API,
    apiKey,
    ...(Object.keys(allHeaders).length ? { headers: allHeaders } : {}),
    models: modelIds.map((id) => buildPiCustomFireworksModelEntry(id, resolveManagedDisplayName(id))),
    ...kept,
  };
}

function withEntry(models, entry) {
  const providers = asPlainObject(models.providers) ?? {};
  return { ...models, providers: { ...providers, [PI_ROAM_PROVIDER_ID]: entry } };
}

function withoutEntry(models) {
  const providers = { ...(asPlainObject(models.providers) ?? {}) };
  delete providers[PI_ROAM_PROVIDER_ID];
  return { ...models, providers };
}

async function unlinkIfExists(filePath) {
  try {
    await unlink(filePath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

// The backup holds the user's original models.json, which can carry their
// other providers' keys: private from creation.
async function writeBackup(backupPath, backup) {
  ensurePrivateParent(backupPath);
  await writeJson(backupPath, backup, { mode: 0o600 });
}

/**
 * The backup for `modelsPath`, or {} when there is none. One that exists but
 * can't be trusted or read is an error: `off` must not lose the original it
 * holds, and `on` must not overwrite it.
 */
async function readBackup(dataDir, modelsPath) {
  if (!dataDir) return {};
  const backupPath = piRoamBackupPath(dataDir, modelsPath);
  const unusable = () => new Error(
    `Nexus's backup of ${modelsPath} at ${backupPath} can't be used, so nothing was changed. `
    + "Move it aside to continue without it (`off` then removes only the Nexus provider).",
  );
  let raw;
  try {
    raw = readPrivateFileIfExists(backupPath, { root: path.resolve(dataDir), maxBytes: PI_ROAM_MAX_BACKUP_BYTES });
  } catch {
    throw unusable();
  }
  if (raw === null) return {};
  try {
    const backup = asPlainObject(JSON.parse(raw));
    if (!backup) throw unusable();
    return backup;
  } catch {
    throw unusable();
  }
}

/**
 * Whether `off` still has work at `modelsPath` even with no Nexus entry there
 * (a deleted file whose original only the backup holds). An unusable backup
 * counts, so uninstall stops rather than deleting it.
 */
export async function piRoamHasBackup({ modelsPath, dataDir }) {
  try {
    return (await readBackup(dataDir, modelsPath)).configPath !== undefined;
  } catch {
    return true;
  }
}

async function classifyPiRoamBackup(backup, { modelsPath, target }) {
  if (backup.configPath === undefined) return "none";
  if (backup.configPath !== path.resolve(modelsPath)) return "unusable";
  const snapshot = asPlainObject(backup.snapshot);
  try {
    const resolvedTarget = target ?? await modelsTarget(modelsPath);
    if (typeof backup.target === "string" && backup.target !== resolvedTarget) return "unusable";
    if (snapshot && backup.edited !== true) {
      const now = await readModelsRaw(resolvedTarget);
      if (now.existed && writtenSums(backup).includes(sha256(now.raw))) {
        return "exact";
      }
    }
  } catch {
    // Config unreadable; the backup itself is verified for this path.
  }
  return snapshot ? "snapshot" : "matching";
}

export async function readPiRoamBackup({ modelsPath, dataDir }) {
  const backup = await readBackup(dataDir, modelsPath);
  return backup.configPath === path.resolve(modelsPath) ? backup : null;
}

export async function inspectPiRoamBackup({ modelsPath, dataDir }) {
  let backup;
  try {
    backup = await readBackup(dataDir, modelsPath);
  } catch {
    return "unusable";
  }
  return classifyPiRoamBackup(backup, { modelsPath });
}

export async function retirePiRoamBackup({ modelsPath, dataDir }) {
  if (!dataDir || !modelsPath) return false;
  const resolvedModelsPath = path.resolve(modelsPath);
  const backupPath = piRoamBackupPath(dataDir, resolvedModelsPath);
  try {
    const target = await modelsTarget(resolvedModelsPath);
    return await withValidatedPrivateFile(backupPath, async ({ entryPath, content }) => {
      let backup;
      try {
        backup = asPlainObject(JSON.parse(content));
      } catch {
        return false;
      }
      if (!backup || backup.configPath !== resolvedModelsPath) {
        return false;
      }
      if (backup.target !== undefined && (typeof backup.target !== "string" || backup.target !== target)) {
        return false;
      }
      await unlinkIfExists(entryPath);
      return true;
    }, { root: path.resolve(dataDir), maxBytes: PI_ROAM_MAX_BACKUP_BYTES });
  } catch {
    return false;
  }
}

function writtenSums(backup) {
  return Array.isArray(backup.written) ? backup.written.filter((sum) => typeof sum === "string") : [];
}

function assertSameTarget(backup, target, modelsPath) {
  if (typeof backup.target === "string" && backup.target !== target) {
    throw new Error(
      `${modelsPath} now points at ${target}, but Nexus connected ${backup.target}. `
      + `Point it back at ${backup.target} and run this again; Nexus kept its backup.`,
    );
  }
}

/**
 * Write `raw`, keeping the backup's record of what Nexus wrote in step. If
 * the file held something Nexus didn't write, the backup is marked `edited`
 * for good: an exact restore would discard that edit. The new checksum is
 * recorded before the write, so a run stopped between the two still leaves
 * `off` able to recognize either file.
 */
async function writeTracked({ dataDir, modelsPath, target, raw, current, backup: base }) {
  assertSameTarget(base, target, modelsPath);
  const backupPath = piRoamBackupPath(dataDir, modelsPath);
  const tracked = base.configPath !== undefined;
  // The original itself (an `off` or a first `on` stopped midway) is no edit.
  const original = asPlainObject(base.snapshot);
  const isOriginal = original !== null && current.existed === original.existed
    && (!current.existed || current.raw === original.raw);
  const edited = tracked && !isOriginal && (base.edited === true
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
 *   modelsPath: string,
 *   dataDir: string,
 *   effectiveApiKey: string,
 *   keyCommand?: string,
 *   modelId?: string,
 *   residency?: string,
 *   headers?: Record<string, string>,
 *   catalogModelIds?: string[],
 *   catalogAvailable?: boolean,
 *   carriedBackup?: object | null,
 * }} args
 */
export async function enablePiRoamFireworks({
  modelsPath,
  dataDir,
  effectiveApiKey: effectiveApiKeyInput = "",
  keyCommand = "",
  modelId = "",
  residency = "",
  headers = {},
  catalogModelIds = [],
  catalogAvailable = catalogModelIds.length > 0,
  carriedBackup = null,
}) {
  const effectiveApiKey = effectiveApiKeyInput.trim();
  if (!effectiveApiKey) {
    throw new Error(MISSING_FIREWORKS_API_KEY_MESSAGE);
  }
  const target = await modelsTarget(modelsPath);
  const snapshot = await readModelsRaw(target);
  // Parse before writing anything: a file Roam can't read either is left alone.
  const current = snapshot.existed ? parsePiRoamModels(snapshot.raw, modelsPath) : {};

  const existingBackup = await readBackup(dataDir, modelsPath);
  if (existingBackup.configPath !== undefined && existingBackup.configPath !== path.resolve(modelsPath)) {
    throw new Error(`Backup at ${piRoamBackupPath(dataDir, modelsPath)} was taken for ${existingBackup.configPath}, not ${modelsPath}.`);
  }
  assertSameTarget(existingBackup, target, modelsPath);
  if (piRoamNexusEntry(current) && !piRoamRoutedByNexus(current) && existingBackup.configPath === undefined) {
    throw new Error(
      `${modelsPath} already has a provider named "${PI_ROAM_PROVIDER_ID}" that Nexus didn't add, so Nexus left it alone. `
      + "Rename that provider and try again.",
    );
  }
  // Snapshot once, before the first edit. A file already routed with no
  // backup (deleted data dir) has no original left to capture.
  const hasExistingSnapshot = existingBackup.snapshot !== undefined;
  const carried = !hasExistingSnapshot && !snapshot.existed ? asPlainObject(carriedBackup) : null;
  const targetKey = carried ? await canonicalConfigPath(target) : "";
  const carriedTargetKey = carried && typeof carried.configPath === "string"
    ? await canonicalConfigPath(typeof carried.target === "string" ? carried.target : carried.configPath)
    : "";
  const validCarried = carried
    && typeof carried.configPath === "string"
    && carriedTargetKey !== ""
    && carriedTargetKey === targetKey
    && carried.snapshot !== undefined
    ? carried
    : null;
  const takeSnapshot = !hasExistingSnapshot && !validCarried && !piRoamRoutedByNexus(current);

  // Roam has no default model Nexus can set: the selection goes first in
  // the list, and a re-`on` keeps the one first there.
  const currentIds = piRoamModelIds(current);
  const kept = modelId ? "" : dropRetiredModelId(currentIds[0] ?? "");
  const selectedId = piRoamModelId(modelId || kept || defaultMainModel());
  const listed = planModelList({
    currentIds,
    freshIds: catalogModelIds.map(piRoamModelId).filter(Boolean),
    catalogAvailable,
    freshInstall: currentIds.length === 0,
    selectedId,
    keepUnserved: (id) => isGemini4NeonModelId(id),
  });
  const modelIds = [selectedId, ...listed.filter((id) => id !== selectedId)];

  const prior = piRoamNexusEntry(current);
  const entry = buildEntry(prior, {
    modelIds,
    apiKey: keyCommand ? piRoamApiKeyFromCommand(keyCommand) : effectiveApiKey,
    headers,
    baseUrl: fireworksInferenceUrl(PI_ROAM_FIREWORKS_BASE_URL, residency),
    previousHeaderNames: Array.isArray(existingBackup.managedHeaderNames) ? existingBackup.managedHeaderNames : [],
  });
  const nextRaw = serializeModels(withEntry(current, entry));
  // `off` refuses to read a file past the cap, so never write one.
  if (Buffer.byteLength(nextRaw) > MAX_MODELS_BYTES) {
    throw new Error(`${modelsPath} would grow past ${MAX_MODELS_BYTES / (1024 * 1024)} MiB, so Nexus left it alone.`);
  }

  const backup = {
    ...existingBackup,
    configPath: path.resolve(modelsPath),
    target,
    ...(takeSnapshot
      ? { snapshot, written: [], edited: false }
      : validCarried
        ? { snapshot: validCarried.snapshot, written: [], edited: validCarried.edited === true }
        : {}),
    managedHeaderNames: Object.keys(headers),
  };
  await writeTracked({
    dataDir,
    modelsPath,
    target,
    raw: nextRaw,
    // The first `on` writes over the user's own file: that's no edit.
    current: takeSnapshot ? { existed: false, raw: "" } : snapshot,
    backup,
  });

  return {
    model: shortFireworksModelRef(selectedId),
    modelsAdded: modelIds.map(shortFireworksModelRef),
    apiKeyMode: keyCommand ? "helper" : "literal",
  };
}

/**
 * @param {{ modelsPath: string, dataDir: string, recreatedBackup?: object }} args
 * @returns {Promise<"restored" | "stripped" | "unchanged">}
 */
export async function disablePiRoamFireworks({ modelsPath, dataDir, recreatedBackup }) {
  const backupPath = piRoamBackupPath(dataDir, modelsPath);
  const backup = await readBackup(dataDir, modelsPath);
  const hasBackup = backup.configPath !== undefined;
  if (hasBackup && backup.configPath !== path.resolve(modelsPath)) {
    throw new Error(`Backup at ${backupPath} was taken for ${backup.configPath}, not ${modelsPath}; refusing to restore.`);
  }
  const target = await modelsTarget(modelsPath);
  assertSameTarget(backup, target, modelsPath);
  const now = await readModelsRaw(target);
  const snapshot = asPlainObject(backup.snapshot);

  const restoreSnapshot = async () => {
    if (snapshot.existed) {
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await writeFileAtomic(target, snapshot.raw, { mode: restoredMode(snapshot.mode) });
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
    throw new Error("Pi Roam backups disagree and the config changed. Nexus kept all backups. Review the config before retrying.");
  }
  if (snapshot && clean) {
    await restoreSnapshot();
    await unlinkIfExists(backupPath);
    return "restored";
  }
  if (!now.existed) {
    if (snapshot?.existed) await restoreSnapshot();
    await unlinkIfExists(backupPath);
    return hasBackup ? "restored" : "unchanged";
  }

  // Edited since `on`: keep those edits and take back only Nexus's entry.
  const models = parsePiRoamModels(now.raw, modelsPath);
  if (!piRoamNexusEntry(models) || (!hasBackup && !piRoamRoutedByNexus(models))) {
    await unlinkIfExists(backupPath);
    return "unchanged";
  }
  const next = withoutEntry(models);
  const empty = Object.keys(next).length === 1 && Object.keys(next.providers).length === 0;
  if (empty && snapshot && !snapshot.existed) {
    await unlinkIfExists(target);
  } else {
    await writeFileAtomic(target, serializeModels(next), { mode: restoredMode(now.mode) });
  }
  await unlinkIfExists(backupPath);
  return "stripped";
}

/**
 * Rewrite a literal key on Nexus's entry after `nexus login` stores a new
 * one. An entry that runs Nexus's key command already gets the new key.
 * @param {{ modelsPath: string, dataDir?: string, fireworksKey: string }} args
 * @returns {Promise<boolean>}
 */
export async function refreshPiRoamGatewayKey({ modelsPath, dataDir = "", fireworksKey }) {
  const key = fireworksKey?.trim();
  if (!key) return false;
  const target = await modelsTarget(modelsPath);
  const current = await readModelsRaw(target);
  if (!current.existed) return false;
  const models = parsePiRoamModels(current.raw, modelsPath);
  const entry = piRoamNexusEntry(models);
  const stored = piRoamStoredKey(models);
  if (!piRoamRoutedByNexus(models) || !stored || stored === key) {
    return false;
  }
  // Only a file this install connected: the same entry copied from another
  // machine carries a key Nexus mustn't replace.
  const backup = await readBackup(dataDir, modelsPath);
  if (backup.configPath !== path.resolve(modelsPath)) return false;
  await writeTracked({
    dataDir,
    modelsPath,
    target,
    raw: serializeModels(withEntry(models, { ...entry, apiKey: key })),
    current,
    backup,
  });
  return true;
}

/**
 * For logout: an entry with no literal key holds no copy of it, wherever it
 * points now. A file that can't be read might. Never throws.
 */
export async function piRoamHoldsNoKeyCopy(modelsPath) {
  const { models, error } = await readPiRoamModelsIfExists(modelsPath, { lenient: true });
  if (error) return false;
  return !piRoamStoredKey(models);
}

/**
 * Whether Nexus's entry at `modelsPath` holds `fireworksKey`, or fetches
 * `home`'s stored key with Nexus's command. Never throws.
 * @param {string} modelsPath
 * @param {string} fireworksKey
 * @param {{ home?: string }} [options]
 */
export async function piRoamHoldsKey(modelsPath, fireworksKey, { home = "" } = {}) {
  const { models } = await readPiRoamModelsIfExists(modelsPath, { lenient: true });
  if (!fireworksKey || !piRoamRoutedByNexus(models)) return false;
  const command = piRoamEntryKeyCommand(models);
  return command ? piRoamKeyCommandReadsHome(command, home) : piRoamStoredKey(models) === fireworksKey.trim();
}

async function modelsFileIdentity(target) {
  const canonical = await realpath(target).catch(() => target);
  return `path:${process.platform === "win32" ? canonical.toLowerCase() : canonical}`;
}

function piRoamCommandNeedsRepoint(command, resolvedHome, currentCommand, nodeExists) {
  return Boolean(command)
    && isRepointableKeyHelper(command, currentCommand, resolvedHome)
    && !sameKeyHelper(command, currentCommand, nodeExists ? { nodeExists } : undefined);
}

async function piRoamModelsNeedsRepoint({ modelsPath, home, currentCommand, nodeExists }) {
  const target = await modelsTarget(modelsPath);
  const current = await readModelsRaw(target);
  if (!current.existed) return false;
  const models = parsePiRoamModels(current.raw, modelsPath);
  if (!piRoamRoutedByNexus(models)) return false;
  return piRoamCommandNeedsRepoint(piRoamEntryKeyCommand(models), path.resolve(home), currentCommand, nodeExists);
}

function piRoamKeyCommandFailureNote(overrides = {}, formatRepair = (cmd) => `\`${cmd}\``, { missingBackup = false } = {}) {
  const command = formatRepair("nexus pi-roam on", overrides, { suggestDataDirIfMissing: missingBackup });
  if (command === "`nexus pi-roam on`") return PI_ROAM_KEY_COMMAND_FAILURE;
  return `Couldn't update Pi Roam's Fireworks key lookup. Run ${command}.`;
}

export async function repointPiRoamKeyCommand({
  modelsPath,
  dataDir = "",
  home,
  currentCommand,
  nodeExists,
  onFallback,
  patchJsonc = patchJsoncStringValues,
}) {
  if (!home || !currentCommand) return false;
  const target = await modelsTarget(modelsPath);
  const current = await readModelsRaw(target);
  if (!current.existed) return false;
  const models = parsePiRoamModels(current.raw, modelsPath);
  if (!piRoamRoutedByNexus(models)) return false;
  const command = piRoamEntryKeyCommand(models);
  if (!piRoamCommandNeedsRepoint(command, path.resolve(home), currentCommand, nodeExists)) return false;
  // Require a matching backup so upgrade never invalidates an untracked --data-dir snapshot.
  const backup = await readBackup(dataDir, modelsPath);
  if (backup.configPath !== path.resolve(modelsPath)) return false;
  const entry = piRoamNexusEntry(models);
  const nextApiKey = piRoamApiKeyFromCommand(currentCommand);
  const patchedRaw = patchJsonc(current.raw, [
    { path: ["providers", PI_ROAM_PROVIDER_ID, "apiKey"], value: nextApiKey },
  ]);
  const nextRaw = patchedRaw ?? serializeModels(withEntry(models, { ...entry, apiKey: nextApiKey }));
  if (Buffer.byteLength(nextRaw) > MAX_MODELS_BYTES) {
    throw new Error(`${modelsPath} would grow past ${MAX_MODELS_BYTES / (1024 * 1024)} MiB, so Nexus left it alone.`);
  }
  await writeTracked({ dataDir, modelsPath, target, raw: nextRaw, current, backup });
  if (patchedRaw === null) {
    onFallback?.(modelsPath);
  }
  return true;
}

/**
 * Surgical upgrade repoint for Pi Roam's key command: keychain-free,
 * network-free, zero stdout, and preserves backup checksums for exact `off`.
 * Never throws.
 */
export async function reapplyPiRoamKeyCommandOnUpgrade(
  home,
  { command = nexusPiRoamKeyCommand, nodeExists, env = process.env, patchJsonc = patchJsoncStringValues } = {},
) {
  if (!home || env.NEXUS_TEST === "1" || env[PI_ROAM_KEY_HELPER_ENV] === "0") return [];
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
    const defaultEnabled = isEnabledFireworksHarness(harnesses, HARNESS.PI_ROAM);
    const defaultTarget = {
      modelsPath: piRoamModelsPath(home, ""),
      dataDir: piRoamDataDir(home, ""),
      overrides: {},
    };
    const rawCandidates = [];
    for (const { overrides } of await harnessCustomConfigs(home, harnesses, { harnessId: HARNESS.PI_ROAM })) {
      rawCandidates.push({
        modelsPath: piRoamModelsPath(home, overrides.configPath || ""),
        dataDir: piRoamDataDir(home, overrides.dataDir || ""),
        overrides,
      });
    }
    if (defaultEnabled || await piRoamHasBackup(defaultTarget)) {
      rawCandidates.push(defaultTarget);
    }
    const seen = new Set();
    const candidates = [];
    for (const candidate of rawCandidates) {
      const key = `${path.resolve(candidate.modelsPath)}\0${path.resolve(candidate.dataDir)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push(candidate);
    }

    const trackedByFile = new Map();
    const untracked = [];
    const reportedUntracked = new Set();
    const failureNotes = new Set();
    const recordFailure = (overrides, options) => {
      failureNotes.add(piRoamKeyCommandFailureNote(overrides, formatHarnessRepairCommand, options));
    };

    // Resolve file identities and backup ranks before any atomic write can rotate inodes or checksums.
    for (const candidate of candidates) {
      let fileId = "";
      try {
        const target = await modelsTarget(candidate.modelsPath);
        fileId = await modelsFileIdentity(target);
        const backup = await readBackup(candidate.dataDir, candidate.modelsPath);
        const matchesConfig = backup.configPath === path.resolve(candidate.modelsPath);
        const matchesTarget = typeof backup.target !== "string" || backup.target === target;
        if (matchesConfig) {
          const rank = backupRank(await classifyPiRoamBackup(backup, {
            modelsPath: candidate.modelsPath,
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
        if (await repointPiRoamKeyCommand({
          modelsPath: best.modelsPath,
          dataDir: best.dataDir,
          home,
          currentCommand: current,
          nodeExists,
          patchJsonc,
          onFallback: (file) => {
            fallbackNotes.add(
              `Reformatted ${printable(file)} as standard JSON while updating Pi Roam's Fireworks key lookup `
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
        if (await piRoamModelsNeedsRepoint({
          modelsPath: candidate.modelsPath,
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
    if (updated) notes.push(PI_ROAM_KEY_COMMAND_MOVED_NOTE);
    for (const note of fallbackNotes) notes.push(note);
    for (const note of failureNotes) notes.push(note);
    return notes;
  } catch {
    return [PI_ROAM_KEY_COMMAND_FAILURE];
  }
}
