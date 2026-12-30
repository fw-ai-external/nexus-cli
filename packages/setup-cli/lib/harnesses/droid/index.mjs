import process from "node:process";
import { printModelAccessNote, printStructuredHarnessStatus } from "../../harness/status-display.mjs";
import { printDroidRestartHint, printNote } from "../../cli/messages.mjs";
import { readGlobalConfig } from "../../config/global-config.mjs";
import { defaultMainModel, normalizeModelId, shortFireworksModelName } from "../../fireworks/model-id.mjs";
import { loadRegisterableModels } from "../../fireworks/models.mjs";
import { byokEnvFromHeaders } from "../../firerouter/core.mjs";
import {
  DROID_API_KEY_ENV,
  DROID_FIREWORKS_BASE_URL,
  DROID_PROVIDER,
  disableDroidFireworks,
  droidBackupPath,
  droidCurrentModelId,
  droidModelId,
  droidRoutedByNexus,
  droidKeyHelperCommand,
  droidSelectedFireworksRow,
  droidStoredHeaders,
  droidStoredKey,
  enableDroidFireworks,
  droidRowWireId,
  inspectDroidBackup,
  nexusDroidRows,
  readDroidBackup,
  readDroidSettingsIfExists,
  retireDroidBackup,
} from "./core.mjs";
import {
  DROID_KEY_HELPER_ENV,
  DROID_KEY_HELPER_NO_STORED_KEY,
  droidKeyHelperNote,
  droidKeyHelperProblem,
  droidKeyHelperReadsHome,
  droidKeyHelperTargetHome,
  planDroidKeyHelper,
} from "./key-helper.mjs";
import { envVarFromApiKeyRef, isEnvConfigRef } from "../../keys/config-ref.mjs";
import { runsLeanExporter } from "../claude/env-key.mjs";
import { isFireworksShapedKey } from "../../keys/key-type.mjs";
import { LIVE_KEY } from "../../keys/key-current.mjs";
import { defineHarnessProfile, harnessModelAccess } from "../../harness/engine.mjs";
import {
  customHarnessPathOverrides,
  droidPathsFor,
  ensureHomeForHarness,
  formatHarnessRepairCommand,
} from "../../harness/context.mjs";
import { HARNESS } from "../../harness/id.mjs";
import { harnessStatusKeySource } from "../../keys/api-key.mjs";
import { fireworksInferenceUrl, recordedHarnessResidency } from "../../fireworks/residency.mjs";
import { warn } from "../../ui.mjs";

/** A short model id for status output; the rows keep the full wire id. */
function shortModelId(model) {
  return typeof model === "string" && model ? shortFireworksModelName(normalizeModelId(model)) : null;
}

const LABEL = "Factory Droid";

function droidRepairCommand(ctx) {
  return formatHarnessRepairCommand(
    "nexus factory on",
    customHarnessPathOverrides(ctx, HARNESS.FACTORY, droidPathsFor),
  );
}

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
  enable: async ({ ctx, paths, effectiveKey, modelId, carriedBackup = null, byokHeaders = {}, telemetryHeaders = {} }) => {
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
      carriedBackup,
    });
  },
  restartHint: () => printDroidRestartHint({ off: false }),
  disable: ({ paths, recreatedBackup }) => disableDroidFireworks({
    recreatedBackup,
    settingsPath: paths.settingsPath,
    dataDir: paths.dataDir,
  }),
  backupPath: (paths) => droidBackupPath(paths.dataDir, paths.settingsPath),
  inspectBackup: (paths) => inspectDroidBackup(paths),
  readBackup: (paths) => readDroidBackup(paths),
  retireBackup: (paths) => retireDroidBackup(paths),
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
      const row = droidSelectedFireworksRow(await readRouted(ctx));
      const command = typeof row?.apiKeyHelper === "string" ? row.apiKeyHelper.trim() : "";
      return command && runsLeanExporter(command)
        ? droidKeyHelperProblem(command, { repairText: `Run ${droidRepairCommand(ctx)} to repair it.` })
        : "";
    } catch {
      return "";
    }
  },

  async status(ctx) {
    ensureHomeForHarness(ctx, HARNESS.FACTORY);
    const settings = await readRouted(ctx);
    const routed = Boolean(settings);
    const selectedRow = routed ? droidSelectedFireworksRow(settings) : null;
    const rawApiKey = typeof selectedRow?.apiKey === "string" ? selectedRow.apiKey.trim() : "";
    const helperCommand = typeof selectedRow?.apiKeyHelper === "string" ? selectedRow.apiKeyHelper.trim() : "";
    const anyHelper = Boolean(helperCommand);
    const usesNexusHelper = anyHelper && runsLeanExporter(helperCommand);
    const envVar = envVarFromApiKeyRef(rawApiKey, DROID_API_KEY_ENV);
    const envRef = Boolean(envVar);
    const literalKey = rawApiKey && !rawApiKey.startsWith("$") && !envRef ? rawApiKey : "";
    const apiKeyMode = !routed
      ? "missing"
      : anyHelper
        ? "helper"
        : envRef
          ? "env-reference"
          : literalKey
            ? "literal"
            : "missing";
    let hasAuthToken = false;
    let keyFetchProblem = "";
    if (apiKeyMode === "literal") {
      hasAuthToken = isFireworksShapedKey(literalKey);
    } else if (apiKeyMode === "env-reference") {
      const envVal = Object.hasOwn(process.env, envVar) ? process.env[envVar] : undefined;
      hasAuthToken = isFireworksShapedKey(envVal?.trim());
    } else if (apiKeyMode === "helper") {
      if (usesNexusHelper) {
        // Keychain-free check: config.json's key reference says whether Nexus holds a key.
        const helperHome = droidKeyHelperTargetHome(helperCommand) || ctx.home;
        const config = helperHome ? await readGlobalConfig(helperHome).catch(() => null) : null;
        const ref = typeof config?.apiKey === "string" ? config.apiKey.trim() : "";
        const hasStoredKey = config ? Boolean(ref) && !isEnvConfigRef(ref) : null;
        keyFetchProblem = droidKeyHelperProblem(helperCommand, { repairText: `Run ${droidRepairCommand(ctx)} to repair it.` })
          || (hasStoredKey === false ? DROID_KEY_HELPER_NO_STORED_KEY : "");
        hasAuthToken = !keyFetchProblem && (hasStoredKey ?? true);
      } else {
        hasAuthToken = true;
      }
    }
    const payload = {
      harness: HARNESS.FACTORY,
      provider: routed ? "fireworks" : null,
      baseUrl: fireworksInferenceUrl(DROID_FIREWORKS_BASE_URL, recordedHarnessResidency(HARNESS.FACTORY, ctx.home)),
      modelProvider: DROID_PROVIDER,
      hasAuthToken,
      apiKeyMode,
      ...(usesNexusHelper ? { keyFetchProblem } : {}),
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
      keySource: harnessStatusKeySource(HARNESS.FACTORY, payload.provider, {
        authMode: payload.apiKeyMode,
        usesNexusHelper,
      }),
    });
    if (payload.keyFetchProblem) {
      console.log("");
      console.log(warn(payload.keyFetchProblem));
    }
    printModelAccessNote(HARNESS.FACTORY, payload.modelAccess);
  },
});
