import {
  isModelEnabledOnAccount,
  isModelIdValidationApplicable,
  modelNotAvailableMessage,
} from "./model-access.mjs";
import { isDefiniteRefusal, readBoundedJson } from "./gateway-fetch.mjs";
import { findLoraAddonEntry, normalizeModelId, rememberVerifiedPublicLora, shortFireworksModelName } from "./model-id.mjs";
import { loadServerlessCatalog, resolveServerlessGatewayUrl } from "./models.mjs";
import { getServerlessCatalogSnapshot } from "./serverless-catalog-cache.mjs";

const PUBLIC_MODEL_LOOKUP_TIMEOUT_MS = 10_000;
const PUBLIC_MODEL_LOOKUP_MAX_BYTES = 256 * 1024;
const PUBLIC_MODEL_SLUG_RE = /^[a-z0-9][a-z0-9._-]*$/i;
const PUBLIC_MODEL_ACCOUNT = "fireworks";
const PUBLIC_MODEL_PREFIX = `accounts/${PUBLIC_MODEL_ACCOUNT}/models/`;
const LORA_MODEL_KIND = "HF_PEFT_ADDON";

function isUnlisted(loaded, id) {
  // Match the shortened ref, not its last segment. A last-segment hit would
  // admit `fireworks/kimi-k3` or `accounts/acme/models/kimi-k3` whenever the
  // public slug is listed.
  return !isModelEnabledOnAccount(id, loaded.catalog, loaded.accountModelIds ?? []);
}

function unlistedModel(loaded, modelIds) {
  return modelIds.find((id) => isUnlisted(loaded, id));
}

function publicModelSlug(modelId) {
  const id = String(normalizeModelId(String(modelId ?? "")) ?? "").replace(/\[1m\]$/i, "");
  const ref = String(shortFireworksModelName(id) ?? "");
  return PUBLIC_MODEL_SLUG_RE.test(ref) ? ref : "";
}

function fullLoraName(modelId) {
  const suffix = /\[1m\]$/i.exec(modelId)?.[0] ?? "";
  return `${PUBLIC_MODEL_PREFIX}${publicModelSlug(modelId)}${suffix}`;
}

function isModelRecord(model) {
  return Boolean(model) && typeof model === "object" && typeof model.name === "string" && model.name !== "";
}

function isPublicReadyLoraRecord(model, slug) {
  return isModelRecord(model)
    && model.name === `${PUBLIC_MODEL_PREFIX}${slug}`
    && model.public === true
    && model.state === "READY"
    && model.kind === LORA_MODEL_KIND;
}

/**
 * Look up a public Fireworks model the serverless catalog doesn't list.
 * `verified` is false when the gateway gave no definite answer.
 * @param {string} modelId
 * @param {string} apiKey
 * @returns {Promise<{ allowed: boolean, verified: boolean }>}
 */
async function lookupPublicLora(modelId, apiKey) {
  const slug = publicModelSlug(modelId);
  if (!slug) return { allowed: false, verified: true };
  try {
    const response = await fetch(
      `${resolveServerlessGatewayUrl()}/v1/accounts/${PUBLIC_MODEL_ACCOUNT}/models/${encodeURIComponent(slug)}`,
      {
        headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
        signal: AbortSignal.timeout(PUBLIC_MODEL_LOOKUP_TIMEOUT_MS),
      },
    );
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      return { allowed: false, verified: isDefiniteRefusal(response.status) };
    }
    const model = await readBoundedJson(response, PUBLIC_MODEL_LOOKUP_MAX_BYTES);
    return isModelRecord(model)
      ? { allowed: isPublicReadyLoraRecord(model, slug), verified: true }
      : { allowed: false, verified: false };
  } catch {
    return { allowed: false, verified: false };
  }
}

/**
 * Load the serverless catalog for explicit model choices. When a fresh cache
 * doesn't list one of `modelIds`, ask the gateway once before answering: a
 * cache from an older release has no account list, and the account may have
 * enabled the model since. A failed refresh keeps the cached answer and adds
 * `refreshFailure`, the reason. Throws only when the first load does.
 * @param {string} apiKey
 * @param {string[]} modelIds
 * @param {{ bounded?: boolean }} [options]
 */
export async function loadServerlessCatalogFor(apiKey, modelIds, { bounded = false } = {}) {
  const loaded = await loadServerlessCatalog({ apiKey, bounded });
  const applicable = modelIds.filter(Boolean).filter(isModelIdValidationApplicable);
  if (loaded.source !== "cache" || !applicable.length || !unlistedModel(loaded, applicable)) {
    return loaded;
  }
  const failed = (reason) => ({ ...loaded, refreshFailure: reason || "Fireworks didn't return the model list." });
  return loadServerlessCatalog({ apiKey, refresh: true, bounded: true })
    .then((refreshed) => (refreshed.source === "network" ? refreshed : failed(refreshed.staleReason)))
    .catch((error) => failed(error?.message));
}

/**
 * Throw if any provided model id isn't a real Fireworks serverless model.
 *
 * Checks every applicable id against the account's enabled models: the coding
 * picker catalog plus the non-coding models the account can use. An id neither
 * lists is still accepted when Fireworks reports it as a public, ready LoRA
 * add-on: those are served without a catalog row. Validation
 * is skipped (no throw) when:
 *   - no id needs validating (all empty / firerouter / custom deployment), or
 *   - the catalog fetch fails (offline) — we can't verify, so we don't block.
 *
 * @param {string[]} modelIds
 * @param {{ apiKey: string }} opts
 * @returns {Promise<string[]>} `modelIds` to write, in order: a LoRA add-on by
 *   its full resource name, the only one inference accepts for it.
 */
export async function assertRequestedModelsServable(modelIds, { apiKey } = {}) {
  const applicable = modelIds.filter(Boolean).filter(isModelIdValidationApplicable);
  if (applicable.length === 0) return modelIds;
  let loaded;
  try {
    loaded = await loadServerlessCatalogFor(apiKey, applicable);
  } catch {
    return modelIds; // offline / fetch failed — can't verify, don't block
  }
  const accountModelIds = loaded.accountModelIds ?? [];
  if (!Array.isArray(loaded.catalog) || (loaded.catalog.length === 0 && accountModelIds.length === 0)) return modelIds;
  // A listed LoRA add-on is looked up like an unlisted one: its row says the
  // account has the base model, not that it may use the add-on.
  const isListedLoraAddon = (id) => findLoraAddonEntry(loaded.catalog, id) !== undefined;
  const unlisted = [...new Set(applicable.filter((id) => isUnlisted(loaded, id) || isListedLoraAddon(id)))];
  if (unlisted.length === 0) return modelIds;
  // A plan limited to the `auto` mix serves nothing else, public add-ons included.
  const autoOnly = getServerlessCatalogSnapshot()?.limitedToAuto === true;
  const lookups = autoOnly
    ? unlisted.map(() => ({ allowed: false, verified: true }))
    : await Promise.all(unlisted.map((id) => lookupPublicLora(id, apiKey)));
  const index = lookups.findIndex((lookup) => !lookup.allowed);
  if (index === -1) {
    unlisted.forEach((id) => rememberVerifiedPublicLora(fullLoraName(id)));
    return modelIds.map((id) => (unlisted.includes(id) ? fullLoraName(id) : id));
  }
  // The cached list may predate the account enabling it: say the check was partial.
  const refresh = loaded.refreshFailure ? ` Nexus couldn't refresh the model list: ${loaded.refreshFailure}` : "";
  const lookup = lookups[index].verified ? "" : " Nexus couldn't check whether it is a public fine-tuned model.";
  const refused = unlisted[index];
  if (lookups[index].verified && isListedLoraAddon(refused)) {
    throw new Error(`Model "${shortFireworksModelName(refused)}" is in the model list, but this account can't use it. `
      + `Your organization's Model Access policy may block it.${refresh}`);
  }
  throw new Error(`${modelNotAvailableMessage(refused)}${refresh}${lookup}`);
}

/** Single-id convenience wrapper around {@link assertRequestedModelsServable}. */
export async function assertRequestedModelServable(modelId, opts) {
  const [servable] = await assertRequestedModelsServable([modelId], opts);
  return servable;
}
