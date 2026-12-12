import { ensurePrivateParent } from "../../io/private-files.mjs";
import { writeFileAtomic } from "../../io/atomic-write.mjs";
import { readRawSnapshotIfExists, writeRawSnapshot } from "../../io/raw-snapshot.mjs";
import { createHash } from "node:crypto";
import { mkdir, unlink } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import {
  defaultMainModel,
  dropRetiredModelId,
  isAutoInstantModelId,
  shortFireworksModelRef,
  FIREWORKS_OPENAI_BASE_URL,
} from "../../fireworks/model-id.mjs";
import { isFirerouterModelPattern } from "../../fireworks/model-specs.mjs";
import { isModelInCatalog } from "../../fireworks/model-access.mjs";
import { readJsonIfExists, writeJson } from "../../io/json.mjs";
import {
  isFireworksShapedKey,
  MISSING_FIREWORKS_API_KEY_MESSAGE,
} from "../../keys/key-type.mjs";
import { readRawIfExists } from "../opencode/core.mjs";
import { parseToml } from "./toml.mjs";
import {
  patchCodexProviderAuthRaw,
  patchFireconnectRoutingRaw,
  repairDuplicateCodexHttpHeadersRaw,
  stripFireconnectRoutingRaw,
} from "./toml-patch.mjs";
import {
  addCodexSelectedModel,
  buildCodexCatalogFromSnapshot,
  codexCatalogContainsModel,
  codexModelExclusionReason,
  codexModelRef,
  codexModelSlug,
  isCodexFireworksPickerRow,
  isCodexOpenaiModelSlug,
  isCodexSignInGptCandidate,
  isCodexStaleFirerouterRow,
  isUnverifiedCodexSignInRow,
  refreshCodexCatalogRows,
  withCodexAutoRows,
  withCodexConstantFields,
  withCodexSignInRows,
} from "./catalog.mjs";
import {
  loadServerlessCatalog,
  preferLatestAliases,
} from "../../fireworks/models.mjs";
import {
  getServerlessCatalogSnapshot,
} from "../../fireworks/serverless-catalog-cache.mjs";
import { AZURE_API_KEY_ENV } from "../../fireworks/azure-core.mjs";
import { mergeFireconnectTelemetryHeaders } from "../../telemetry/request-headers.mjs";
import {
  ANTHROPIC_BYOK_HEADER,
  NEXUS_PROVIDERS_HEADER,
  omitHeaders,
  OPENAI_BYOK_HEADER,
  withoutHeaders,
} from "../../firerouter/core.mjs";
import { activeAccountResidency, fireworksInferenceUrl, isFireworksInferenceUrl } from "../../fireworks/residency.mjs";
import { canInstallCodexPet, codexPetDir, installCodexPet, removeCodexPet, selectsCodexPet } from "./pet-patch.mjs";
import {
  codexHooksPathFor,
  codexRateHookInstallWarning,
  installCodexRateHookWithStatus,
  removeCodexRateHook,
  removeCodexRateHookWithBestBackup,
  removeCustomCodexRateHooks,
} from "./rate-hook.mjs";
import { applyCachedBoostToPet, codexUltrafastCacheWarning } from "./ultrafast.mjs";
import { hasCodexUltrafast } from "./ultrafast-patch.mjs";
import { codexNexusKeyExport, codexUsesKeyExport } from "./key-export.mjs";
import { FIREWORKS_API_KEY_KEYCHAIN_REF } from "../../config/global-config.mjs";
export { printCodexRestartHint } from "../../cli/messages.mjs";
export { codexUsesKeyExport };

export const CODEX_CONFIG_RELATIVE_PATH = ".codex/config.toml";
export const CODEX_DATA_RELATIVE_DIR = ".nexus/codex";
export const CODEX_CATALOG_RELATIVE_PATH = ".codex/fireworks-model-catalog.json";
export const CODEX_CATALOG_TOML_REF = `~/${CODEX_CATALOG_RELATIVE_PATH}`;
export const CODEX_FIREWORKS_PROVIDER_ID = "fireworks-ai";
export const CODEX_FIREWORKS_BASE_URL = FIREWORKS_OPENAI_BASE_URL;
export const CODEX_API_KEY_ENV_REF = "{env:FIREWORKS_API_KEY}";
export const CODEX_PROVIDER_TABLE = `model_providers.${CODEX_FIREWORKS_PROVIDER_ID}`;
// Foundry routing written by releases before Codex CLI 0.160 removed
// `wire_api = "chat"`. Nexus no longer writes it, but still owns it so
// `status` reports it and `off`/`uninstall` restore the pre-Nexus config.
export const CODEX_AZURE_PROVIDER_ID = "fireworks-azure";
export const CODEX_AZURE_PROVIDER_TABLE = `model_providers.${CODEX_AZURE_PROVIDER_ID}`;
export const CODEX_AZURE_API_KEY_ENV_REF = `{env:${AZURE_API_KEY_ENV}}`;
// In ChatGPT-login mode, Codex signs in with ChatGPT and sends that login as
// Authorization, so the Fireworks key moves to this header. FireRouter can use
// the ChatGPT login for GPT turns.
export const CODEX_CHATGPT_FIREWORKS_KEY_HEADER = "x-fireworks-api-key";
// What a first `codex on` selects: the `auto` mix. FireRouter selections
// are rejected at admission; stored ones are migrated off on re-`on`.
export const CODEX_DEFAULT_MODEL = defaultMainModel();
// Provider-key headers earlier releases wrote into the gateway provider. Codex's
// own sign-in pays for GPT turns now, so `on` removes them.
const CODEX_PROVIDER_KEY_HEADERS = Object.freeze([ANTHROPIC_BYOK_HEADER, OPENAI_BYOK_HEADER]);
// Headers `on` rebuilds from the current Nexus settings on every run, so a
// stale value (e.g. after `nexus auto --reset`) must not survive a re-`on`.
const CODEX_REBUILT_HEADERS = Object.freeze([...CODEX_PROVIDER_KEY_HEADERS, NEXUS_PROVIDERS_HEADER]);

export function codexConfigPath(home, configPath = "") {
  return configPath || path.join(home, CODEX_CONFIG_RELATIVE_PATH);
}

export function codexDataDir(home, dataDir = "") {
  return dataDir || path.join(home, CODEX_DATA_RELATIVE_DIR);
}

export function codexCatalogPath(home, catalogPath = "") {
  return catalogPath || path.join(home, CODEX_CATALOG_RELATIVE_PATH);
}

/** A short tag for one Codex config, so files for several `CODEX_HOME`s don't collide. */
function configTag(configPath) {
  return createHash("sha256").update(path.resolve(configPath)).digest("hex").slice(0, 16);
}

export function codexBackupPath(dataDir, configPath) {
  return path.join(dataDir, `config-backup.${configTag(configPath)}.json`);
}

/**
 * Where the Ultra-fast status server caches the last boost status for the
 * Codex config at `configPath`. In Nexus's own data folder, not the pet
 * folder: `off` deletes the pet folder, and the cache must survive an
 * `off` then `on` so `on` can put the boost pet in place before Codex starts.
 */
export function codexUltrafastCachePath(dataDir, configPath) {
  // Absolute: Codex starts the server in its own working folder.
  return path.resolve(dataDir, `ultrafast-status.${configTag(configPath)}.json`);
}

function emptyTomlDoc() {
  return { root: {}, tables: {} };
}

function readTomlDoc(raw) {
  if (!raw.trim()) {
    return emptyTomlDoc();
  }
  return parseToml(raw);
}

/**
 * Parse config.toml. A file that is invalid only inside Nexus's tables (a key
 * defined twice, which Codex reports as "duplicate key") is repaired in memory:
 * - `"headers"`: the provider defines `http_headers` both inline and as a
 *   sub-table, as an earlier key rotation left it. The sub-table is dropped;
 *   the inline line holds the key Nexus wrote last, and the saved model stays.
 * - `"stripped"`: any other duplicate. Nexus's tables are removed, so only
 *   `on` and `off`, which rewrite them, can use the result.
 * @param {string} configPath
 * @param {string} raw
 * @returns {{
 *   raw: string,
 *   doc: { root: Record<string, unknown>, tables: Record<string, Record<string, unknown>> },
 *   repair: "headers" | "stripped" | null,
 * }}
 */
function readCodexConfigDoc(configPath, raw) {
  try {
    return { raw, doc: readTomlDoc(raw), repair: null };
  } catch (error) {
    const headersRepaired = repairDuplicateCodexHttpHeadersRaw(raw);
    if (headersRepaired !== raw) {
      try {
        return { raw: headersRepaired, doc: readTomlDoc(headersRepaired), repair: "headers" };
      } catch {
        // Fall through to removing every Nexus table.
      }
    }
    const stripped = stripFireconnectRoutingRaw(raw, { stripRootRouting: true });
    try {
      return { raw: stripped, doc: readTomlDoc(stripped), repair: "stripped" };
    } catch {
      throw new Error(`${configPath} is not valid TOML: ${error.message}. Fix that line, then re-run this command.`);
    }
  }
}

/**
 * {@link readCodexConfigDoc} for callers that patch the provider table in place
 * (key rotation, saved-key removal). Those need the table, so a file only
 * `on` can repair is an error.
 * @param {string} configPath
 * @param {string} raw
 */
function readCodexConfigDocForPatch(configPath, raw) {
  const read = readCodexConfigDoc(configPath, raw);
  if (read.repair === "stripped") {
    throw new Error(`${configPath} defines Nexus's Fireworks settings twice. Run 'nexus codex on' to repair it.`);
  }
  return read;
}

/**
 * Throw unless `raw` parses: Codex and the ChatGPT app refuse to start on an
 * invalid config.toml.
 * @param {string} configPath
 * @param {string} raw
 */
function assertCodexConfigWritable(configPath, raw) {
  try {
    parseToml(raw);
  } catch (error) {
    throw new Error(
      `Left ${configPath} unchanged: the update would make it invalid TOML (${error.reason ?? error.message}). `
      + `Remove the fireworks-ai entries under model_providers from that file, then re-run 'nexus codex on'.`,
    );
  }
}

/**
 * @param {string} configPath
 * @param {string} raw
 * @param {{ mode?: number }} [options]
 */
async function writeCodexConfig(configPath, raw, options) {
  assertCodexConfigWritable(configPath, raw);
  await writeFileAtomic(configPath, raw, options);
}

/**
 * The Fireworks key a ChatGPT-login provider table carries in its headers, or ""
 * when the table is not in that mode.
 * @param {Record<string, unknown> | undefined} table
 */
export function codexChatgptLoginFireworksKey(table) {
  if (!table || table.requires_openai_auth !== true) {
    return "";
  }
  const headers = table.http_headers && typeof table.http_headers === "object"
    ? table.http_headers
    : {};
  const entry = Object.entries(headers).find(
    ([name]) => name.toLowerCase() === CODEX_CHATGPT_FIREWORKS_KEY_HEADER,
  );
  return typeof entry?.[1] === "string" ? entry[1].trim() : "";
}

/**
 * Whether the Codex config at `configPath` routes to Fireworks with Nexus's
 * key export, so Codex reads the stored key itself. Never rejects.
 * @param {string} configPath
 */
export async function codexConfigUsesKeyExport(configPath) {
  try {
    const { doc } = await readCodexTomlIfExists(configPath);
    return fireconnectManagedVariant(doc) === "fireworks" && codexUsesKeyExport(doc.tables[CODEX_PROVIDER_TABLE]);
  } catch {
    return false;
  }
}

/**
 * Whether the provider table is in Codex's ChatGPT-login mode with the
 * Fireworks key either in its header or fetched by Nexus's key export.
 * @param {Record<string, unknown> | undefined} table
 */
export function codexChatgptLoginTable(table) {
  return Boolean(codexChatgptLoginFireworksKey(table)) || codexUsesKeyExport(table);
}

function isManagedProviderTable(table) {
  return table
    && isFireworksInferenceUrl(table.base_url, CODEX_FIREWORKS_BASE_URL)
    && (table.env_key === "FIREWORKS_API_KEY"
      || typeof table.experimental_bearer_token === "string"
      || codexChatgptLoginTable(table));
}

/**
 * `headers` with the Fireworks key header set to `key`, dropping any other
 * casing of the name so it is sent once.
 * @param {unknown} headers
 * @param {string} key
 */
function withChatgptLoginFireworksKey(headers, key) {
  return {
    ...withoutHeaders(headers, [CODEX_CHATGPT_FIREWORKS_KEY_HEADER]),
    [CODEX_CHATGPT_FIREWORKS_KEY_HEADER]: key,
  };
}

/**
 * Which Nexus-managed provider, if any, owns routing in this doc. The
 * `firerouter` model is served on the normal Fireworks gateway provider, so it
 * reports "fireworks" with model `firerouter` — not a distinct variant.
 * "azure" is only ever a legacy Foundry routing (see CODEX_AZURE_PROVIDER_ID).
 * @param {{ root: Record<string, unknown>, tables: Record<string, Record<string, unknown>> }} doc
 * @returns {"fireworks" | "azure" | null}
 */
export function fireconnectManagedVariant(doc) {
  if (doc.root.model_provider === CODEX_FIREWORKS_PROVIDER_ID
    && typeof doc.root.model === "string"
    && doc.root.model.trim().length > 0
    && isManagedProviderTable(doc.tables[CODEX_PROVIDER_TABLE])) {
    return "fireworks";
  }
  if (doc.root.model_provider === CODEX_AZURE_PROVIDER_ID
    && doc.tables[CODEX_AZURE_PROVIDER_TABLE]) {
    return "azure";
  }
  return null;
}

/**
 * Nexus owns routing when root model_provider points at one of our
 * provider tables (Fireworks gateway or legacy Azure/Foundry).
 * @param {{ root: Record<string, unknown>, tables: Record<string, Record<string, unknown>> }} doc
 */
export function fireconnectManaged(doc) {
  return fireconnectManagedVariant(doc) !== null;
}

/**
 * @param {{ root: Record<string, unknown>, tables: Record<string, Record<string, unknown>> }} doc
 */
export function codexCurrentModelId(doc) {
  const variant = fireconnectManagedVariant(doc);
  if (!variant) {
    return null;
  }
  const model = doc.root.model;
  if (typeof model !== "string") {
    return null;
  }
  if (variant === "azure") {
    // Foundry deployment names are used verbatim — no accounts/ prefix.
    return model;
  }
  // Codex names the auto mix `nexus/auto`; Nexus reports it as `auto`.
  return codexModelRef(model);
}

/**
 * @param {{ root: Record<string, unknown>, tables: Record<string, Record<string, unknown>> }} doc
 */
export function codexStoredAuthRef(doc) {
  const variant = fireconnectManagedVariant(doc);
  if (!variant) {
    return "";
  }
  const provider = variant === "azure"
    ? doc.tables[CODEX_AZURE_PROVIDER_TABLE]
    : doc.tables[CODEX_PROVIDER_TABLE];
  const bearer = provider.experimental_bearer_token;
  if (typeof bearer === "string" && bearer.trim()) {
    return bearer.trim();
  }
  if (variant === "fireworks") {
    const headerKey = codexChatgptLoginFireworksKey(provider);
    if (headerKey) {
      return headerKey;
    }
    if (codexUsesKeyExport(provider)) {
      return FIREWORKS_API_KEY_KEYCHAIN_REF;
    }
  }
  if (variant === "azure" && provider.env_key === AZURE_API_KEY_ENV) {
    return CODEX_AZURE_API_KEY_ENV_REF;
  }
  if (provider.env_key === "FIREWORKS_API_KEY") {
    return CODEX_API_KEY_ENV_REF;
  }
  return "";
}

/**
 * @param {string} storedRef
 */
export function effectiveCodexApiKey(storedRef) {
  if (!storedRef) {
    return "";
  }
  if (storedRef === CODEX_API_KEY_ENV_REF) {
    return ""; // env is not a credential source
  }
  if (storedRef === FIREWORKS_API_KEY_KEYCHAIN_REF) {
    return ""; // fetched from the key store by Codex itself; never read here
  }
  if (storedRef === CODEX_AZURE_API_KEY_ENV_REF) {
    return process.env[AZURE_API_KEY_ENV]?.trim() ?? "";
  }
  return storedRef;
}

/**
 * @param {string} storedRef
 * @returns {"literal" | "env-reference" | "keychain" | "missing"}
 */
export function codexAuthKeyMode(storedRef) {
  if (!storedRef) {
    return "missing";
  }
  if (storedRef === FIREWORKS_API_KEY_KEYCHAIN_REF) {
    return "keychain";
  }
  if (storedRef === CODEX_API_KEY_ENV_REF || storedRef === CODEX_AZURE_API_KEY_ENV_REF) {
    return "env-reference";
  }
  return "literal";
}

/**
 * @param {{ root: Record<string, unknown>, tables: Record<string, Record<string, unknown>> }} doc
 */
export function codexProviderStatus(doc) {
  const variant = fireconnectManagedVariant(doc);
  if (variant) {
    return variant;
  }
  if (doc.tables[CODEX_PROVIDER_TABLE]
    || doc.tables[CODEX_AZURE_PROVIDER_TABLE]
    || doc.root.model_provider === CODEX_FIREWORKS_PROVIDER_ID
    || doc.root.model_provider === CODEX_AZURE_PROVIDER_ID) {
    return "custom";
  }
  return "default";
}

/**
 * @param {{ snapshot?: { existed: boolean, raw: string }, configPath?: string }} backup
 * @param {string} configPath
 * @param {string} backupPath
 */
function assertBackupMatchesConfig(backup, configPath, backupPath) {
  if (backup.snapshot !== undefined
    && backup.configPath !== undefined
    && backup.configPath !== path.resolve(configPath)) {
    throw new Error(
      `Backup at ${backupPath} was taken for ${backup.configPath}, not ${configPath}; refusing to restore.`,
    );
  }
}

/**
 * @param {{ snapshot?: { existed: boolean, raw: string } }} backup
 */
function backupContainsManagedRouting(backup) {
  return backup.snapshot !== undefined
    && backup.snapshot.existed
    && backup.snapshot.raw.trim()
    && fireconnectManaged(readTomlDoc(backup.snapshot.raw));
}

export function snapshotReferencesFireworksCatalog(raw) {
  if (!raw.trim()) {
    return false;
  }
  const ref = readTomlDoc(raw).root.model_catalog_json;
  return typeof ref === "string" && ref.trim() === CODEX_CATALOG_TOML_REF;
}

/**
 * Whether the default Codex config beside this catalog still references it.
 * @param {string} catalogPath
 * @param {string} configPath the config being turned off
 * @returns {Promise<boolean>}
 */
async function catalogReferencedByOtherConfig(catalogPath, configPath) {
  if (!catalogPath || !configPath) return false;
  const defaultConfig = path.join(path.dirname(catalogPath), "config.toml");
  if (path.resolve(configPath) === path.resolve(defaultConfig)) return false;
  try {
    const sibling = await readRawIfExists(defaultConfig);
    return sibling.existed && snapshotReferencesFireworksCatalog(sibling.raw);
  } catch {
    return true;
  }
}

async function unlinkCatalogIfExists(catalogPath, configPath = "") {
  if (!catalogPath || await catalogReferencedByOtherConfig(catalogPath, configPath)) {
    return;
  }
  try {
    await unlink(catalogPath);
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }
}

/**
 * @param {{ snapshot: import("../../io/raw-snapshot.mjs").RawSnapshot, catalogSnapshot?: import("../../io/raw-snapshot.mjs").RawSnapshot, catalogPath?: string }} backup
 * @param {string} configPath
 * @param {string} backupPath
 */
async function restoreConfigFromBackup(backup, configPath, backupPath, catalogPath = "") {
  if (backup.snapshot.existed) {
    await writeRawSnapshot(configPath, backup.snapshot);
  } else {
    try {
      await unlink(configPath);
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }
  }
  if (backup.catalogSnapshot && catalogPath && !await catalogReferencedByOtherConfig(catalogPath, configPath)) {
    if (backup.catalogPath !== path.resolve(catalogPath)) {
      throw new Error(
        `Codex backup was taken for catalog ${backup.catalogPath}, not ${catalogPath}; refusing to restore.`,
      );
    }
    if (backup.catalogSnapshot.existed) {
      await writeRawSnapshot(catalogPath, backup.catalogSnapshot);
    } else {
      await unlink(catalogPath).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  }
  await unlink(backupPath);
}

/**
 * @param {string} configPath
 * @param {string} raw
 */
async function stripManagedRoutingFromConfig(configPath, raw) {
  const stripped = stripFireconnectRoutingRaw(raw, { stripRootRouting: true });
  if (stripped !== raw) {
    await writeCodexConfig(configPath, stripped);
    return true;
  }
  return false;
}

async function writeCodexCatalogFile(catalogPath, catalog) {
  await writeJson(catalogPath, catalog, { mode: 0o600 });
}

/**
 * @param {string} catalogPath
 * @returns {Promise<{ exists: boolean, catalog: { models: unknown[] } | null }>}
 */
async function readManagedCodexCatalog(catalogPath) {
  const { existed, raw } = await readRawIfExists(catalogPath);
  let catalog = null;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed?.models)) catalog = parsed;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return { exists: existed, catalog, unreadable: false };
}

function codexCatalogFetchWarning(error) {
  console.log(`Warning: could not generate model catalog: ${error.message}`);
  console.log("Codex will use default model metadata. Re-run 'nexus codex on' to retry.");
}

/**
 * Single API fetch for Codex provider registration and metadata catalog.
 * @param {string} apiKey
 * @returns {Promise<{ pickerCatalog: import("../../fireworks/models.mjs").CatalogEntry[] | null, codexCatalog: { models: unknown[] } | null, snapshot: import("../../fireworks/serverless-catalog-cache.mjs").ServerlessCatalogSnapshot | null, catalogAvailable: boolean }>}
 */
export async function loadCodexCatalogBundle(apiKey, { modelId = "" } = {}) {
  if (!apiKey) {
    return { pickerCatalog: null, codexCatalog: null, snapshot: null, catalogAvailable: false };
  }

  try {
    const loaded = await loadServerlessCatalog({ apiKey });
    const snapshot = getServerlessCatalogSnapshot();
    if (!snapshot) {
      throw new Error("Serverless catalog snapshot is unavailable.");
    }
    const entries = preferLatestAliases(loaded.catalog);
    const selectedRef = shortFireworksModelRef(modelId);
    const selected = snapshot.entries.find((entry) => entry.shortId === selectedRef);
    if (selected && !entries.some((entry) => entry.id === selected.id)) {
      entries.push(selected);
    }
    const preferredSnapshot = { ...snapshot, entries };
    return {
      pickerCatalog: entries,
      codexCatalog: buildCodexCatalogFromSnapshot(preferredSnapshot, loaded.rawModels),
      snapshot,
      catalogAvailable: loaded.source !== "stale",
    };
  } catch (error) {
    codexCatalogFetchWarning(error);
    return { pickerCatalog: null, codexCatalog: null, snapshot: null, catalogAvailable: false };
  }
}

/** The gateway provider's base_url for the active account's residency: what `on` writes. */
export function codexGatewayBaseUrl() {
  return fireworksInferenceUrl(CODEX_FIREWORKS_BASE_URL, activeAccountResidency("codex"));
}

async function readCodexSelection({ configPath, catalogPath, catalogAvailable, catalogSnapshot, modelId, recoveryTarget }) {
  const original = await readRawSnapshotIfExists(configPath);
  const { raw: currentRaw, doc } = readCodexConfigDoc(configPath, original.raw);
  const snapshot = { ...original, raw: currentRaw };
  const referencesManagedCatalog = catalogPath && snapshotReferencesFireworksCatalog(snapshot.raw);
  const { exists: hasManagedCatalogFile, catalog: managedCatalog, unreadable: managedCatalogUnreadable } = referencesManagedCatalog
    ? await readManagedCodexCatalog(catalogPath).catch((error) => {
      if (fireconnectManaged(doc) && ["EACCES", "EPERM", "EISDIR", "ENOTDIR"].includes(error.code)) {
        if (modelId && codexModelRef(modelId) === CODEX_DEFAULT_MODEL) {
          return { exists: false, catalog: null, unreadable: true };
        }
        throw new Error("Nexus couldn't read the managed Codex picker. Restore access to the picker, or to switch to Auto, run "
          + recoveryTarget + ".", { cause: error });
      }
      throw error;
    })
    : { exists: false, catalog: null, unreadable: false };
  const managedModels = managedCatalog?.models ?? [];

  // Only reuse the current model when the gateway provider is already active —
  // switching from Foundry must not carry over a Foundry deployment name and
  // mangle it into accounts/fireworks/models/<deployment>.
  const currentGatewayModel = fireconnectManagedVariant(doc) === "fireworks"
    ? codexCurrentModelId(doc)
    : "";
  // A plain re-`on` (no explicit model) drops a carried-over FireRouter
  // selection to `auto`. A FireRouter `--model` is rejected at admission, so
  // `modelId` is never a FireRouter route from the CLI.
  const storedModel = shortFireworksModelRef(
    modelId || dropRetiredModelId(currentGatewayModel || "") || defaultMainModel(),
  );
  const savedFireworksModel = !catalogAvailable && (!modelId || !catalogSnapshot) && managedModels.some((row) =>
    codexModelRef(row?.slug) === storedModel && isCodexFireworksPickerRow(row));
  const unverifiedSelection = Boolean(modelId || currentGatewayModel)
    && isCodexSignInGptCandidate(storedModel)
    && !isCodexOpenaiModelSlug(storedModel)
    && !isModelInCatalog(storedModel, catalogSnapshot?.entries)
    && !savedFireworksModel;
  if (modelId && unverifiedSelection) {
    throw new Error(`Nexus couldn't verify current access to "${storedModel}". A saved Codex picker entry doesn't establish access. `
      + "To switch, run " + recoveryTarget + ".");
  }
  const exclusionReason = codexModelExclusionReason(storedModel);
  if (exclusionReason) {
    throw new Error(exclusionReason);
  }
  return { doc, snapshot, originalRaw: original.raw, referencesManagedCatalog, hasManagedCatalogFile, managedCatalog, managedModels,
    managedCatalogUnreadable, currentGatewayModel, storedModel, unverifiedSelection };
}

function isPathWithin(base, target) {
  if (!base || !target) return false;
  const resolvedBase = path.resolve(base);
  if (resolvedBase === path.parse(resolvedBase).root) return false;
  const rel = path.relative(resolvedBase, path.resolve(target));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export async function enableCodexFireworks({
  configPath,
  dataDir,
  home = "",
  apiKey,
  effectiveApiKey = "",
  apiKeyFromFlag = false,
  modelId,
  catalogPath = "",
  catalog = null,
  catalogSnapshot = null,
  catalogAvailable = false,
  telemetryHeaders = {},
  anthropicKey = "",
  ultrafast = null,
  keyExport = null,
  recoveryTarget = "`nexus codex on --model auto`",
  beforeWrite,
  resolveConfigOptions,
  rateHook = false,
}) {
  const resolvedEffective = effectiveApiKey
    || (apiKey === CODEX_API_KEY_ENV_REF ? "" : apiKey);
  if (!resolvedEffective) {
    throw new Error(MISSING_FIREWORKS_API_KEY_MESSAGE);
  }

  // Explicit selections can be rejected before waiting for Codex to quit.
  // Do not reuse that preflight state: Codex can save settings as it exits.
  const selectionOptions = { configPath, catalogPath, catalogAvailable, catalogSnapshot, modelId, recoveryTarget };
  if (beforeWrite && modelId) await readCodexSelection(selectionOptions);
  await beforeWrite?.();
  const { doc, snapshot, originalRaw, referencesManagedCatalog, hasManagedCatalogFile, managedCatalog, managedModels,
    managedCatalogUnreadable, currentGatewayModel, storedModel, unverifiedSelection } = await readCodexSelection(selectionOptions);
  if (resolveConfigOptions) {
    ({ anthropicKey, ultrafast, keyExport } = await resolveConfigOptions(doc, snapshot.raw));
  }

  const providerTable = doc.tables[CODEX_PROVIDER_TABLE] ?? {};
  // Codex's own sign-in pays for GPT turns, so an OpenAI key never rides
  // along. An Anthropic key (saved with `nexus auto`, or already in this
  // table) does, for Claude turns.
  const droppedKeyHeaders = anthropicKey ? [OPENAI_BYOK_HEADER] : CODEX_PROVIDER_KEY_HEADERS;
  const removedProviderKeys = Boolean(
    omitHeaders(providerTable.http_headers, droppedKeyHeaders)
      || omitHeaders(providerTable.env_http_headers, droppedKeyHeaders),
  );
  const httpHeaders = {
    ...mergeFireconnectTelemetryHeaders(
      withoutHeaders(providerTable.http_headers, CODEX_REBUILT_HEADERS),
      telemetryHeaders,
    ),
    ...(anthropicKey ? { [ANTHROPIC_BYOK_HEADER]: anthropicKey } : {}),
  };
  const routing = {
    providerId: CODEX_FIREWORKS_PROVIDER_ID,
    baseUrl: codexGatewayBaseUrl(),
    modelId: codexModelSlug(storedModel),
    apiKey: resolvedEffective,
    literalAuth: true,
    chatgptLogin: true,
    // With a key export, Codex fetches the key into the same header itself, and
    // refuses a config that also sets it here.
    httpHeaders: keyExport
      ? withoutHeaders(httpHeaders, [CODEX_CHATGPT_FIREWORKS_KEY_HEADER])
      : withChatgptLoginFireworksKey(httpHeaders, resolvedEffective),
    keyExport,
    envHttpHeaders: withoutHeaders(
      providerTable.env_http_headers,
      keyExport ? [...CODEX_REBUILT_HEADERS, CODEX_CHATGPT_FIREWORKS_KEY_HEADER] : CODEX_REBUILT_HEADERS,
    ),
    pet: canInstallCodexPet(configPath),
  };
  // The Ultra-fast footer (ultrafast-patch.mjs); the server picks the pet's
  // animations only when the pet is Nexus's.
  routing.ultrafast = ultrafast
    ? { ...ultrafast, configPath, petDir: routing.pet ? codexPetDir(configPath) : "", cacheFile: codexUltrafastCachePath(dataDir, configPath) }
    : null;
  // Refuse before the backup or catalog is touched, so a refused `on` leaves
  // nothing behind for `off` to restore.
  assertCodexConfigWritable(
    configPath,
    patchFireconnectRoutingRaw(snapshot.raw, { ...routing, catalogPath: CODEX_CATALOG_TOML_REF }),
  );
  const backupPath = codexBackupPath(dataDir, configPath);
  const hasBackup = (await readJsonIfExists(backupPath)).snapshot !== undefined;
  // Only snapshot pre-Fireconnect config. If routing is already active but the
  // backup file is gone, the original cannot be recovered — re-on must not
  // snapshot the Fireworks config or off would restore routing.
  const shouldSnapshot = !hasBackup && !fireconnectManaged(doc);

  if (shouldSnapshot) {
    const catalogSnapshot = catalogPath
      ? await readRawSnapshotIfExists(catalogPath)
      : { existed: false, raw: "" };
    ensurePrivateParent(backupPath);
    await writeJson(backupPath, {
      configPath: path.resolve(configPath),
      snapshot,
      catalogPath: catalogPath ? path.resolve(catalogPath) : "",
      catalogSnapshot,
    }, { mode: 0o600 });
  }

  // FireRouter rows only survive when the selection itself is a FireRouter
  // route (an explicit `--model firerouter...`); every other `on` drops them,
  // stale labelled rows included.
  const keptManagedModels = managedModels.filter(
    (row) => !isCodexStaleFirerouterRow(row)
      && !isUnverifiedCodexSignInRow(row)
      && !isAutoInstantModelId(row?.slug ?? "")
      && (isFirerouterModelPattern(storedModel) || !isFirerouterModelPattern(row?.slug ?? "")),
  );

  let effectiveCatalogPath = "";
  let catalogWritten = false;
  let catalogModelsWritten = [];
  let catalogToWrite = null;
  if (catalog && catalogPath && !managedCatalogUnreadable) {
    // Earlier releases' bare `auto` row becomes `nexus/auto` before the
    // refresh, so it isn't kept beside the fresh `nexus/auto` row.
    // Shared list policy: a managed catalog tracks the account's catalog on
    // every `on`, `--model` or not; a fresh install seeds the whole fetched
    // catalog (the file drives the ChatGPT app model dropdown, so a
    // single-row file leaves no menu to pick from). The selected model is
    // appended when the fetched set doesn't have it.
    const models = managedCatalog
      ? refreshCodexCatalogRows(withCodexAutoRows(keptManagedModels), catalogSnapshot, catalog.models ?? [], {
        catalogAvailable,
        selected: storedModel,
      })
      : (catalog.models ?? []);
    const nextCatalog = {
      ...(managedCatalog ?? catalog),
      models: withCodexConstantFields(withCodexAutoRows(withCodexSignInRows(
        addCodexSelectedModel(models, catalog, storedModel),
        keptManagedModels,
      ))),
    };
    if ((managedCatalog || nextCatalog.models.length > 0)
      && (!managedCatalog
        || JSON.stringify(nextCatalog.models) !== JSON.stringify(managedModels))) {
      catalogToWrite = nextCatalog;
    }
    if (codexCatalogContainsModel(nextCatalog, storedModel)) {
      effectiveCatalogPath = CODEX_CATALOG_TOML_REF;
      catalogWritten = true;
    }
    catalogModelsWritten = nextCatalog.models.map((entry) => entry.slug).filter(Boolean).map(codexModelRef);
  } else if (hasManagedCatalogFile || (unverifiedSelection && referencesManagedCatalog)) {
    const nextModels = withCodexConstantFields(withCodexAutoRows(withCodexSignInRows(modelId
      ? addCodexSelectedModel(keptManagedModels, null, storedModel)
      : keptManagedModels)));
    const nextCatalog = {
      ...managedCatalog,
      models: nextModels,
    };
    if (!managedCatalog || JSON.stringify(nextModels) !== JSON.stringify(managedModels)) {
      catalogToWrite = nextCatalog;
    }
    if (codexCatalogContainsModel(nextCatalog, storedModel)) {
      effectiveCatalogPath = CODEX_CATALOG_TOML_REF;
    }
  }

  const nextCatalogPath = unverifiedSelection && referencesManagedCatalog ? CODEX_CATALOG_TOML_REF : effectiveCatalogPath;
  const nextRaw = patchFireconnectRoutingRaw(snapshot.raw, { ...routing, catalogPath: nextCatalogPath });
  const switchingFromPrunedRow = catalogToWrite && currentGatewayModel && currentGatewayModel !== storedModel
    && managedModels.some((row) => codexModelRef(row?.slug) === currentGatewayModel && isUnverifiedCodexSignInRow(row))
    && !codexCatalogContainsModel(catalogToWrite, currentGatewayModel);
  if (switchingFromPrunedRow) {
    // Keep the old pick until its replacement is pinned, and make the new pick
    // available before changing the pin.
    if (effectiveCatalogPath && !codexCatalogContainsModel(managedCatalog, storedModel)) {
      const replacement = catalogToWrite.models.find((row) => codexModelRef(row?.slug) === storedModel);
      await writeCodexCatalogFile(catalogPath, { ...managedCatalog, models: [...managedModels, replacement] });
    }
  } else if (catalogToWrite) {
    await writeCodexCatalogFile(catalogPath, catalogToWrite);
  }
  await mkdir(path.dirname(configPath), { recursive: true });
  if (nextRaw !== originalRaw) {
    await writeCodexConfig(configPath, nextRaw, { mode: 0o600 });
  }
  if (switchingFromPrunedRow) {
    await writeCodexCatalogFile(catalogPath, catalogToWrite);
  }
  if (!modelId && fireconnectManaged(doc) && doc.root.model_catalog_json && !nextCatalogPath) {
    console.log("Warning: Nexus removed model_catalog_json because it could not use that picker for the current Codex model.");
  }
  const ultrafastWritten = Boolean(routing.ultrafast) && hasCodexUltrafast(nextRaw);
  // The Fireworks terminal pet, after the config write so its folder only
  // exists while Nexus routes Codex; only when the config selects it (not when
  // the user chose their own pet).
  if (selectsCodexPet(nextRaw)) {
    await installCodexPet(configPath);
    // During a boost, the next Codex shows the boost pet, not the plain one
    // just reinstalled (Codex reads the pet only when it starts). Only with
    // Nexus's footer in the config: its server is what clears the tile when the
    // boost ends, and a config that kept the user's own footer has none.
    if (ultrafastWritten) await applyCachedBoostToPet(codexPetDir(configPath), resolvedEffective, { cacheFile: routing.ultrafast.cacheFile });
  }
  // The server writes its cache with an all-at-once rename, which needs the
  // folder to exist. Best effort: without it the footer still works, uncached.
  if (ultrafastWritten) {
    await mkdir(path.dirname(routing.ultrafast.cacheFile), { recursive: true, mode: 0o700 })
      .catch((error) => console.log(codexUltrafastCacheWarning(routing.ultrafast.cacheFile, error)));
  }
  // Stateless `/rate` hook in ~/.codex/hooks.json, installed after config.toml
  // only when opted in (`--experimental-rate`, `NEXUS_CODEX_RATE_HOOK=1`, or
  // `harnesses.codex.rateHook: true`) so default Codex users do not hit Codex's
  // hook trust prompt (best effort: never fails `on`).
  const ambientHome = process.env.HOME?.trim()
    || (process.platform === "win32" ? process.env.USERPROFILE?.trim() || "" : "");
  const isDefaultCodexConfig = Boolean(ambientHome)
    && path.resolve(configPath) === path.resolve(codexConfigPath(ambientHome));
  let rateHookStatus = "unchanged";
  let rateHookInstalled = false;
  if (rateHook) {
    try {
      const hookResult = await installCodexRateHookWithStatus(configPath, {
        passConfigPathArg: !isDefaultCodexConfig,
        dataDir,
      });
      rateHookStatus = hookResult.status;
      rateHookInstalled = hookResult.installed === true;
      if (hookResult.status === "skipped") {
        console.log(codexRateHookInstallWarning(hookResult.hooksPath, hookResult.reason));
      }
    } catch (error) {
      rateHookStatus = "skipped";
      rateHookInstalled = false;
      console.log(codexRateHookInstallWarning(codexHooksPathFor(configPath), error));
    }
  } else {
    const explicitHome = home?.trim() || "";
    const optOutHome = explicitHome
      || (ambientHome
        && isPathWithin(ambientHome, configPath)
        && (!dataDir || isPathWithin(ambientHome, dataDir))
        ? ambientHome
        : "");
    let removedAny = false;
    const warnRemove = (targetConfigPath, error) => {
      console.log(`Warning: could not remove Codex /rate hook in ${codexHooksPathFor(targetConfigPath)} (${error?.message || error}).`);
    };
    try {
      if (await removeCodexRateHookWithBestBackup(configPath, { home: optOutHome, dataDir })) {
        removedAny = true;
      }
    } catch (error) {
      warnRemove(configPath, error);
    }
    if (optOutHome) {
      const defaultConfigPath = codexConfigPath(optOutHome);
      const defaultDataDir = codexDataDir(optOutHome);
      if (path.resolve(configPath) !== path.resolve(defaultConfigPath)) {
        try {
          if (await removeCodexRateHookWithBestBackup(defaultConfigPath, {
            home: optOutHome,
            dataDir: defaultDataDir,
            extraDataDirs: [dataDir],
          })) {
            removedAny = true;
          }
        } catch (error) {
          warnRemove(defaultConfigPath, error);
        }
      }
      try {
        if (await removeCustomCodexRateHooks(optOutHome, {
          defaultConfigPath,
          dataDir: defaultDataDir,
          extraDataDirs: [dataDir],
          excludeConfigPaths: [configPath],
          onError: warnRemove,
        })) {
          removedAny = true;
        }
      } catch (error) {
        warnRemove(defaultConfigPath, error);
      }
    }
    if (removedAny) {
      rateHookStatus = "removed";
    }
  }

  return {
    model: storedModel,
    modelsAdded: catalogWritten
      ? catalogModelsWritten
      : [storedModel],
    apiKeyMode: keyExport ? "keychain" : "literal",
    catalogWritten,
    removedProviderKeys,
    unverifiedSelection,
    rateHook: Boolean(rateHook),
    rateHookStatus,
    rateHookInstalled,
  };
}

/**
 * Re-bake the gateway `[model_providers.fireworks-ai]` auth after a `login`/rotation.
 * Converts legacy env-reference auth to a literal. Azure (`fireworks-azure`) is skipped.
 * @param {{ configPath: string, fireworksKey: string }} opts
 * @returns {Promise<boolean>}
 */
export async function refreshCodexGatewayKey({ configPath, fireworksKey }) {
  const key = fireworksKey?.trim();
  if (!key) return false;
  const snapshot = await readRawIfExists(configPath);
  if (!snapshot.existed || !snapshot.raw.trim()) {
    return false;
  }
  const { raw, doc, repair } = readCodexConfigDocForPatch(configPath, snapshot.raw);
  const nextRaw = refreshedCodexGatewayKeyRaw(raw, doc, key);
  if (nextRaw === null && !repair) {
    return false;
  }
  await writeCodexConfig(configPath, nextRaw ?? raw, { mode: 0o600 });
  return true;
}

/**
 * `raw` with the gateway provider's auth set to `key`, or null when it already
 * holds it or Codex isn't on the gateway.
 * @param {string} raw
 * @param {{ root: Record<string, unknown>, tables: Record<string, Record<string, unknown>> }} doc
 * @param {string} key
 */
function refreshedCodexGatewayKeyRaw(raw, doc, key) {
  if (fireconnectManagedVariant(doc) !== "fireworks") {
    return null;
  }
  const stored = codexStoredAuthRef(doc);
  const provider = doc.tables[CODEX_PROVIDER_TABLE];
  if (codexUsesKeyExport(provider)) {
    return null; // Codex fetches the current key itself
  }
  if (codexChatgptLoginFireworksKey(provider)) {
    if (stored === key) {
      return null;
    }
    return patchCodexProviderAuthRaw(raw, {
      apiKey: key,
      literalAuth: true,
      chatgptLogin: true,
      httpHeaders: withChatgptLoginFireworksKey(provider.http_headers, key),
    });
  }
  if (codexAuthKeyMode(stored) === "env-reference") {
    return patchCodexProviderAuthRaw(raw, { apiKey: key, literalAuth: true });
  }
  if (!stored || !isFireworksShapedKey(stored) || stored === key) {
    return null;
  }
  return patchCodexProviderAuthRaw(raw, { apiKey: key, literalAuth: true });
}

/**
 * Remove the named provider-key headers from the gateway provider's
 * `http_headers` in config.toml, keeping the Fireworks key and every other
 * header. False when none was present or Codex isn't on the gateway.
 * @param {{ configPath: string, headerNames: string[] }} opts
 * @returns {Promise<boolean>}
 */
export async function removeCodexSavedProviderKeys({ configPath, headerNames }) {
  const snapshot = await readRawIfExists(configPath);
  if (!snapshot.existed || !snapshot.raw.trim()) {
    return false;
  }
  const { raw, doc, repair } = readCodexConfigDocForPatch(configPath, snapshot.raw);
  const provider = doc.tables[CODEX_PROVIDER_TABLE];
  const headers = fireconnectManagedVariant(doc) === "fireworks" && codexChatgptLoginTable(provider)
    ? omitHeaders(provider.http_headers, headerNames)
    : null;
  if (!headers) {
    if (repair) {
      await writeCodexConfig(configPath, raw, { mode: 0o600 });
    }
    return false;
  }
  const nextRaw = patchCodexProviderAuthRaw(raw, {
    apiKey: codexStoredAuthRef(doc),
    literalAuth: true,
    chatgptLogin: true,
    httpHeaders: headers,
    keyExport: codexNexusKeyExport(provider),
  });
  await writeCodexConfig(configPath, nextRaw, { mode: 0o600 });
  return true;
}

export async function disableCodexFireworks({ configPath, dataDir, catalogPath = "", wasEnabled = false }) {
  // Sidecar assets first: a disable that stops after restoring the config would
  // leave Codex unrouted, and `off` / `uninstall` would never come back for them.
  await removeCodexPet(configPath);
  await removeCodexRateHook(configPath, { dataDir });
  const backupPath = codexBackupPath(dataDir, configPath);
  const backup = await readJsonIfExists(backupPath);
  const snapshot = await readRawIfExists(configPath);
  const { raw: currentRaw, doc } = readCodexConfigDoc(configPath, snapshot.raw);
  const repaired = currentRaw !== snapshot.raw;
  const hasBackup = backup.snapshot !== undefined;

  if (!wasEnabled && !hasBackup && !repaired && !fireconnectManaged(doc)) {
    if (catalogPath && !snapshotReferencesFireworksCatalog(currentRaw)) {
      await unlinkCatalogIfExists(catalogPath, configPath);
    }
    return "noop";
  }

  assertBackupMatchesConfig(backup, configPath, backupPath);

  if (hasBackup) {
    if (backupContainsManagedRouting(backup)) {
      await unlink(backupPath);
    } else {
      await restoreConfigFromBackup(backup, configPath, backupPath, catalogPath);
      if (!backup.catalogSnapshot && !snapshotReferencesFireworksCatalog(backup.snapshot.raw)) {
        await unlinkCatalogIfExists(catalogPath, configPath);
      }
      return "restored";
    }
  }

  if (!snapshot.existed) {
    await unlinkCatalogIfExists(catalogPath, configPath);
    return "noop";
  }

  const stripped = await stripManagedRoutingFromConfig(configPath, snapshot.raw);
  const currentSnapshot = stripped ? await readRawIfExists(configPath) : snapshot;
  if (!snapshotReferencesFireworksCatalog(currentSnapshot.raw)) {
    await unlinkCatalogIfExists(catalogPath, configPath);
  }
  return stripped ? "stripped" : "noop";
}

export async function readCodexTomlIfExists(configPath) {
  const snapshot = await readRawIfExists(configPath);
  if (!snapshot.existed || !snapshot.raw.trim()) {
    return { existed: false, doc: emptyTomlDoc(), repaired: false };
  }
  const { raw, doc } = readCodexConfigDoc(configPath, snapshot.raw);
  return { existed: true, doc, raw, repaired: raw !== snapshot.raw };
}
