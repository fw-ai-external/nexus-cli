import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { unlink } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { withGlobalConfigLock } from "../../config/global-config.mjs";
import { FIREWORKS_OPENAI_BASE_URL } from "../../fireworks/model-id.mjs";
import { isFireworksInferenceUrl } from "../../fireworks/residency.mjs";
import { ensurePrivateParent, readPrivateFileIfExists, writePrivateFileAtomic } from "../../io/private-files.mjs";
import { writeJson } from "../../io/json.mjs";
import { isWindowsUncPath } from "../../io/safe-read.mjs";
import { isFireworksShapedKey } from "../../keys/key-type.mjs";
import { decryptSecret, encryptSecret, plaintextMode } from "../vscode/safestorage.mjs";

/**
 * Grok Build's built-in agent window keeps its own BYOK settings, separate
 * from the editor state `nexus cursor on` writes to `state.vscdb`.
 *
 * Its store is `~/.grok/build-desktop/byok.json` — a JSON object of the same
 * provider fields Cursor's editor uses (`openAIKey`, `useOpenAIKey`,
 * `openAIBaseUrl`, `clearedKeys`, …), sealed with Electron safeStorage:
 *
 *   { "sealed": base64(safeStorage.encryptString("molten-engine:" + json)) }
 *
 * The agent window only *imports* the editor's key once (and only while its
 * own key is empty and not listed in `clearedKeys`), and never re-reads
 * `useOpenAIKey` / `openAIBaseUrl` afterwards. So after the editor toggle
 * resets, or after `nexus grok on` rotates the key, the window either sends
 * `nexus/auto` to Cursor's backend ("Model Not Available") or keeps calling
 * Fireworks with a stale key ("Invalid API key"). Nexus therefore writes this
 * store alongside `state.vscdb`, snapshotting the pre-`on` bytes first.
 *
 * Only an existing store is edited: a fresh engine (no file yet) imports the
 * editor state on first launch by itself.
 *
 * Ownership: the store is per home, but snapshots live in a database's data
 * directory. One routed database owns the store at a time; a home-level owner
 * record (`~/.nexus/cursor/grok-byok-owner.json`) names it so a second
 * session — even with its own `--data-dir` — leaves the store alone and
 * uninstall can find the pending snapshot.
 */

/** @type {string} store path relative to the user's home */
const GROK_BYOK_RELATIVE_PATH = path.join(".grok", "build-desktop", "byok.json");

/** Prefix the app's main process puts around every sealed payload (on-disk format). */
const ENGINE_SEAL_PREFIX = "molten-engine:";

/** Largest settings document Nexus edits; the read cap also covers its sealed form. */
const GROK_BYOK_MAX_BYTES = 1024 * 1024;
const GROK_BYOK_STORE_READ_MAX_BYTES = 2 * GROK_BYOK_MAX_BYTES;
const GROK_BYOK_BACKUP_MAX_BYTES = 8 * 1024 * 1024;
const GROK_BYOK_OWNER_MAX_BYTES = 64 * 1024;


/** Owned key -> the `clearedKeys` marker for its provider group. */
const PROVIDER_MARKER = Object.freeze({
  openAIKey: "openAIKey",
  useOpenAIKey: "openAIKey",
  openAIBaseUrl: "openAIKey",
  azureApiKey: "azureApiKey",
  useAzure: "azureApiKey",
  azureBaseUrl: "azureApiKey",
  azureDeployment: "azureApiKey",
});

/**
 * The message `off` throws when a pending agent-window restore cannot run:
 * nothing else has been touched, so retrying is enough.
 */
export const GROK_BYOK_RESTORE_FAILED_MESSAGE =
  "Couldn't restore Grok Build's agent window settings — its API key store couldn't be read or written. "
  + "Nothing else was changed. Make sure Grok Build is closed and your keychain is unlocked, then run `nexus grok off` again.";

/** The message `off` throws when the restore finished but its snapshot could not be removed. */
export const GROK_BYOK_CLEANUP_FAILED_MESSAGE =
  "Grok Build's agent window settings and the editor were restored, but Nexus couldn't remove its recovery snapshot. "
  + "Run `nexus grok off` again to finish cleaning up.";

export const GROK_BYOK_INVALID_OWNER_MESSAGE =
  "Nexus couldn't safely read Grok Build's recovery record at ~/.nexus/cursor/grok-byok-owner.json. "
  + "Check the file and directory permissions or restore the record from a trusted backup. "
  + "Keep all backups and retry the same command.";

const GROK_BYOK_SYNC_DISABLED_MESSAGE =
  "Grok Build's agent window settings were not restored because NEXUS_GROK_BYOK_SYNC is off. "
  + "Unset NEXUS_GROK_BYOK_SYNC and retry the same command with the same path options.";

/** Shared by editor teardown and uninstall, including recovery without an editor database. */
export function grokByokRestoreFailure(status) {
  if (status === "invalid-owner") return GROK_BYOK_INVALID_OWNER_MESSAGE;
  if (status === "blocked") return GROK_BYOK_SYNC_DISABLED_MESSAGE;
  if (status === "unreadable" || status === "unavailable") return GROK_BYOK_RESTORE_FAILED_MESSAGE;
  return "";
}

/** Settings keys Nexus writes for the Fireworks gateway route. */
export const GROK_BYOK_FIREWORKS_KEYS = Object.freeze([
  "openAIKey",
  "useOpenAIKey",
  "openAIBaseUrl",
  "useAzure",
  "useBedrock",
]);

/** Settings keys Nexus writes for the Foundry (Azure) route. */
export const GROK_BYOK_AZURE_KEYS = Object.freeze([
  "azureApiKey",
  "useAzure",
  "azureBaseUrl",
  "azureDeployment",
  "useBedrock",
]);

function grokByokTestGateAllowsSync(env) {
  return env.NEXUS_TEST !== "1" || env.NEXUS_GROK_BYOK_SYNC_IN_TEST === "1";
}

/**
 * Kill-switch and test gate for every write to the app's credential store:
 * `NEXUS_GROK_BYOK_SYNC=0` turns the sync off, and under `NEXUS_TEST=1` it
 * stays off unless `NEXUS_GROK_BYOK_SYNC_IN_TEST=1` opts a spec in.
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
export function grokByokSyncEnabled(env = process.env) {
  return env.NEXUS_GROK_BYOK_SYNC !== "0" && grokByokTestGateAllowsSync(env);
}

/**
 * @param {string} home
 * @returns {string} Grok Build's agent-window BYOK store for this home
 */
export function grokByokPath(home) {
  return path.join(home, GROK_BYOK_RELATIVE_PATH);
}

/**
 * Snapshot of the agent-window store for one routed database, beside that
 * database's Cursor snapshot. Keyed by the database path so a custom-path
 * `off` never consumes the default session's snapshot.
 * @param {string} dataDir
 * @param {string} dbPath
 * @returns {string}
 */
export function grokByokBackupPath(dataDir, dbPath) {
  const key = createHash("sha256").update(path.resolve(dbPath)).digest("hex").slice(0, 16);
  return path.join(dataDir, `grok-byok-backup.${key}.json`);
}

/** Marker a non-owner session leaves so its own `off` never strips the store. */
function nonOwnerMarkerPath(dataDir, dbPath) {
  const key = createHash("sha256").update(path.resolve(dbPath)).digest("hex").slice(0, 16);
  return path.join(dataDir, `grok-byok-nonowner.${key}.json`);
}

/** Home-level record naming the database that owns the shared store. */
function ownerRecordPath(home) {
  return path.join(home, ".nexus", "cursor", "grok-byok-owner.json");
}

/** Cursor's Electron `Local State` beside a state.vscdb path (Windows OSCrypt key). */
function localStatePathForDb(dbPath) {
  return path.join(path.dirname(path.dirname(path.dirname(path.resolve(dbPath)))), "Local State");
}

/**
 * Owner-record paths must be absolute and local: a relative path or a Windows
 * UNC share is never probed (reading it can trigger SMB authentication), and
 * a write is refused before creating recovery metadata the reader rejects.
 * @param {unknown} candidate
 * @param {NodeJS.Platform} [platform]
 * @returns {boolean}
 */
function isSupportedOwnerPath(candidate, platform = process.platform) {
  return typeof candidate === "string" && candidate !== ""
    && path.isAbsolute(candidate) && !isWindowsUncPath(candidate, platform);
}

/**
 * Read the home-level owner record, distinguishing an absent record from one
 * that exists but is unreadable or malformed: a corrupt record may still be
 * hiding a pending snapshot, so callers must not treat it as "no owner".
 * @param {string} home
 * @param {{ platform?: NodeJS.Platform }} [opts]
 * @returns {{ state: "absent" | "invalid", owner: null } | { state: "ok", owner: { dbPath: string, dataDir: string, backupPath: string, editorDataDir?: string } }}
 */
export function inspectGrokByokOwner(home, { platform = process.platform } = {}) {
  if (!home) {
    return { state: "absent", owner: null };
  }
  let text;
  try {
    text = readPrivateFileIfExists(ownerRecordPath(home), { maxBytes: GROK_BYOK_OWNER_MAX_BYTES });
  } catch {
    return { state: "invalid", owner: null };
  }
  if (text === null) {
    return { state: "absent", owner: null };
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { state: "invalid", owner: null };
  }
  if (!value || typeof value !== "object"
    || typeof value.dbPath !== "string" || typeof value.dataDir !== "string" || typeof value.backupPath !== "string") {
    return { state: "invalid", owner: null };
  }
  for (const candidate of [value.dbPath, value.dataDir, value.backupPath]) {
    if (!isSupportedOwnerPath(candidate, platform)) {
      return { state: "invalid", owner: null };
    }
  }
  if (value.editorDataDir !== undefined && !isSupportedOwnerPath(value.editorDataDir, platform)) {
    return { state: "invalid", owner: null };
  }
  // The snapshot must be the one belonging to this database and data
  // directory, never an arbitrary path named by a tampered record.
  if (path.resolve(value.backupPath) !== path.resolve(grokByokBackupPath(value.dataDir, value.dbPath))) {
    return { state: "invalid", owner: null };
  }
  const owner = { dbPath: value.dbPath, dataDir: value.dataDir, backupPath: value.backupPath };
  if (value.editorDataDir !== undefined) {
    owner.editorDataDir = value.editorDataDir;
  }
  return { state: "ok", owner };
}

/**
 * The database that currently owns the shared agent-window store, or null.
 * @param {string} home
 * @returns {{ dbPath: string, dataDir: string, backupPath: string, editorDataDir?: string } | null}
 */
export function readGrokByokOwner(home, opts = {}) {
  const result = inspectGrokByokOwner(home, opts);
  return result.state === "ok" ? result.owner : null;
}

/**
 * Whether an owner snapshot is still pending (restorable on uninstall / retry).
 * A malformed owner record counts as pending so uninstall attempts recovery
 * and stops before sweeping data rather than silently discarding backups.
 * @param {string} home
 * @returns {boolean}
 */
export function hasPendingGrokByokOwner(home, opts = {}) {
  const result = inspectGrokByokOwner(home, opts);
  if (result.state === "invalid") {
    return true;
  }
  return result.state === "ok" && existsSync(result.owner.backupPath);
}

/**
 * One-line guidance for a store Nexus could not sync, or "" when it did.
 * @param {string} status result of {@link enableGrokByok} or {@link disableGrokByok}
 * @returns {string}
 */
export function grokByokSyncNote(status) {
  if (status === "invalid-owner") {
    return GROK_BYOK_INVALID_OWNER_MESSAGE;
  }
  if (status === "unmarked") {
    return "Nexus couldn't record the route for Grok Build's agent window cleanup. "
      + "If Grok Build imports the route on first launch, run `nexus grok off` while Cursor still has the same route, "
      + "or check the key in Grok Build's Settings → Models.";
  }
  if (status !== "unreadable" && status !== "unavailable") {
    return "";
  }
  return "Grok Build's agent window keeps its own API key setting, and Nexus couldn't update it. "
    + "In Grok Build open Settings → Models and check it.";
}

/** @param {string} text */
function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Fingerprint of a route's API key, recorded on the editor snapshot so a
 * snapshotless cleanup can tell a route the app imported from Nexus apart
 * from the user's own key at the same endpoint.
 * @param {string} apiKey
 * @returns {string}
 */
export function grokByokKeyHash(apiKey) {
  return sha256(typeof apiKey === "string" ? apiKey : "");
}

/**
 * Validate the editor route used to identify imported settings.
 * @param {unknown} value
 * @returns {{ route: "fireworks" | "azure", apiKeyHash: string, baseUrl: string, deployment: string } | null}
 */
function normalizeEditorRoute(value) {
  if (!value || typeof value !== "object") {
    return null;
  }
  const { route, apiKeyHash, baseUrl, deployment } = value;
  if (route !== "fireworks" && route !== "azure") {
    return null;
  }
  if (typeof apiKeyHash !== "string" || !/^[0-9a-f]{64}$/.test(apiKeyHash)) {
    return null;
  }
  if (typeof baseUrl !== "string" || baseUrl === "") {
    return null;
  }
  return {
    route,
    apiKeyHash,
    baseUrl,
    deployment: typeof deployment === "string" ? deployment : "",
  };
}

/**
 * Grok Build imports the editor's OpenAI-compatible fields as a group,
 * even for a Foundry endpoint. That group has no deployment. A native
 * Azure route has a separate key and must also match the deployment.
 * @param {object} settings
 * @param {{ route: "fireworks" | "azure", apiKeyHash: string, baseUrl: string, deployment: string }} descriptor
 */
function matchingEditorFields(settings, descriptor) {
  const s = asSettings(settings);
  const matches = (key, url) => typeof key === "string" && key !== ""
    && url === descriptor.baseUrl && sha256(key) === descriptor.apiKeyHash;
  return {
    openAI: matches(s.openAIKey, s.openAIBaseUrl),
    azure: descriptor.route === "azure" && isNexusAzureRoute(s)
      && matches(s.azureApiKey, s.azureBaseUrl)
      && descriptor.deployment !== "" && s.azureDeployment === descriptor.deployment,
  };
}

/** @param {unknown} settings */
function asSettings(settings) {
  return settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {};
}

/** @param {object} settings @returns {string[]} */
function clearedKeysOf(settings) {
  return Array.isArray(settings.clearedKeys) ? settings.clearedKeys.filter((key) => typeof key === "string") : [];
}

/**
 * Point the agent window at the Fireworks gateway: the same key, base URL and
 * on-switch `nexus cursor on` writes to `state.vscdb`, with the other
 * providers (Anthropic, Google, Azure, Bedrock) left alone. Azure and Bedrock
 * win over the OpenAI-compatible fields in the app, so they are switched off
 * while Fireworks is the active route; `off` restores them.
 * @param {object} settings current store settings
 * @param {{ apiKey: string, baseUrl: string }} opts
 * @returns {object} new settings
 */
export function mergeGrokByokFireworks(settings, { apiKey, baseUrl }) {
  const base = asSettings(settings);
  return {
    ...base,
    openAIKey: apiKey,
    useOpenAIKey: true,
    openAIBaseUrl: baseUrl,
    useAzure: false,
    useBedrock: false,
    clearedKeys: clearedKeysOf(base).filter((key) => key !== "openAIKey"),
  };
}

/**
 * Point the agent window at a Foundry (Azure) deployment.
 * @param {object} settings current store settings
 * @param {{ apiKey: string, baseUrl: string, deployment: string }} opts
 * @returns {object} new settings
 */
export function mergeGrokByokAzure(settings, { apiKey, baseUrl, deployment }) {
  const base = asSettings(settings);
  return {
    ...base,
    azureApiKey: apiKey,
    useAzure: true,
    azureBaseUrl: baseUrl,
    azureDeployment: deployment,
    useBedrock: false,
    clearedKeys: clearedKeysOf(base).filter((key) => key !== "azureApiKey"),
  };
}

/**
 * Whether settings hold the Fireworks route Nexus writes (gateway URL and an
 * fw-shaped key), regardless of the on-switch. A match alone does not
 * establish ownership of a recorded import.
 * @param {object} settings
 * @returns {boolean}
 */
export function isNexusFireworksSettings(settings) {
  const s = asSettings(settings);
  return isFireworksInferenceUrl(s.openAIBaseUrl, FIREWORKS_OPENAI_BASE_URL)
    && isFireworksShapedKey(s.openAIKey);
}

/**
 * Whether settings are an active Fireworks route like one the app seeds from
 * a Fireworks-routed editor.
 * @param {object} settings
 * @returns {boolean}
 */
export function isNexusFireworksRoute(settings) {
  return asSettings(settings).useOpenAIKey === true && isNexusFireworksSettings(settings);
}

/**
 * Whether the native Azure settings contain an active Foundry route.
 * @param {object} settings
 * @returns {boolean}
 */
export function isNexusAzureRoute(settings) {
  const s = asSettings(settings);
  return s.useAzure === true
    && typeof s.azureBaseUrl === "string" && s.azureBaseUrl.trim() !== ""
    && typeof s.azureApiKey === "string" && s.azureApiKey.trim() !== "";
}

/**
 * Serialize settings the way the app stores them: sealed with Cursor's
 * Electron safeStorage key (the one `state.vscdb` secrets already use).
 * The plaintext test seam writes plain JSON, which the app accepts. Throws
 * when sealing is unavailable — callers never fall back to plaintext.
 * @param {object} settings
 * @param {{ localStatePath?: string }} [opts]
 * @returns {string}
 */
export function encodeGrokByok(settings, { localStatePath = "" } = {}) {
  const json = JSON.stringify(settings);
  if (plaintextMode()) {
    return json;
  }
  const encrypted = encryptSecret(`${ENGINE_SEAL_PREFIX}${json}`, { variant: "cursor", localStatePath });
  const bytes = Buffer.from(JSON.parse(encrypted).data);
  return JSON.stringify({ sealed: bytes.toString("base64") });
}

/**
 * Parse the app's store. Returns null when the text is not the store's shape
 * or its sealed payload can't be opened (keychain locked, unknown format) —
 * callers must leave such a file untouched.
 * @param {string} raw
 * @param {{ localStatePath?: string }} [opts]
 * @returns {{ settings: object, sealed: boolean } | null}
 */
export function decodeGrokByok(raw, { localStatePath = "" } = {}) {
  if (typeof raw !== "string" || raw.trim() === "") {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  if (typeof parsed.sealed !== "string") {
    return { settings: parsed, sealed: false };
  }
  const bytes = Buffer.from(parsed.sealed, "base64");
  const stored = JSON.stringify({ type: "Buffer", data: [...bytes] });
  const text = decryptSecret(stored, { variant: "cursor", localStatePath });
  if (!text.startsWith(ENGINE_SEAL_PREFIX)) {
    return null;
  }
  try {
    const settings = JSON.parse(text.slice(ENGINE_SEAL_PREFIX.length));
    return settings && typeof settings === "object" && !Array.isArray(settings)
      ? { settings, sealed: true }
      : null;
  } catch {
    return null;
  }
}

/**
 * Bounded, private read of a regular file. A missing file, an oversized one,
 * a named pipe, a symlink or a group/world-writable path all come back as a
 * state instead of throwing.
 * @param {string} filePath
 * @param {number} maxBytes
 * @returns {{ state: "ok", text: string } | { state: "missing" } | { state: "unreadable" }}
 */
function readPrivateText(filePath, maxBytes) {
  try {
    const text = readPrivateFileIfExists(filePath, { maxBytes });
    return text === null ? { state: "missing" } : { state: "ok", text };
  } catch {
    return { state: "unreadable" };
  }
}

/** @param {string} filePath @returns {Promise<void>} */
async function unlinkIfExists(filePath) {
  try {
    await unlink(filePath);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw error;
    }
  }
}

/** @param {string} byokPath @param {string} text */
async function writeGrokByok(byokPath, text) {
  await writePrivateFileAtomic(byokPath, text, { mode: 0o600 });
}

/** @param {string} filePath @param {object} value */
async function writePrivateJson(filePath, value) {
  ensurePrivateParent(filePath);
  await writeJson(filePath, value, { mode: 0o600 });
}

/**
 * Read and validate one snapshot file. Ownership and permissions are checked
 * (it holds provider keys), and an unreadable or malformed snapshot is null.
 * @param {string} backupPath
 * @returns {object | null}
 */
function readGrokByokBackup(backupPath) {
  const file = readPrivateText(backupPath, GROK_BYOK_BACKUP_MAX_BYTES);
  return file.state === "ok" ? parseGrokByokBackup(file.text) : null;
}

/** @param {string} text @returns {object | null} */
function parseGrokByokBackup(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || typeof value.path !== "string" || typeof value.raw !== "string") {
    return null;
  }
  const ownedClearedMarkers = value.ownedClearedMarkers ?? value.clearedKeys;
  return {
    path: value.path,
    raw: value.raw,
    syncHash: typeof value.syncHash === "string" ? value.syncHash : "",
    noop: value.noop === true,
    pendingImportHash: typeof value.pendingImportHash === "string" ? value.pendingImportHash : "",
    inheritedMarkers: Array.isArray(value.inheritedMarkers) ? value.inheritedMarkers.filter((key) => typeof key === "string") : [],
    ownedKeys: Array.isArray(value.ownedKeys) ? value.ownedKeys.filter((key) => typeof key === "string") : [],
    ownedClearedMarkers: Array.isArray(ownedClearedMarkers) ? ownedClearedMarkers.filter((key) => typeof key === "string") : [],
    userCleared: Array.isArray(value.userCleared) ? value.userCleared.filter((key) => typeof key === "string") : [],
    writtenHash: typeof value.writtenHash === "string" ? value.writtenHash : "",
    // Never let a tampered snapshot raise the store read ceiling past its cap.
    writtenBytes: Number.isFinite(value.writtenBytes) && value.writtenBytes > 0
      ? Math.min(Math.floor(value.writtenBytes), GROK_BYOK_STORE_READ_MAX_BYTES)
      : 0,
  };
}

// Even without a write, remember which routes came from the editor. A
// personal key added before a retry or disconnect must survive both.
function unwrittenWindowBackup(byokPath, raw, inheritedMarkers) {
  return {
    path: byokPath, raw, noop: true, inheritedMarkers,
    ownedKeys: [], ownedClearedMarkers: [], userCleared: [],
    writtenHash: sha256(raw), writtenBytes: Buffer.byteLength(raw),
  };
}

function serializeBackup(backup) {
  return JSON.stringify(backup, null, 2) + "\n";
}

function importedKeyHash(key, baseUrl) {
  return key && baseUrl ? sha256(JSON.stringify([key, baseUrl])) : "";
}

// Check the same fields that identified the original import. The provider
// toggle can change independently of the saved key and endpoint.
function matchesSavedImport(marker, prior, settings) {
  if (marker === "openAIKey") {
    return prior.openAIKey && prior.openAIKey === settings.openAIKey && prior.openAIBaseUrl === settings.openAIBaseUrl;
  }
  return marker === "azureApiKey" && prior.azureApiKey && prior.azureApiKey === settings.azureApiKey
    && prior.azureBaseUrl === settings.azureBaseUrl && prior.azureDeployment === settings.azureDeployment;
}

function remainingImports(guard, settings, localStatePath) {
  const imports = [];
  if (guard.pendingImportHash && guard.pendingImportHash === importedKeyHash(settings.openAIKey, settings.openAIBaseUrl)) {
    imports.push("openAIKey");
  }
  if (!guard.inheritedMarkers.length) return imports;
  const original = decodeGrokByok(guard.raw, { localStatePath });
  if (!original) return null;
  return imports.concat(guard.inheritedMarkers.filter((marker) => matchesSavedImport(marker, original.settings, settings)));
}

// Bind the last synced window bytes to the editor route. This is separate
// from writtenHash, which must retain evidence of unrelated user edits.
function fireworksSyncHash(text, apiKey, baseUrl) {
  return sha256(JSON.stringify([sha256(text), apiKey, baseUrl]));
}

/** Check an unchanged, owned store without decrypting it or opening the keychain. */
export function grokFireworksSyncCurrent({ home, dbPath, apiKey, baseUrl }) {
  const owner = readGrokByokOwner(home);
  if (owner?.dbPath !== path.resolve(dbPath)) return false;
  const backup = readGrokByokBackup(owner.backupPath);
  const byokPath = grokByokPath(home);
  if (!backup?.syncHash || backup.path !== path.resolve(byokPath)) return false;
  const store = readPrivateText(byokPath, GROK_BYOK_STORE_READ_MAX_BYTES);
  return store.state === "ok" && backup.syncHash === fireworksSyncHash(store.text, apiKey, baseUrl);
}

/** @param {string} home @param {{ dbPath: string, dataDir: string, backupPath: string }} record */
async function writeOwnerRecord(home, record) {
  await writePrivateJson(ownerRecordPath(home), record);
}

/**
 * Remove the owner record when it names `dbPath` (or, after a successful own
 * restore, when it is corrupt and can no longer identify its owner).
 * @param {string} home
 * @param {string} dbPath
 * @param {{ removeInvalid?: boolean }} [opts]
 */
async function releaseOwnerRecord(home, dbPath, { removeInvalid = false } = {}) {
  const result = inspectGrokByokOwner(home);
  if (result.state === "absent") {
    return;
  }
  if (result.state === "invalid" && !removeInvalid) {
    return;
  }
  if (result.state === "ok" && result.owner.dbPath !== dbPath) {
    return;
  }
  try {
    await unlinkIfExists(ownerRecordPath(home));
  } catch {
    // A leftover record is ignored once its snapshot is gone.
  }
}

/**
 * Release the recovery metadata retained by `disableGrokByOk({ keepRecovery: true })`
 * once the caller's editor restore has committed.
 * @param {{ home?: string, dataDir?: string, dbPath?: string }} [opts]
 * @returns {Promise<boolean>} false when the snapshot could not be removed
 */
export async function releaseGrokByokRecovery({ home = "", dataDir = "", dbPath = "" } = {}) {
  if (!home) {
    return false;
  }
  const resolvedDb = path.resolve(dbPath);
  const own = path.resolve(grokByokBackupPath(dataDir, dbPath));
  try {
    return await withGlobalConfigLock(home, async () => {
      const { owner } = inspectGrokByokOwner(home);
      if (owner && owner.dbPath !== resolvedDb && existsSync(owner.backupPath)) return false;
      const recorded = owner?.dbPath === resolvedDb ? path.resolve(owner.backupPath) : own;
      // A failed directory move can leave both copies. Keep the recorded
      // snapshot discoverable until the other copy is gone.
      if (own !== recorded && existsSync(own)) {
        const duplicate = readGrokByokBackup(own);
        if (duplicate?.path !== path.resolve(grokByokPath(home))) return false;
        await unlinkIfExists(own);
      }
      await unlinkIfExists(recorded);
      await releaseOwnerRecord(home, resolvedDb, { removeInvalid: true });
      return true;
    });
  } catch {
    return false;
  }
}

/** @param {string} dataDir @param {string} dbPath @returns {boolean} */
function hasNonOwnerMarker(dataDir, dbPath) {
  return Boolean(dataDir && dbPath) && existsSync(nonOwnerMarkerPath(dataDir, dbPath));
}

/**
 * The live owner of the shared store for a session on `resolvedDb`, or null.
 * An owner record whose snapshot is gone is stale; one whose database file was
 * deleted without `off` has its pending snapshot restored here and released,
 * so an orphaned snapshot never blocks later syncs.
 * @param {string} home
 * @param {string} resolvedDb
 * @returns {Promise<{
 *   owner: { dbPath: string, dataDir: string, backupPath: string } | null,
 *   blocked: boolean,
 * }>}
 */
async function resolveActiveOwner(home, resolvedDb) {
  const state = inspectGrokByokOwner(home);
  if (state.state === "absent") {
    return { owner: null, blocked: false };
  }
  if (state.state === "invalid") {
    // A corrupt record may be hiding a pending snapshot; fail closed.
    return { owner: null, blocked: true };
  }
  const owner = state.owner;
  if (!existsSync(owner.backupPath)) {
    await releaseOwnerRecord(home, owner.dbPath);
    return { owner: null, blocked: false };
  }
  if (owner.dbPath === resolvedDb || existsSync(owner.dbPath)) {
    return { owner, blocked: false };
  }
  // The owner's database file was deleted without `off`: finish its restore
  // before anyone else may claim the store. A failed restore keeps the owner
  // record so a retry (or uninstall) can still find the snapshot.
  const status = await disableGrokByok({
    home,
    dataDir: owner.dataDir,
    dbPath: owner.dbPath,
    localStatePath: localStatePathForDb(owner.dbPath),
    legacyStrip: "",
  }).catch(() => "unavailable");
  if (grokByokRestoreFailure(status)) {
    return { owner, blocked: true };
  }
  const still = readGrokByokOwner(home);
  if (still !== null && still.dbPath === owner.dbPath) {
    await releaseOwnerRecord(home, owner.dbPath);
  }
  return { owner: null, blocked: false };
}

/**
 * Sync the agent-window store during `on`: snapshot its pre-`on` bytes once
 * (the first time Nexus edits it), then write the patched settings.
 *
 * Never throws for a store that is missing, unreadable or unsealable — the
 * editor route `on` just wrote still works, and the caller reports the state.
 * @param {{
 *   home?: string,
 *   dataDir?: string,
 *   dbPath?: string,
 *   localStatePath?: string,
 *   patch: (settings: object) => object,
 *   ownedKeys: readonly string[],
 *   clearedKey?: string,
 *   repairFireworksOnly?: boolean,
 *   writeOwner?: typeof writeOwnerRecord,
 *   writeStore?: typeof writeGrokByok,
 *   editorDataDir?: string,
 *   priorRoute?: "" | { route: "fireworks" | "azure", apiKeyHash: string, baseUrl: string, deployment?: string },
 * }} opts
 *   A window route is inherited only if it matches the editor route Nexus
 *   can identify before this write. A different key may belong to the user.
 * @returns {Promise<"updated" | "synced" | "skipped" | "invalid-owner" | "owned" | "disabled" | "missing" | "unreadable" | "unavailable">}
 *   `skipped`: automatic repair found no eligible Fireworks route;
 *   `owned`: another routed database already owns the shared store's snapshot;
 *   `disabled`: the sync kill-switch or test gate is off.
 */
export async function enableGrokByok({
  home = "",
  dataDir = "",
  dbPath = "",
  localStatePath = "",
  patch,
  ownedKeys,
  clearedKey = "",
  repairFireworksOnly = false,
  writeOwner = writeOwnerRecord,
  writeStore = writeGrokByok,
  editorDataDir = "",
  priorRoute = "",
}) {
  if (!home || !grokByokSyncEnabled()) {
    return "disabled";
  }
  const byokPath = grokByokPath(home);
  const resolvedByok = path.resolve(byokPath);
  const resolvedDb = path.resolve(dbPath);
  const resolvedDataDir = path.resolve(dataDir);
  const ownBackupPath = grokByokBackupPath(dataDir, dbPath);
  const resolvedOwnBackup = path.resolve(ownBackupPath);
  const resolvedEditorDataDir = path.resolve(editorDataDir || dataDir);
  // Never create recovery metadata the owner-record reader would reject (or
  // probe a Windows network share the reader refuses to follow).
  if (!isSupportedOwnerPath(resolvedDataDir) || !isSupportedOwnerPath(resolvedDb)
    || !isSupportedOwnerPath(resolvedOwnBackup) || !isSupportedOwnerPath(resolvedEditorDataDir)) {
    return "unavailable";
  }
  const ownerState = inspectGrokByokOwner(home);
  if (ownerState.state === "invalid") {
    return "invalid-owner";
  }
  const record = ownerState.owner;
  const ownMarkerPath = nonOwnerMarkerPath(dataDir, dbPath);
  let previous = null;
  let adoptedBackupPath = null;
  if (existsSync(ownBackupPath)) {
    previous = readGrokByokBackup(ownBackupPath);
    if (previous === null || previous.path !== resolvedByok) {
      return "unavailable";
    }
  } else {
    // Same database, new --data-dir: adopt the snapshot the owner record
    // still points at instead of snapshotting Nexus's own settings again.
    if (record !== null && record.dbPath === resolvedDb && path.resolve(record.backupPath) !== resolvedOwnBackup
      && existsSync(record.backupPath)) {
      const adopted = readGrokByokBackup(record.backupPath);
      if (adopted === null || adopted.path !== resolvedByok) {
        // The only pre-on baseline this database has cannot be read: never
        // replace it with a snapshot of Nexus's own routed settings.
        return "unavailable";
      }
      previous = adopted;
      adoptedBackupPath = path.resolve(record.backupPath);
    }
  }
  if (previous !== null) {
    // Never replace a live owner's baseline with another database's
    // snapshot or a stale copy left by an interrupted directory move.
    if (record !== null && existsSync(record.backupPath)
      && (record.dbPath !== resolvedDb || path.resolve(record.backupPath) !== (adoptedBackupPath ?? resolvedOwnBackup))) {
      return "unavailable";
    }
  }
  // An automatic upgrade may not restore another database's orphaned
  // snapshot before checking which provider the window uses.
  const active = previous === null && !repairFireworksOnly
    ? await resolveActiveOwner(home, resolvedDb)
    : { owner: record && existsSync(record.backupPath) ? record : null, blocked: false };
  if (active.blocked) {
    return "unavailable";
  }
  const activeOwner = active.owner;
  if (previous === null && activeOwner !== null && activeOwner.dbPath !== resolvedDb) {
    if (hasNonOwnerMarker(dataDir, dbPath)) {
      return "owned";
    }
    // Another routed database owns the shared agent-window store; record
    // that we never wrote it so our `off` leaves it alone too. Without the
    // marker our later `off` could mistake the owner's restored personal
    // route for a legacy Nexus route, so failing to write it is a failure.
    try {
      await writePrivateJson(ownMarkerPath, { dbPath: resolvedDb });
    } catch {
      return "unavailable";
    }
    return "owned";
  }
  if (previous === null && hasNonOwnerMarker(dataDir, dbPath)) {
    // Automatic repair must not discard the marker for a personal window.
    if (repairFireworksOnly) return "owned";
    try {
      await unlinkIfExists(ownMarkerPath);
    } catch {
      return "unavailable";
    }
  }
  const store = readPrivateText(byokPath, Math.max(GROK_BYOK_STORE_READ_MAX_BYTES, previous?.writtenBytes ?? 0));
  if (store.state === "missing") {
    return "missing";
  }
  if (store.state === "unreadable") {
    return "unreadable";
  }
  const decoded = decodeGrokByok(store.text, { localStatePath });
  if (decoded === null) {
    return "unreadable";
  }
  // The app can reset the OpenAI toggle on a stale Fireworks route. An
  // explicit clear or a different provider selection takes precedence.
  if (repairFireworksOnly && (!isNexusFireworksSettings(decoded.settings)
    || decoded.settings.useAzure || decoded.settings.useBedrock
    || clearedKeysOf(decoded.settings).includes(clearedKey))) {
    return "skipped";
  }
  const next = patch(decoded.settings);
  const equal = isDeepStrictEqual(next, decoded.settings);
  if (previous !== null && equal) {
    // Refresh the check after an unrelated edit without claiming that
    // Nexus wrote the edited settings or changing the restore baseline.
    if (clearedKey === "openAIKey" && record?.dbPath === resolvedDb) {
      const syncHash = fireworksSyncHash(store.text, next.openAIKey, next.openAIBaseUrl);
      if (syncHash !== previous.syncHash && path.resolve(record.backupPath) === (adoptedBackupPath ?? resolvedOwnBackup)) {
        try {
          await withGlobalConfigLock(home, async () => {
            const owner = readGrokByokOwner(home);
            if (owner?.dbPath === resolvedDb && owner.backupPath === record.backupPath
              && isDeepStrictEqual(previous, readGrokByokBackup(owner.backupPath))) {
              await writePrivateJson(owner.backupPath, { ...previous, syncHash });
            }
          });
        } catch {
          return "unavailable";
        }
      }
    }
    return "synced";
  }
  const baseline = previous !== null && !previous.noop ? previous : null;
  let text = store.text;
  if (!equal) {
    try {
      text = encodeGrokByok(next, { localStatePath });
    } catch {
      return "unavailable";
    }
  }
  const markers = clearedKey ? [clearedKey] : [];
  const bytes = Buffer.byteLength(text);
  let backup;
  if (baseline === null) {
    const prior = previous?.noop ? null : normalizeEditorRoute(priorRoute);
    const matches = prior && matchingEditorFields(decoded.settings, prior);
    const inheritedMarkers = previous?.noop ? remainingImports(previous, decoded.settings, localStatePath) : [];
    if (inheritedMarkers === null) return "unreadable";
    // Grok Build can reset the toggle after importing the editor's key and endpoint.
    if (matches?.openAI && (prior.route === "azure" || isNexusFireworksSettings(decoded.settings))) {
      inheritedMarkers.push("openAIKey");
    }
    if (matches?.azure) inheritedMarkers.push("azureApiKey");
    if (equal) {
      backup = unwrittenWindowBackup(resolvedByok, store.text, inheritedMarkers);
    } else {
      const inheritedKeys = Object.keys(PROVIDER_MARKER).filter((key) => inheritedMarkers.includes(PROVIDER_MARKER[key]));
      backup = {
        path: resolvedByok,
        raw: store.text,
        noop: false,
        inheritedMarkers,
        ownedKeys: [...new Set([...ownedKeys, ...inheritedKeys])],
        // An imported provider may still be untouched by the chosen route.
        ownedClearedMarkers: markers,
        userCleared: [],
        writtenHash: sha256(text),
        writtenBytes: bytes,
      };
    }
  } else {
    // Only advance the "what Nexus wrote" hash while the store is still what
    // Nexus last wrote (or the untouched original). If the app changed it in
    // between, keep the old hash so `off` takes the revert-owned-keys path
    // and preserves those other edits.
    const unchangedSinceWrite = store.text === baseline.raw || sha256(store.text) === baseline.writtenHash;
    // Switching providers can expose a marker that predates Nexus.
    // A newly added marker, or one Nexus removed earlier, is a user clear.
    const userCleared = new Set(baseline.userCleared);
    const providerMarkers = new Set([...baseline.ownedKeys, ...ownedKeys].map((key) => PROVIDER_MARKER[key]));
    let originalCleared;
    for (const marker of clearedKeysOf(decoded.settings)) {
      if (!providerMarkers.has(marker)) continue;
      if (!baseline.ownedClearedMarkers.includes(marker)) {
        if (!originalCleared) {
          const original = decodeGrokByok(baseline.raw, { localStatePath });
          if (!original) return "unreadable";
          originalCleared = clearedKeysOf(original.settings);
        }
        if (originalCleared.includes(marker)) continue;
      }
      userCleared.add(marker);
    }
    backup = {
      path: resolvedByok,
      raw: baseline.raw,
      noop: false,
      inheritedMarkers: baseline.inheritedMarkers,
      ownedKeys: [...new Set([...baseline.ownedKeys, ...ownedKeys])],
      ownedClearedMarkers: [...new Set([...baseline.ownedClearedMarkers, ...markers])],
      userCleared: [...userCleared],
      writtenHash: unchangedSinceWrite ? sha256(text) : baseline.writtenHash,
      writtenBytes: Math.max(baseline.writtenBytes, bytes),
    };
  }
  if (clearedKey === "openAIKey") {
    backup.syncHash = fireworksSyncHash(text, next.openAIKey, next.openAIBaseUrl);
  }
  try {
    // Serialize publication with other writers and cleanup. The app's
    // keychain and all encryption work stay outside this short section.
    return await withGlobalConfigLock(home, async () => {
      const current = inspectGrokByokOwner(home);
      if (current.state === "invalid") return "invalid-owner";
      if (current.owner && existsSync(current.owner.backupPath)
        && (current.owner.dbPath !== resolvedDb
          || path.resolve(current.owner.backupPath) !== (adoptedBackupPath ?? resolvedOwnBackup))) {
        return "unavailable";
      }
      const fresh = previous === null || adoptedBackupPath !== null;
      if (fresh && existsSync(ownBackupPath)) return "unavailable";
      // Keep the exact previous bytes, including fields from older snapshots.
      const previousText = previous
        ? readPrivateFileIfExists(adoptedBackupPath ?? ownBackupPath, { maxBytes: GROK_BYOK_BACKUP_MAX_BYTES })
        : null;
      if (previous && (previousText === null || !isDeepStrictEqual(previous, parseGrokByokBackup(previousText)))) {
        return "unavailable";
      }
      if (readPrivateText(byokPath, GROK_BYOK_STORE_READ_MAX_BYTES).text !== store.text) return "unavailable";
      // User clears observed before this attempt survive a rollback, even
      // if the app later deletes the window file before disconnecting.
      const rollbackText = baseline && backup.userCleared.length > baseline.userCleared.length
        ? serializeBackup({ ...JSON.parse(previousText), userCleared: backup.userCleared })
        : previousText;
      const backupText = serializeBackup(backup);
      const rollbackSnapshot = async (priorText) => {
        if (readPrivateText(ownBackupPath, GROK_BYOK_BACKUP_MAX_BYTES).text !== backupText) return;
        if (priorText === null) await unlinkIfExists(ownBackupPath);
        else await writePrivateFileAtomic(ownBackupPath, priorText, { mode: 0o600 });
      };
      await writePrivateFileAtomic(ownBackupPath, backupText, { mode: 0o600 });
      let confirmed = false;
      try {
        await writeOwner(home, {
          dbPath: resolvedDb,
          dataDir: resolvedDataDir,
          backupPath: resolvedOwnBackup,
          editorDataDir: resolvedEditorDataDir,
        });
        const owner = readGrokByokOwner(home);
        confirmed = owner?.dbPath === resolvedDb && path.resolve(owner.backupPath) === resolvedOwnBackup;
        if (!confirmed) return "unavailable";
      } finally {
        // A failed claim never wrote the window. An adopted snapshot is
        // still at its source until the destination owner is confirmed.
        if (!confirmed) await rollbackSnapshot(fresh ? null : rollbackText);
      }
      if (adoptedBackupPath !== null) {
        try {
          await unlinkIfExists(adoptedBackupPath);
        } catch {
          // Keep the original baseline reachable if the move cannot finish.
          await writeOwnerRecord(home, record);
          await unlinkIfExists(ownBackupPath);
          return "unavailable";
        }
      }
      if (!equal) {
        try {
          await writeStore(byokPath, text);
        } catch {
          // Only undo a provider switch when the window provably did not
          // change. A write can throw after committing the new settings.
          if (readPrivateText(byokPath, GROK_BYOK_STORE_READ_MAX_BYTES).text === store.text) {
            // Only a prior window write needs rollback. Otherwise the
            // editor may now offer a different key for first launch.
            if (baseline !== null) {
              await rollbackSnapshot(rollbackText);
            } else {
              const guard = unwrittenWindowBackup(resolvedByok, store.text, backup.inheritedMarkers);
              // The app may still import the editor route into an empty
              // OpenAI slot on launch, including for an Azure editor.
              if (!decoded.settings.openAIKey && !clearedKeysOf(decoded.settings).includes("openAIKey")) {
                guard.pendingImportHash = clearedKey === "azureApiKey"
                  ? importedKeyHash(next.azureApiKey, next.azureBaseUrl)
                  : importedKeyHash(next.openAIKey, next.openAIBaseUrl);
              }
              await rollbackSnapshot(serializeBackup(guard));
            }
          }
          return "unavailable";
        }
      }
      return equal ? "synced" : "updated";
    });
  } catch {
    return "unavailable";
  }
}

/**
 * Put the agent-window store back during `off`:
 * - with a snapshot: restore its bytes when untouched since Nexus wrote it
 *   (or deleted while routed); if the app or the user changed it while routed,
 *   revert only the keys and `clearedKeys` markers Nexus owned. Providers the
 *   user cleared while routed stay cleared; provider groups inherited from the
 *   routed editor are disconnected rather than restored, while the user's
 *   other providers in the snapshot come back. If Nexus never wrote
 *   the window, remove only imports that still match the saved route;
 * - without a snapshot: strip the route Nexus writes only when the store's
 *   active route is exactly the one the caller recorded (`legacyStrip`: its
 *   route, key fingerprint, endpoint and any native Azure deployment) — a user's own
 *   setup at the same endpoint is left alone. A session that was a non-owner
 *   for another database's snapshot, or while another database still owns
 *   it, leaves the store untouched.
 *
 * Never throws; "unreadable" / "unavailable" mean a pending restore could not
 * run and the snapshot was kept for a retry, and "blocked" means the sync
 * kill-switch stopped a pending restore. Only an explicit off may defer
 * a restore that remains discoverable through the owner record.
 * @param {{
 *   home?: string,
 *   dataDir?: string,
 *   dbPath?: string,
 *   localStatePath?: string,
 *   legacyStrip?: "" | { route: "fireworks" | "azure", apiKeyHash: string, baseUrl: string, deployment?: string },
 *   keepRecovery?: boolean,
 *   deferIfDisabled?: boolean,
 *   onAzureDisabled?: () => void,
 * }} [opts]
 *   `keepRecovery` restores the store but leaves the snapshot and owner record
 *   for {@link releaseGrokByokRecovery}, so a caller with a second write (the
 *   editor database) keeps recovery metadata until that write commits.
 * @returns {Promise<"restored" | "stripped" | "none" | "unreadable" | "unavailable" | "blocked" | "invalid-owner" | "deferred">}
 */
export async function disableGrokByok({
  home = "",
  dataDir = "",
  dbPath = "",
  localStatePath = "",
  legacyStrip = "",
  keepRecovery = false,
  deferIfDisabled = false,
  onAzureDisabled,
} = {}) {
  if (!home) {
    return "none";
  }
  const byokPath = grokByokPath(home);
  const resolvedByok = path.resolve(byokPath);
  const resolvedDb = path.resolve(dbPath);
  const resolvedDataDir = path.resolve(dataDir);
  if (!isSupportedOwnerPath(resolvedDataDir) || !isSupportedOwnerPath(resolvedDb)) {
    return "none";
  }
  const ownerState = inspectGrokByokOwner(home);
  const record = ownerState.owner;
  const ownBackupPath = grokByokBackupPath(dataDir, dbPath);
  const ownMarkerPath = nonOwnerMarkerPath(dataDir, dbPath);
  // Use the recorded owner first if a directory move left duplicate snapshots.
  const activeBackupPath = record?.dbPath === resolvedDb && existsSync(record.backupPath)
    ? path.resolve(record.backupPath) : ownBackupPath;
  const backupExpected = existsSync(activeBackupPath);
  const backup = backupExpected ? readGrokByokBackup(activeBackupPath) : null;
  if (ownerState.state === "invalid" && (backup === null || !grokByokSyncEnabled())) {
    // A corrupt owner record may hide a pending snapshot; do not tear down.
    return "invalid-owner";
  }
  if (backupExpected && (backup === null || backup.path !== resolvedByok)) {
    return grokByokSyncEnabled() ? "unreadable" : "blocked";
  }
  if (!grokByokSyncEnabled()) {
    if (backup === null) return "none";
    if (deferIfDisabled && grokByokTestGateAllowsSync(process.env)
      && record?.dbPath === resolvedDb && path.resolve(record.backupPath) === path.resolve(activeBackupPath)) {
      return "deferred";
    }
    return "blocked";
  }
  const finish = () => keepRecovery || releaseGrokByokRecovery({ home, dataDir, dbPath });

  if (backup !== null) {
    if (record !== null && record.dbPath !== resolvedDb && existsSync(record.backupPath)) {
      // Another database took ownership after this snapshot was written (two
      // sessions raced): never roll back the live owner's route.
      return "none";
    }
    if (backup.noop && !backup.inheritedMarkers.length && !backup.pendingImportHash) {
      return await finish() ? "restored" : "unavailable";
    }
    const store = readPrivateText(byokPath, Math.max(GROK_BYOK_STORE_READ_MAX_BYTES, backup.writtenBytes));
    if (store.state === "unreadable") {
      return "unreadable";
    }
    if (store.state === "missing") {
      if (backup.noop) return await finish() ? "restored" : "unavailable";
      try {
        if (backup.inheritedMarkers.length === 0 && backup.userCleared.length === 0) {
          await writeGrokByok(byokPath, backup.raw);
        } else {
          // The app deleted the store while routed. Restore the user's other
          // providers from the baseline, but never reconnect an inherited
          // Nexus route or a provider the user cleared while routed.
          const decodedOriginal = decodeGrokByok(backup.raw, { localStatePath });
          if (decodedOriginal === null) {
            return "unreadable";
          }
          const inherited = new Set(backup.inheritedMarkers);
          const userCleared = new Set(backup.userCleared);
          const next = { ...decodedOriginal.settings };
          for (const key of backup.ownedKeys) {
            const marker = PROVIDER_MARKER[key];
            if (marker !== undefined && (inherited.has(marker) || userCleared.has(marker))) {
              delete next[key];
            }
          }
          if (userCleared.size > 0) {
            const cleared = new Set(clearedKeysOf(next));
            for (const marker of userCleared) {
              cleared.add(marker);
            }
            next.clearedKeys = [...cleared];
          }
          await writeGrokByok(byokPath, encodeGrokByok(next, { localStatePath }));
        }
      } catch {
        return "unavailable";
      }
      return await finish() ? "restored" : "unavailable";
    }

    // A provider the user cleared while routed must go through the revert
    // path even if a later re-on happened to produce the same bytes Nexus
    // wrote the first time.
    const untouched = backup.userCleared.length === 0
      && (store.text === backup.raw || sha256(store.text) === backup.writtenHash);
    if (backup.inheritedMarkers.length === 0 && untouched) {
      // If the first write failed and no import arrived, the original
      // file is already in place and may still be read-only.
      if (!backup.noop) {
        try {
          await writeGrokByok(byokPath, backup.raw);
        } catch {
          return "unavailable";
        }
      }
      return await finish() ? "restored" : "unavailable";
    }

    const current = decodeGrokByok(store.text, { localStatePath });
    if (current === null) {
      return "unreadable";
    }
    if (backup.noop) {
      const imports = remainingImports(backup, current.settings, localStatePath);
      if (imports === null) return "unreadable";
      if (imports.length) {
        const next = { ...current.settings };
        for (const [key, marker] of Object.entries(PROVIDER_MARKER)) {
          if (imports.includes(marker)) delete next[key];
        }
        try {
          await writeGrokByok(byokPath, encodeGrokByok(next, { localStatePath }));
        } catch {
          return "unavailable";
        }
      }
      return await finish() ? "restored" : "unavailable";
    }
    const decodedOriginal = decodeGrokByok(backup.raw, { localStatePath });
    if (decodedOriginal === null) {
      return "unreadable";
    }
    const original = decodedOriginal.settings;
    const inherited = new Set(backup.inheritedMarkers);
    const markers = new Set(backup.ownedClearedMarkers);
    const originalCleared = clearedKeysOf(original).filter((marker) => !inherited.has(marker));
    const currentCleared = clearedKeysOf(current.settings);
    // Nexus's write always removes the markers it owns, so any of them back in
    // the store was re-added after that write: the user cleared the provider
    // again while routed and it must stay cleared. A re-on records those
    // markers in `userCleared` before removing them again.
    // A newly cleared secondary provider also wins over a saved toggle.
    // For example, Fireworks owns useAzure but leaves the Azure key alone.
    const clearedByUser = new Set(backup.userCleared);
    for (const marker of currentCleared) {
      if (markers.has(marker) || !originalCleared.includes(marker)) clearedByUser.add(marker);
    }
    const next = { ...current.settings };
    let azureReplacementDisabled = false;
    for (const key of backup.ownedKeys) {
      const marker = PROVIDER_MARKER[key];
      // A provider switch can leave the old imported key untouched. If
      // the user replaced it since then, Nexus never owned the new one.
      if (inherited.has(marker) && !markers.has(marker) && !matchesSavedImport(marker, original, current.settings)) {
        if (key === "useAzure" && next.azureApiKey && next.useAzure === false && !clearedByUser.has(marker)) {
          azureReplacementDisabled = true;
        }
        continue;
      }
      if (marker !== undefined && (clearedByUser.has(marker) || inherited.has(marker))) {
        delete next[key];
        continue;
      }
      if (Object.hasOwn(original, key)) {
        next[key] = original[key];
      } else {
        delete next[key];
      }
    }
    // `clearedKeys` is a shared list: restore only the provider markers Nexus
    // removed (never an inherited provider's marker), keeping any the user
    // added while routed.
    const nextCleared = currentCleared.filter((key) => !(markers.has(key) && !clearedByUser.has(key)));
    for (const marker of markers) {
      if (clearedByUser.has(marker)) {
        if (!nextCleared.includes(marker)) {
          nextCleared.push(marker);
        }
      } else if (originalCleared.includes(marker)) {
        nextCleared.push(marker);
      }
    }
    const dedupedCleared = [...new Set(nextCleared)];
    if (dedupedCleared.length > 0) {
      next.clearedKeys = dedupedCleared;
    } else {
      delete next.clearedKeys;
    }
    let text;
    try {
      text = encodeGrokByok(next, { localStatePath });
    } catch {
      return "unavailable";
    }
    try {
      await writeGrokByok(byokPath, text);
    } catch {
      return "unavailable";
    }
    if (!await finish()) return "unavailable";
    if (azureReplacementDisabled) {
      try {
        onAzureDisabled?.();
      } catch {
        // A notification failure must not block the editor restore.
      }
    }
    return "restored";
  }

  if (hasNonOwnerMarker(dataDir, dbPath)) {
    await unlinkIfExists(ownMarkerPath).catch(() => {});
    return "none";
  }
  const active = await resolveActiveOwner(home, resolvedDb);
  if (active.blocked || (active.owner !== null && active.owner.dbPath !== resolvedDb)) {
    return "none";
  }
  const strip = normalizeEditorRoute(legacyStrip);
  if (strip === null) {
    return "none";
  }
  const store = readPrivateText(byokPath, GROK_BYOK_STORE_READ_MAX_BYTES);
  if (store.state === "missing") {
    return "none";
  }
  if (store.state === "unreadable") {
    return "unreadable";
  }
  const decoded = decodeGrokByok(store.text, { localStatePath });
  if (decoded === null) {
    return "unreadable";
  }
  const matches = matchingEditorFields(decoded.settings, strip);
  if (!matches.openAI && !matches.azure) return "none";
  const next = { ...decoded.settings };
  if (matches.openAI) Object.assign(next, { openAIKey: "", useOpenAIKey: false, openAIBaseUrl: null });
  if (matches.azure) Object.assign(next, { azureApiKey: "", azureBaseUrl: "", azureDeployment: "", useAzure: false });
  let text;
  try {
    text = encodeGrokByok(next, { localStatePath });
  } catch {
    return "unavailable";
  }
  try {
    await writeGrokByok(byokPath, text);
  } catch {
    return "unavailable";
  }
  return "stripped";
}
