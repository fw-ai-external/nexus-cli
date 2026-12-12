import {
  isModelIdValidationApplicable,
  isModelInCatalog,
  modelNotAvailableMessage,
} from "./model-access.mjs";
import { loadServerlessCatalog } from "./models.mjs";

/**
 * Throw if any provided model id isn't a real Fireworks serverless model.
 *
 * Fetches the live serverless catalog once and checks every applicable id
 * against it. Validation is skipped (no throw) when:
 *   - no id needs validating (all empty / firerouter / custom deployment), or
 *   - the catalog fetch fails (offline) — we can't verify, so we don't block.
 *
 * @param {string[]} modelIds
 * @param {{ apiKey: string }} opts
 * @returns {Promise<void>}
 */
export async function assertRequestedModelsServable(modelIds, { apiKey } = {}) {
  const applicable = modelIds.filter(Boolean).filter(isModelIdValidationApplicable);
  if (applicable.length === 0) return;
  let catalog;
  try {
    ({ catalog } = await loadServerlessCatalog({ apiKey }));
  } catch {
    return; // offline / fetch failed — can't verify, don't block
  }
  if (!Array.isArray(catalog) || catalog.length === 0) return;
  for (const id of applicable) {
    // Match the shortened ref, not its last segment. A last-segment hit would
    // admit `fireworks/kimi-k3` or `accounts/acme/models/kimi-k3` whenever the
    // public slug is listed.
    if (!isModelInCatalog(id, catalog)) {
      throw new Error(modelNotAvailableMessage(id));
    }
  }
}

/** Single-id convenience wrapper around {@link assertRequestedModelsServable}. */
export function assertRequestedModelServable(modelId, opts) {
  return assertRequestedModelsServable([modelId], opts);
}
