import { printModelAccessNote, printStructuredHarnessStatus } from "../../harness/status-display.mjs";
import { printOmpRestartHint } from "../../cli/messages.mjs";
import { defaultMainModel } from "../../fireworks/model-id.mjs";
import { loadRegisterableModels } from "../../fireworks/models.mjs";
import { byokEnvFromHeaders } from "../../firerouter/core.mjs";
import { isFireworksKey } from "../../keys/key-type.mjs";
import { harnessStatusKeySource } from "../../keys/api-key.mjs";
import { defineHarnessProfile, harnessModelAccess } from "../../harness/engine.mjs";
import { ensureHomeForHarness, ompPathsFor } from "../../harness/context.mjs";
import { HARNESS } from "../../harness/id.mjs";
import {
  disableOmpFireworks,
  enableOmpFireworks,
  isNexusManagedOmp,
  ompAuthKeyMode,
  ompCurrentModelId,
  ompLiteralKey,
  ompProviderStatus,
  ompRoutedByNexus,
  ompStoredApiKey,
  ompStoredHeaders,
  readOmpConfigIfExists,
  readOmpModelsIfExists,
} from "./core.mjs";

async function readOmpState(paths) {
  const [configFile, modelsFile] = await Promise.all([
    readOmpConfigIfExists(paths.configPath).catch(() => ({ existed: false, raw: "", config: {} })),
    readOmpModelsIfExists(paths.modelsPath).catch(() => ({ existed: false, raw: "", models: {} })),
  ]);
  return { config: configFile.config, models: modelsFile.models };
}

async function ompResolveKey(ctx) {
  const { modelsPath } = ompPathsFor(ctx);
  const { models } = await readOmpModelsIfExists(modelsPath).catch(() => ({ models: {} }));
  const key = ompLiteralKey(models);
  return isFireworksKey(key) ? key : "";
}

async function ompConfiguredModels(ctx) {
  const paths = ompPathsFor(ctx);
  const { config, models } = await readOmpState(paths);
  if (!(await ompRoutedByNexus(paths, config, models))) {
    return [];
  }
  const model = ompCurrentModelId(config);
  return model ? [{ slot: "main", model }] : [];
}

export default defineHarnessProfile({
  id: HARNESS.OMP,
  label: "Oh My Pi (omp)",
  configuredModels: ompConfiguredModels,
  resolveKey: ompResolveKey,
  paths: (ctx) => ompPathsFor(ctx),
  keyEnvRef: "FIREWORKS_API_KEY",
  // The Fireworks provider's headers ride every main-model request: telemetry,
  // the `nexus auto` scope, and provider keys Nexus Auto reads.
  firerouter: {
    byok: "value",
    autoCatalog: true,
  },
  telemetryHeaders: true,
  readByokEnv: async (_ctx, paths) => {
    const { models } = await readOmpModelsIfExists(paths.modelsPath).catch(() => ({ models: {} }));
    return byokEnvFromHeaders(ompStoredHeaders(models));
  },
  getExistingHarnessKey: async (_ctx, paths) => {
    const { config, models } = await readOmpState(paths);
    return ompProviderStatus(config) === "fireworks" ? ompStoredApiKey(models) : "";
  },
  enable: async ({ ctx, paths, effectiveKey, modelId, byokHeaders = {}, telemetryHeaders = {} }) => {
    const { ids: catalogModelIds } = await loadRegisterableModels({ apiKey: effectiveKey });
    return enableOmpFireworks({
      ...paths,
      home: ctx.home,
      effectiveApiKey: effectiveKey,
      modelId,
      byokHeaders,
      telemetryHeaders,
      catalogModelIds,
    });
  },
  restartHint: () => printOmpRestartHint(),
  disable: ({ paths }) => disableOmpFireworks({ ...paths }),
  restartHintOff: (outcome) => {
    if (outcome !== "unchanged") {
      printOmpRestartHint();
    }
  },
  async providerStatus(ctx) {
    ensureHomeForHarness(ctx, HARNESS.OMP);
    const paths = ompPathsFor(ctx);
    const { config, models } = await readOmpState(paths);
    return (await ompRoutedByNexus(paths, config, models)) ? "fireworks" : "default";
  },
  async keyInUse(ctx) {
    ensureHomeForHarness(ctx, HARNESS.OMP);
    const paths = ompPathsFor(ctx);
    const { config, models } = await readOmpState(paths);
    if (!(await ompRoutedByNexus(paths, config, models))) {
      return null;
    }
    const key = ompStoredApiKey(models);
    return ompAuthKeyMode(key) === "literal" ? key : null;
  },
  async status(ctx) {
    ensureHomeForHarness(ctx, HARNESS.OMP);
    const paths = ompPathsFor(ctx);
    const { config, models } = await readOmpState(paths);
    const routed = await ompRoutedByNexus(paths, config, models);
    const provider = routed ? "fireworks" : "default";
    const apiKey = ompStoredApiKey(models);
    const apiKeyMode = ompAuthKeyMode(apiKey);
    const hasAuthToken = apiKeyMode === "literal" && isFireworksKey(apiKey);
    const payload = {
      harness: HARNESS.OMP,
      provider,
      hasAuthToken,
      apiKeyMode,
      defaults: { main: defaultMainModel() },
      current: { main: routed ? ompCurrentModelId(config) : null },
      defaultRole: routed ? config.modelRoles?.default ?? null : null,
    };
    payload.modelAccess = await harnessModelAccess(HARNESS.OMP, ctx);

    if (ctx.json) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }

    printStructuredHarnessStatus(HARNESS.OMP, {
      provider: payload.provider,
      keyConfigured: payload.hasAuthToken,
      authMode: payload.apiKeyMode,
      model: payload.current.main,
      keySource: harnessStatusKeySource(HARNESS.OMP, provider),
    });
    printModelAccessNote(HARNESS.OMP, payload.modelAccess);
  },
});
