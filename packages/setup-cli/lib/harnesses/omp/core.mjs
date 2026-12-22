import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { isMap, isScalar, isSeq, parseDocument } from "yaml";
import { writeFileAtomic } from "../../io/atomic-write.mjs";
import { ensurePrivateParent } from "../../io/private-files.mjs";
import { readJsonIfExists, writeJson } from "../../io/json.mjs";
import { readRawIfExists } from "../opencode/core.mjs";
import { ANTHROPIC_BYOK_HEADER, OPENAI_BYOK_HEADER } from "../../firerouter/core.mjs";
import { NEXUS_PROVIDERS_HEADER } from "../../config/auto-providers.mjs";
import { FIRECONNECT_TELEMETRY_HEADER_NAMES } from "../../telemetry/request-headers.mjs";
import {
  FIREWORKS_OPENAI_BASE_URL,
  fullFireworksResourceId,
  isAutoModelId,
  canonicalAutoModelId,
  dropRetiredModelId,
  normalizeModelId,
  shortFireworksModelRef,
  defaultMainModel,
} from "../../fireworks/model-id.mjs";
import {
  fireworksInputModalities,
  lookupFireworksModelCost,
  lookupFireworksModelLimits,
} from "../../fireworks/model-specs.mjs";
import { resolveManagedDisplayName } from "../../fireworks/model-display.mjs";
import { activeAccountResidency, fireworksInferenceUrl } from "../../fireworks/residency.mjs";
import { MISSING_FIREWORKS_API_KEY_MESSAGE } from "../../keys/key-type.mjs";
import { installNexusExtension, removeNexusExtension } from "../pi/nexus-extension.mjs";

export const OMP_DATA_RELATIVE_DIR = ".nexus/omp";
export const OMP_AGENT_RELATIVE_DIR = ".omp/agent";
export const OMP_CONFIG_FILENAME = "config.yml";
export const OMP_MODELS_FILENAME = "models.yml";
export const OMP_FIREWORKS_PROVIDER_ID = "fireworks";
export const OMP_FIREWORKS_BASE_URL = FIREWORKS_OPENAI_BASE_URL;

/** Header names Nexus owns, whatever the last `on` sent. */
const NEXUS_HEADER_NAMES = Object.freeze([
  ...FIRECONNECT_TELEMETRY_HEADER_NAMES,
  ANTHROPIC_BYOK_HEADER,
  OPENAI_BYOK_HEADER,
  NEXUS_PROVIDERS_HEADER,
].map((name) => name.toLowerCase()));

const THINKING_SUFFIX = /:(?:off|minimal|low|medium|high|xhigh|max|persistent|auto|inherit)$/;
const SPEED_SUFFIX = /:(?:fast|ultrafast|slow|std)$/;

/** @param {unknown} value */
function asPlainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? /** @type {Record<string, unknown>} */ (value)
    : null;
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

export function ompAgentDir(home) {
  return path.join(home, OMP_AGENT_RELATIVE_DIR);
}

export function ompConfigPath(home, configPath = "") {
  if (configPath) {
    return path.resolve(configPath);
  }
  const dir = ompAgentDir(home);
  const yml = path.join(dir, OMP_CONFIG_FILENAME);
  const yaml = path.join(dir, "config.yaml");
  return !existsSync(yml) && existsSync(yaml) ? yaml : yml;
}

/** The models.yml beside config.yml, honoring an existing models.yaml fallback. */
export function ompModelsPathForConfig(configPath) {
  const dir = path.dirname(path.resolve(configPath));
  const yml = path.join(dir, OMP_MODELS_FILENAME);
  const yaml = path.join(dir, "models.yaml");
  return !existsSync(yml) && existsSync(yaml) ? yaml : yml;
}

export function ompDataDir(home, dataDir = "") {
  return dataDir || path.join(home, OMP_DATA_RELATIVE_DIR);
}

export function ompBackupPath(dataDir, configPath) {
  const key = sha256(path.resolve(configPath)).slice(0, 16);
  return path.join(dataDir, `config-backup.${key}.json`);
}

/**
 * Parse an omp YAML config as a document so edits keep the user's comments
 * and key order. An empty file is an empty mapping; anything else must be one.
 * @param {string} raw
 * @param {string} label
 */
function parseOmpDocument(raw, label) {
  const doc = parseDocument(raw ?? "");
  if (doc.errors.length) {
    throw new Error(`Couldn't parse omp ${label}: ${doc.errors[0].message}`);
  }
  const contents = doc.contents;
  const empty = contents === null || (isScalar(contents) && (contents.value === null || contents.value === ""));
  if (!empty && !isMap(contents)) {
    throw new Error(`omp ${label} must be a YAML mapping.`);
  }
  if (empty) {
    doc.contents = doc.createNode({});
  }
  return doc;
}

function serializeOmpDocument(doc) {
  const text = doc.toString({ flowCollectionPadding: false });
  return text.endsWith("\n") ? text : `${text}\n`;
}

function parseOmpYaml(raw, label) {
  return asPlainObject(parseOmpDocument(raw, label).toJS()) ?? {};
}

export async function readOmpConfigIfExists(configPath) {
  const { existed, raw } = await readRawIfExists(configPath);
  return { existed, raw, config: existed ? parseOmpYaml(raw, "config.yml") : {} };
}

export async function readOmpModelsIfExists(modelsPath) {
  const { existed, raw } = await readRawIfExists(modelsPath);
  return { existed, raw, models: existed ? parseOmpYaml(raw, "models.yml") : {} };
}

function stringHeaders(value) {
  return Object.fromEntries(
    Object.entries(asPlainObject(value) ?? {}).filter(([, header]) => typeof header === "string"),
  );
}

function fireworksProviderEntry(models) {
  return asPlainObject(asPlainObject(models?.providers)?.[OMP_FIREWORKS_PROVIDER_ID]);
}

/** Headers stored on the Fireworks provider (telemetry, BYOK, auto scope). */
export function ompStoredHeaders(models) {
  return stringHeaders(fireworksProviderEntry(models)?.headers);
}

export function ompStoredApiKey(models) {
  const apiKey = fireworksProviderEntry(models)?.apiKey;
  return typeof apiKey === "string" ? apiKey.trim() : "";
}

/**
 * @param {string} apiKey
 * @returns {"literal" | "env-reference" | "command" | "missing"}
 */
export function ompAuthKeyMode(apiKey) {
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!key) return "missing";
  if (key.startsWith("!")) return "command";
  if (/^[A-Z_][A-Z0-9_]*$/.test(key) || /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(key)) return "env-reference";
  return "literal";
}

/** The default role's model, without provider or thinking/speed suffixes. */
export function ompCurrentModelId(config) {
  const role = asPlainObject(config?.modelRoles)?.default;
  if (typeof role !== "string") return null;
  const first = role.split(",")[0]?.trim() ?? "";
  const prefix = `${OMP_FIREWORKS_PROVIDER_ID}/`;
  if (!first.startsWith(prefix)) return null;
  let model = first.slice(prefix.length).trim();
  for (let i = 0; i < 2; i += 1) {
    const next = model.replace(THINKING_SUFFIX, "").replace(SPEED_SUFFIX, "");
    if (next === model) break;
    model = next;
  }
  return model || null;
}

/** @returns {"fireworks" | "default"} */
export function ompProviderStatus(config) {
  const role = asPlainObject(config?.modelRoles)?.default;
  return typeof role === "string" && role.split(",")[0]?.trim().startsWith(`${OMP_FIREWORKS_PROVIDER_ID}/`)
    ? "fireworks"
    : "default";
}

/** Fireworks selected and carrying Nexus's own request attribution. */
export function isNexusManagedOmp(config, models) {
  if (ompProviderStatus(config) !== "fireworks") return false;
  return Object.entries(ompStoredHeaders(models)).some(
    ([name, value]) => name.toLowerCase() === "http-referer" && value.startsWith("nexus/"),
  );
}

export async function ompRoutedByNexus({ configPath, modelsPath, dataDir }, config, models) {
  if (isNexusManagedOmp(config, models)) {
    return true;
  }
  if (ompProviderStatus(config) !== "fireworks") {
    return false;
  }
  try {
    const backup = await readJsonIfExists(ompBackupPath(dataDir, configPath));
    return backup.configPath === path.resolve(configPath)
      && (backup.snapshot !== undefined || backup.configSnapshot !== undefined);
  } catch {
    return false;
  }
}

function ensureMapNode(doc, parent, key) {
  const node = parent.get(key, true);
  if (!isMap(node)) {
    parent.set(key, doc.createNode({}));
  }
  return parent.get(key, true);
}

function withoutNexusHeaders(headers) {
  return Object.fromEntries(
    Object.entries(headers ?? {}).filter(([name]) => !NEXUS_HEADER_NAMES.includes(name.toLowerCase())),
  );
}

function publicModelSlug(resourceId) {
  return shortFireworksModelRef(resourceId).replace(/(?<=\d)p(?=\d)/g, ".");
}

/**
 * How one model id maps to an omp selector and wire model id:
 * - Nexus Auto and routers use omp's `firepass` wire mode (adds the
 *   `accounts/fireworks/routers/` prefix, converting dotted versions to `p`).
 * - Serverless models use the default `fireworks` wire mode and omp's own
 *   bundled catalog row; they need no custom models.yml row.
 * - Third-party slash ids go out raw.
 * @param {string} modelId
 */
export function ompModelIdentity(modelId) {
  const bare = normalizeModelId(String(modelId ?? "").trim());
  if (!bare) return null;
  if (isAutoModelId(bare)) {
    return { selector: canonicalAutoModelId(bare), wireMode: "firepass", resource: bare, kind: "auto" };
  }
  const resource = fullFireworksResourceId(bare);
  const lower = resource.toLowerCase();
  if (lower.startsWith("accounts/fireworks/routers/")) {
    return { selector: publicModelSlug(resource), wireMode: "firepass", resource, kind: "router" };
  }
  if (lower.startsWith("accounts/fireworks/models/")) {
    return { selector: publicModelSlug(resource), wireMode: "fireworks", resource, kind: "model" };
  }
  return { selector: bare, wireMode: "raw", resource, kind: "third-party" };
}

/** A models.yml row for a Nexus model omp's bundled catalog doesn't carry. */
export function buildOmpCustomFireworksModelEntry(modelId, name) {
  const identity = ompModelIdentity(modelId);
  if (!identity) {
    throw new Error(`Invalid omp model id: ${modelId}`);
  }
  const limits = lookupFireworksModelLimits(identity.resource);
  const cost = lookupFireworksModelCost(identity.resource);
  return {
    id: identity.selector,
    name: name ?? resolveManagedDisplayName(identity.resource),
    api: "openai-completions",
    reasoning: true,
    input: fireworksInputModalities(limits),
    contextWindow: limits.contextWindow,
    maxTokens: limits.maxTokens,
    ...(cost ? { cost } : {}),
    compat: {
      wireModelIdMode: identity.wireMode,
      sessionHeader: "x-session-affinity",
    },
  };
}

/**
 * The Nexus-owned rows omp needs in models.yml. omp ships its own Fireworks
 * catalog for serverless models, so Nexus registers only Auto, router models
 * (skipping `-fast` / `-fast-latest`, which omp's catalog already carries),
 * and an explicitly selected non-serverless model.
 * @param {{ catalogModelIds: string[], selectedModelId: string }} args
 */
export function ompModelRows({ catalogModelIds = [], selectedModelId = "" }) {
  const seen = new Set();
  const rows = [];
  const add = (modelId) => {
    const identity = ompModelIdentity(modelId);
    if (!identity || seen.has(identity.selector)) return;
    if (identity.kind === "router" && /-(?:fast|fast-latest)$/.test(identity.selector)) return;
    seen.add(identity.selector);
    rows.push(buildOmpCustomFireworksModelEntry(modelId));
  };
  add("auto");
  for (const id of catalogModelIds) {
    const identity = ompModelIdentity(id);
    if (identity && (identity.kind === "auto" || identity.kind === "router")) add(id);
  }
  const selected = ompModelIdentity(selectedModelId);
  if (selected && selected.kind !== "model") add(selectedModelId);
  return rows;
}

function patchOmpConfigDocument(doc, { roleValue }) {
  const roles = ensureMapNode(doc, doc, "modelRoles");
  roles.set("default", roleValue);
  return doc;
}

function patchOmpModelsDocument(doc, { baseUrl, apiKey, headers, rows }) {
  const providers = ensureMapNode(doc, doc, "providers");
  const provider = ensureMapNode(doc, providers, OMP_FIREWORKS_PROVIDER_ID);
  provider.set("baseUrl", baseUrl);
  provider.set("apiKey", apiKey);
  const existingHeaders = withoutNexusHeaders(stringHeaders(provider.get("headers", true)?.toJSON?.()));
  const mergedHeaders = { ...existingHeaders, ...headers };
  if (Object.keys(mergedHeaders).length) {
    provider.set("headers", doc.createNode(mergedHeaders));
  } else {
    provider.delete("headers");
  }
  const existingModels = provider.get("models", true);
  const existingRows = isSeq(existingModels) ? existingModels.toJSON() : [];
  const ourIds = new Set(rows.map((row) => row.id));
  const preserved = existingRows.filter((row) => row && typeof row === "object" && !ourIds.has(row.id));
  provider.set("models", doc.createNode([...rows, ...preserved]));
  return doc;
}

async function snapshotFile(filePath) {
  const { existed, raw } = await readRawIfExists(filePath);
  if (!existed) {
    return { existed, raw };
  }
  const { mode } = await stat(filePath);
  return { existed, raw, mode: mode & 0o777 };
}

async function restoreSnapshot(snapshot, filePath) {
  if (snapshot?.existed) {
    await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    await writeFileAtomic(filePath, snapshot.raw, { mode: snapshot.mode ?? 0o600 });
    return;
  }
  await unlinkIfExists(filePath);
}

async function unlinkIfExists(filePath) {
  try {
    await unlink(filePath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function readOmpBackup(dataDir, configPath) {
  const backup = await readJsonIfExists(ompBackupPath(dataDir, configPath)).catch(() => ({}));
  if (backup.configPath !== path.resolve(configPath)) return {};
  return backup;
}

async function snapshotOnce(dataDir, configPath, modelsPath) {
  const dest = ompBackupPath(dataDir, configPath);
  const existing = await readJsonIfExists(dest).catch(() => ({}));
  if (existing.configPath === path.resolve(configPath) && existing.configSnapshot) return;
  const [configSnapshot, modelsSnapshot] = await Promise.all([
    snapshotFile(configPath),
    snapshotFile(modelsPath),
  ]);
  ensurePrivateParent(dest);
  await writeJson(dest, {
    configPath: path.resolve(configPath),
    modelsPath: path.resolve(modelsPath),
    configSnapshot,
    modelsSnapshot,
  }, { mode: 0o600 });
}

async function markWritten(dataDir, configPath, hashes) {
  const dest = ompBackupPath(dataDir, configPath);
  const backup = await readJsonIfExists(dest).catch(() => ({}));
  if (backup.configPath !== path.resolve(configPath)) return;
  ensurePrivateParent(dest);
  await writeJson(dest, { ...backup, written: { ...(asPlainObject(backup.written) ?? {}), ...hashes } }, { mode: 0o600 });
}

/** The literal Fireworks key omp will send while routed, or "" when none/not literal. */
export function ompLiteralKey(models) {
  const key = ompStoredApiKey(models);
  return ompAuthKeyMode(key) === "literal" ? key : "";
}

/**
 * Route omp through Fireworks: write providers.fireworks (baseUrl, literal key,
 * telemetry/BYOK headers, Nexus-only model rows) to models.yml and select the
 * default model in config.yml. Snapshots both files on first connect.
 */
export async function enableOmpFireworks({
  configPath,
  modelsPath,
  dataDir,
  effectiveApiKey,
  modelId = "",
  byokHeaders = {},
  telemetryHeaders = {},
  catalogModelIds = [],
}) {
  const key = effectiveApiKey?.trim();
  if (!key) {
    throw new Error(MISSING_FIREWORKS_API_KEY_MESSAGE);
  }
  const [configFile, modelsFile, backup] = await Promise.all([
    readOmpConfigIfExists(configPath),
    readOmpModelsIfExists(modelsPath),
    readOmpBackup(dataDir, configPath),
  ]);
  const routed = backup.configSnapshot !== undefined
    || isNexusManagedOmp(configFile.config, modelsFile.models);
  const currentModel = ompProviderStatus(configFile.config) === "fireworks"
    ? ompCurrentModelId(configFile.config) ?? ""
    : "";
  const kept = modelId ? "" : dropRetiredModelId(currentModel);
  const selectedRaw = normalizeModelId(modelId || kept || defaultMainModel());
  const identity = ompModelIdentity(selectedRaw);
  if (!identity) {
    throw new Error(`Invalid model id: ${selectedRaw}`);
  }
  const roleValue = `${OMP_FIREWORKS_PROVIDER_ID}/${identity.selector}`;
  const rows = ompModelRows({ catalogModelIds, selectedModelId: selectedRaw });
  const headers = { ...telemetryHeaders, ...byokHeaders };
  const baseUrl = fireworksInferenceUrl(OMP_FIREWORKS_BASE_URL, activeAccountResidency("omp"));

  const configDoc = parseOmpDocument(configFile.raw, "config.yml");
  const modelsDoc = parseOmpDocument(modelsFile.raw, "models.yml");
  if (!routed) {
    await snapshotOnce(dataDir, configPath, modelsPath);
  }
  patchOmpConfigDocument(configDoc, { roleValue });
  patchOmpModelsDocument(modelsDoc, { baseUrl, apiKey: key, headers, rows });
  const nextConfigRaw = serializeOmpDocument(configDoc);
  const nextModelsRaw = serializeOmpDocument(modelsDoc);

  await mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 });
  await mkdir(path.dirname(modelsPath), { recursive: true, mode: 0o700 });
  await writeFileAtomic(configPath, nextConfigRaw, { mode: configFile.existed ? configFile.mode : 0o600 });
  await writeFileAtomic(modelsPath, nextModelsRaw, { mode: 0o600 });
  await markWritten(dataDir, configPath, {
    config: sha256(nextConfigRaw),
    models: sha256(nextModelsRaw),
  });
  await installNexusExtension(configPath, { explain: true, harnessName: "omp" });
  return {
    model: identity.selector,
    modelsAdded: rows.map((row) => row.id),
    apiKeyMode: "literal",
  };
}

function revertOmpConfig(doc, originalRaw) {
  const current = asPlainObject(doc.toJS()) ?? {};
  const original = originalRaw ? parseOmpYaml(originalRaw, "config.yml") : {};
  const currentRole = asPlainObject(current.modelRoles)?.default;
  if (typeof currentRole !== "string" || !currentRole.split(",")[0]?.trim().startsWith(`${OMP_FIREWORKS_PROVIDER_ID}/`)) {
    return doc;
  }
  const roles = ensureMapNode(doc, doc, "modelRoles");
  const originalDefault = asPlainObject(original.modelRoles)?.default;
  if (originalDefault !== undefined) {
    roles.set("default", originalDefault);
  } else {
    roles.delete("default");
    if (roles.items.length === 0 && !Object.hasOwn(original, "modelRoles")) {
      doc.delete("modelRoles");
    }
  }
  return doc;
}

function revertOmpModels(doc, originalRaw) {
  const current = asPlainObject(doc.toJS()) ?? {};
  if (!asPlainObject(asPlainObject(current.providers)?.[OMP_FIREWORKS_PROVIDER_ID])) {
    return doc;
  }
  const original = originalRaw ? parseOmpYaml(originalRaw, "models.yml") : {};
  const originalProvider = asPlainObject(asPlainObject(original.providers)?.[OMP_FIREWORKS_PROVIDER_ID]);
  const providers = ensureMapNode(doc, doc, "providers");
  if (originalProvider) {
    providers.set(OMP_FIREWORKS_PROVIDER_ID, doc.createNode(originalProvider));
  } else {
    providers.delete(OMP_FIREWORKS_PROVIDER_ID);
    if (providers.items.length === 0 && !Object.hasOwn(original, "providers")) {
      doc.delete("providers");
    }
  }
  return doc;
}

/**
 * Undo `on`: remove the extension, then restore config.yml and models.yml
 * byte-for-byte when untouched, or surgically remove only what Nexus set when
 * omp/the user rewrote them while connected.
 * @returns {Promise<"restored" | "stripped" | "unchanged">}
 */
export async function disableOmpFireworks({ configPath, modelsPath, dataDir }) {
  await removeNexusExtension(configPath);
  const backup = await readOmpBackup(dataDir, configPath);
  const [configNow, modelsNow] = await Promise.all([
    readRawIfExists(configPath),
    readRawIfExists(modelsPath),
  ]);
  const hasBackup = backup.configSnapshot !== undefined;
  if (!hasBackup) {
    let managed = false;
    try {
      const config = configNow.existed ? parseOmpYaml(configNow.raw, "config.yml") : {};
      const models = modelsNow.existed ? parseOmpYaml(modelsNow.raw, "models.yml") : {};
      managed = isNexusManagedOmp(config, models);
    } catch {
      managed = false;
    }
    if (!managed) {
      return "unchanged";
    }
  }
  const written = asPlainObject(backup.written) ?? {};
  let outcome = /** @type {"restored" | "stripped"} */ (hasBackup ? "restored" : "stripped");
  const configSnapshot = backup.configSnapshot;
  const modelsSnapshot = backup.modelsSnapshot;

  if (configSnapshot) {
    if (configNow.existed && written.config === sha256(configNow.raw)) {
      await restoreSnapshot(configSnapshot, configPath);
    } else if (configNow.existed) {
      const doc = parseOmpDocument(configNow.raw, "config.yml");
      revertOmpConfig(doc, configSnapshot.existed ? configSnapshot.raw : "");
      await writeFileAtomic(configPath, serializeOmpDocument(doc), { mode: configSnapshot.mode ?? 0o600 });
      outcome = "stripped";
    } else if (configSnapshot.existed) {
      await restoreSnapshot(configSnapshot, configPath);
    }
  } else if (configNow.existed) {
    const doc = parseOmpDocument(configNow.raw, "config.yml");
    revertOmpConfig(doc, "");
    await writeFileAtomic(configPath, serializeOmpDocument(doc), { mode: 0o600 });
    outcome = "stripped";
  }

  if (modelsSnapshot) {
    if (modelsNow.existed && written.models === sha256(modelsNow.raw)) {
      await restoreSnapshot(modelsSnapshot, modelsPath);
    } else if (modelsNow.existed) {
      const doc = parseOmpDocument(modelsNow.raw, "models.yml");
      revertOmpModels(doc, modelsSnapshot.existed ? modelsSnapshot.raw : "");
      await writeFileAtomic(modelsPath, serializeOmpDocument(doc), { mode: modelsSnapshot.mode ?? 0o600 });
      outcome = "stripped";
    } else if (modelsSnapshot.existed) {
      await restoreSnapshot(modelsSnapshot, modelsPath);
    }
  } else if (modelsNow.existed) {
    const doc = parseOmpDocument(modelsNow.raw, "models.yml");
    revertOmpModels(doc, "");
    await writeFileAtomic(modelsPath, serializeOmpDocument(doc), { mode: 0o600 });
    outcome = "stripped";
  }

  await unlinkIfExists(ompBackupPath(dataDir, configPath));
  return outcome;
}

/**
 * Re-point an enabled omp config's literal Fireworks key on login/rotation.
 * Returns whether the file changed.
 */
export async function refreshOmpGatewayKey({ configPath, modelsPath, dataDir, fireworksKey }) {
  const key = fireworksKey?.trim();
  if (!key) return false;
  const backup = await readOmpBackup(dataDir, configPath);
  const [configFile, modelsFile] = await Promise.all([
    readOmpConfigIfExists(configPath),
    readOmpModelsIfExists(modelsPath),
  ]);
  const managed = backup.configSnapshot !== undefined
    || isNexusManagedOmp(configFile.config, modelsFile.models);
  if (!managed) return false;
  const current = ompStoredApiKey(modelsFile.models);
  const mode = ompAuthKeyMode(current);
  if (current === key) return false;
  if (mode !== "missing" && mode !== "env-reference" && mode !== "literal") return false;
  const doc = parseOmpDocument(modelsFile.raw, "models.yml");
  const providers = ensureMapNode(doc, doc, "providers");
  const provider = ensureMapNode(doc, providers, OMP_FIREWORKS_PROVIDER_ID);
  provider.set("apiKey", key);
  const nextRaw = serializeOmpDocument(doc);
  await writeFileAtomic(modelsPath, nextRaw, { mode: modelsFile.mode ?? 0o600 });
  if (backup.configSnapshot) {
    await markWritten(dataDir, configPath, { models: sha256(nextRaw) });
  }
  return true;
}

/** Drop saved BYOK provider headers from providers.fireworks.headers. */
export async function removeOmpSavedProviderKeys({ configPath, modelsPath, dataDir, headerNames }) {
  const { existed, raw, models } = await readOmpModelsIfExists(modelsPath);
  if (!existed) return false;
  const headers = ompStoredHeaders(models);
  const names = new Set(headerNames.map((name) => name.toLowerCase()));
  const kept = Object.fromEntries(
    Object.entries(headers).filter(([name]) => !names.has(name.toLowerCase())),
  );
  if (Object.keys(kept).length === Object.keys(headers).length) return false;
  const doc = parseOmpDocument(raw, "models.yml");
  const providers = ensureMapNode(doc, doc, "providers");
  const provider = ensureMapNode(doc, providers, OMP_FIREWORKS_PROVIDER_ID);
  if (Object.keys(kept).length) {
    provider.set("headers", doc.createNode(kept));
  } else {
    provider.delete("headers");
  }
  const nextRaw = serializeOmpDocument(doc);
  await writeFileAtomic(modelsPath, nextRaw, { mode: 0o600 });
  if (configPath && dataDir) {
    const backup = await readOmpBackup(dataDir, configPath);
    if (backup.configSnapshot) {
      await markWritten(dataDir, configPath, { models: sha256(nextRaw) });
    }
  }
  return true;
}
