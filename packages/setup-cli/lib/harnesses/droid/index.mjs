import { printModelAccessNote, printStructuredHarnessStatus } from "../../harness/status-display.mjs";
import { printDroidRestartHint, printNote } from "../../cli/messages.mjs";
import { defaultMainModel, normalizeModelId } from "../../fireworks/model-id.mjs";
import { loadRegisterableModels } from "../../fireworks/models.mjs";
import { byokEnvFromHeaders } from "../../firerouter/core.mjs";
import {
  DROID_API_KEY_ENV,
  DROID_FIREWORKS_BASE_URL,
  DROID_PROVIDER,
  disableDroidFireworks,
  droidCurrentModelId,
  droidModelId,
  droidRoutedByNexus,
  droidKeyHelperCommand,
  droidStoredHeaders,
  droidStoredKey,
  enableDroidFireworks,
  droidRowWireId,
  nexusDroidRows,
  readDroidSettingsIfExists,
} from "./core.mjs";
import { DROID_KEY_HELPER_ENV, droidKeyHelperNote, droidKeyHelperReadsHome, droidKeyHelperProblem, planDroidKeyHelper } from "./key-helper.mjs";
import { harnessHasFullKey } from "../../keys/harness-api-key.mjs";
import { LIVE_KEY } from "../../keys/key-current.mjs";
import { defineHarnessProfile, harnessModelAccess } from "../../harness/engine.mjs";
import { droidPathsFor, ensureHomeForHarness } from "../../harness/context.mjs";
import { HARNESS } from "../../harness/id.mjs";
import { harnessStatusKeySource } from "../../keys/api-key.mjs";
import { fireworksInferenceUrl, recordedHarnessResidency } from "../../fireworks/residency.mjs";

/** A short model id for status output; the rows keep the full wire id. */
function shortModelId(model) {
  return typeof model === "string" && model ? normalizeModelId(model) : null;
}

const LABEL = "Factory Droid";

/** Status reads never throw or block: an unreadable settings.json reads as not routed. */
async function readRouted(ctx) {
  const { settings } = await readDroidSettingsIfExists(droidPathsFor(ctx).settingsPath, { lenient: true });
  return droidRoutedByNexus(settings) ? settings : null;
}

/** The Fireworks model Droid selects while routed (see HarnessAdapter.configuredModels). */
async function droidConfiguredModels(ctx) {
  const settings = await readRouted(ctx);
  const model = settings ? droidCurrentModelId(settings) : null;
  return model ? [{ slot: "main", model }] : [];
}

export default defineHarnessProfile({
  id: HARNESS.FACTORY,
  label: LABEL,
  configuredModels: droidConfiguredModels,
  resolveKey: async (ctx) => droidStoredKey(await readRouted(ctx)),
  paths: (ctx) => droidPathsFor(ctx),
  keyEnvRef: DROID_API_KEY_ENV,
  // Each Nexus row's `extraHeaders` ride its requests: telemetry, the
  // `nexus auto` scope, and the provider keys Nexus Auto reads.
  firerouter: {
    byok: "value",
    autoCatalog: true,
  },
  telemetryHeaders: true,
  readByokEnv: async (_ctx, paths) => {
    try {
      const { settings } = await readDroidSettingsIfExists(paths.settingsPath);
      return byokEnvFromHeaders(droidStoredHeaders(settings));
    } catch {
      // An unparseable settings.json has no keys to keep; `on` reports it.
      return {};
    }
  },
  getExistingHarnessKey: async (_ctx, paths) => {
    const { settings } = await readDroidSettingsIfExists(paths.settingsPath);
    return droidStoredKey(settings);
  },
  enable: async ({ ctx, paths, effectiveKey, modelId, byokHeaders = {}, telemetryHeaders = {} }) => {
    // Droid's picker shows one row per model the account serves, as the
    // other picker harnesses list them. A TTL-cached snapshot serves offline;
    // with neither, `on` still connects with the rows already there plus the
    // selected model, and a later `on` fills in the rest.
    let catalogModelIds = [];
    let catalogAvailable = false;
    try {
      ({ ids: catalogModelIds, available: catalogAvailable } = await loadRegisterableModels({ apiKey: effectiveKey }));
    } catch {
      if (!ctx?.quiet) {
        printNote("Couldn't load your model list, so Droid gets only the selected model for now. Run `nexus factory` again when you're online.");
      }
    }
    // The rows fetch the key from Nexus's key store where Droid can (see
    // key-helper.mjs); otherwise they carry it, as before.
    const keyHelper = await planDroidKeyHelper({ home: ctx.home, effectiveKey });
    if (!ctx?.quiet) {
      let note = droidKeyHelperNote(keyHelper.blocker);
      if (!note && keyHelper.blocker === "disabled" && droidKeyHelperCommand(await readRouted(ctx))) {
        note = `Saved the Fireworks key in Droid's settings.json again: ${DROID_KEY_HELPER_ENV}=0 is set.`;
      }
      if (note) printNote(note);
    }
    return enableDroidFireworks({
      settingsPath: paths.settingsPath,
      dataDir: paths.dataDir,
      effectiveApiKey: effectiveKey,
      apiKeyHelper: keyHelper.command,
      modelId,
      headers: { ...telemetryHeaders, ...byokHeaders },
      catalogModelIds,
      catalogAvailable,
    });
  },
  restartHint: () => printDroidRestartHint({ off: false }),
  disable: ({ paths }) => disableDroidFireworks({
    settingsPath: paths.settingsPath,
    dataDir: paths.dataDir,
  }),
  restartHintOff: (outcome) => {
    if (outcome !== "unchanged") {
      printDroidRestartHint({ off: true });
    }
  },
  // Strict read: an unreadable settings.json throws, so restore decisions
  // (uninstall) fall back to the recorded enabled flag instead of treating
  // the file as disconnected and dropping its backup.
  async providerStatus(ctx) {
    ensureHomeForHarness(ctx, HARNESS.FACTORY);
    const { settings } = await readDroidSettingsIfExists(droidPathsFor(ctx).settingsPath);
    return droidRoutedByNexus(settings) ? "fireworks" : null;
  },

  async keyInUse(ctx) {
    ensureHomeForHarness(ctx, HARNESS.FACTORY);
    const settings = await readRouted(ctx);
    // Droid fetches the stored key itself, so it is always the current one,
    // as long as the helper reads this home's key store and can run.
    const helper = droidKeyHelperCommand(settings);
    if (helper) return droidKeyHelperReadsHome(helper, ctx.home) ? LIVE_KEY : null;
    return droidStoredKey(settings) || null;
  },

  async keyFetchProblem(ctx) {
    try {
      ensureHomeForHarness(ctx, HARNESS.FACTORY);
      const command = droidKeyHelperCommand(await readRouted(ctx));
      return command ? droidKeyHelperProblem(command) : "";
    } catch {
      return "";
    }
  },

  async status(ctx) {
    ensureHomeForHarness(ctx, HARNESS.FACTORY);
    const settings = await readRouted(ctx);
    const routed = Boolean(settings);
    const storedKey = routed ? droidStoredKey(settings) : "";
    // Presence only: reading the stored key here would cost a keychain
    // prompt on every status call.
    const hasAuthToken = await harnessHasFullKey(ctx, async () => storedKey);
    const payload = {
      harness: HARNESS.FACTORY,
      provider: routed ? "fireworks" : null,
      baseUrl: fireworksInferenceUrl(DROID_FIREWORKS_BASE_URL, recordedHarnessResidency(HARNESS.FACTORY, ctx.home)),
      modelProvider: DROID_PROVIDER,
      hasAuthToken,
      apiKeyMode: !routed ? "missing" : droidKeyHelperCommand(settings) ? "helper" : storedKey ? "literal" : "env-reference",
      defaults: { main: normalizeModelId(droidModelId(defaultMainModel())) },
      current: { main: routed ? shortModelId(droidCurrentModelId(settings)) : null },
      models: routed ? nexusDroidRows(settings).map((row) => shortModelId(droidRowWireId(row))) : [],
    };

    payload.modelAccess = await harnessModelAccess(HARNESS.FACTORY, ctx);

    if (ctx.json) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }

    printStructuredHarnessStatus(HARNESS.FACTORY, {
      provider: payload.provider,
      keyConfigured: payload.hasAuthToken,
      authMode: payload.apiKeyMode,
      model: payload.current.main,
      keySource: harnessStatusKeySource(HARNESS.FACTORY, payload.provider),
    });
    printModelAccessNote(HARNESS.FACTORY, payload.modelAccess);
  },
});
