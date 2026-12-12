import { readdir, stat } from "node:fs/promises";
import path from "node:path";

import { readGlobalConfig } from "../../config/global-config.mjs";
import { piPathsFor } from "../../harness/context.mjs";
import { HARNESS } from "../../harness/id.mjs";
import { readJsonIfExists } from "../../io/json.mjs";
import { piNexusProviderStatus, readPiProfile, refreshPiCatalog } from "./core.mjs";
import { readConfigFile } from "../opencode/nexus-plugin/ultrafast.mjs";
import { installPiExtension, isPiExtensionStale, piExtensionDir } from "./nexus-extension.mjs";

export async function backedUpPiSettingsPaths(home) {
  const dir = piPathsFor({ home }).dataDir;
  const names = await readdir(dir).catch(() => []);
  const found = [];
  for (const name of names) {
    if (!/^settings-backup\.[0-9a-f]{16}\.json$/.test(name)) continue;
    const fullPath = path.join(dir, name);
    const stats = await stat(fullPath).catch(() => null);
    if (!stats?.isFile()) continue;
    const backup = await readJsonIfExists(fullPath).catch(() => ({}));
    if (typeof backup?.filePath === "string" && path.isAbsolute(backup.filePath)) {
      found.push(piPathsFor({ home, settingsPath: path.resolve(backup.filePath) }));
    }
  }
  return found;
}

export async function managedAzurePiSettingsPaths(home) {
  const profile = await readPiProfile(home).catch(() => ({}));
  const found = [];
  const coveredModels = new Set();
  if (Array.isArray(profile?.managedAzureConfigs)) {
    for (const entry of profile.managedAzureConfigs) {
      if (typeof entry?.settingsPath === "string" && path.isAbsolute(entry.settingsPath)
        && typeof entry?.modelsPath === "string" && path.isAbsolute(entry.modelsPath)) {
        const resolvedModelsPath = path.resolve(entry.modelsPath);
        const resolvedSettingsPath = path.resolve(entry.settingsPath);
        coveredModels.add(resolvedModelsPath);
        found.push({
          ...piPathsFor({ home, settingsPath: resolvedSettingsPath }),
          ...(typeof entry.authPath === "string" && path.isAbsolute(entry.authPath) ? { authPath: path.resolve(entry.authPath) } : {}),
          modelsPath: resolvedModelsPath,
          ...(typeof entry.dataDir === "string" && path.isAbsolute(entry.dataDir) ? { dataDir: path.resolve(entry.dataDir) } : {}),
        });
      }
    }
  }
  if (Array.isArray(profile?.managedAzurePaths)) {
    for (const modelsPath of profile.managedAzurePaths) {
      if (typeof modelsPath === "string" && path.isAbsolute(modelsPath)) {
        const resolvedModelsPath = path.resolve(modelsPath);
        if (coveredModels.has(resolvedModelsPath)) continue;
        found.push({
          ...piPathsFor({ home, settingsPath: path.join(path.dirname(resolvedModelsPath), "settings.json") }),
          modelsPath: resolvedModelsPath,
        });
      }
    }
  }
  return found;
}

/**
 * Recompute an enabled Pi's Nexus model rows (see refreshPiCatalog), checking
 * the canonical config, recorded custom `--settings-path` configs, any custom
 * configs with an active Nexus settings snapshot, and tracked managed Azure
 * models paths.
 * @param {string} home
 * @returns {Promise<boolean>} true when Pi's config was updated
 */
export async function refreshPiCatalogForHome(home) {
  if (!home) {
    return false;
  }
  const defaultPaths = piPathsFor({ home });
  const defaultDataDir = path.resolve(defaultPaths.dataDir);
  const bySettings = new Map();
  const candidates = [
    defaultPaths,
    ...await piUpgradePaths(home),
    ...await managedAzurePiSettingsPaths(home),
    ...await backedUpPiSettingsPaths(home),
  ];
  for (const paths of candidates) {
    const key = path.resolve(paths.settingsPath);
    const existing = bySettings.get(key);
    if (!existing) {
      bySettings.set(key, { ...paths });
      continue;
    }
    const base = piPathsFor({ home, settingsPath: key });
    if (paths.authPath && path.resolve(paths.authPath) !== path.resolve(base.authPath)
      && path.resolve(existing.authPath || base.authPath) === path.resolve(base.authPath)) {
      existing.authPath = paths.authPath;
    }
    if (paths.modelsPath && path.resolve(paths.modelsPath) !== path.resolve(base.modelsPath)
      && path.resolve(existing.modelsPath || base.modelsPath) === path.resolve(base.modelsPath)) {
      existing.modelsPath = paths.modelsPath;
    }
    if (paths.dataDir && path.resolve(paths.dataDir) !== defaultDataDir
      && path.resolve(existing.dataDir || defaultDataDir) === defaultDataDir) {
      existing.dataDir = paths.dataDir;
    }
  }
  const pathsList = [...bySettings.values()];
  let changed = false;
  let firstError = null;
  for (const paths of pathsList) {
    try {
      if (await refreshPiCatalog({ ...paths, home })) {
        changed = true;
      }
    } catch (error) {
      if (!firstError || error?.code === "PI_PROJECT_TRUST_REVOKED") {
        firstError = error;
      }
    }
  }
  if (firstError) {
    throw firstError;
  }
  return changed;
}

/**
 * The Pi configs an upgrade looks at: the default one while Pi is enabled,
 * plus every `on --settings-path` config Nexus recorded (routed or not, the
 * default's state says nothing about them).
 * @param {string} home
 */
async function piUpgradePaths(home) {
  const entry = (await readGlobalConfig(home)).harnesses[HARNESS.PI];
  return [
    ...(entry?.enabled ? [piPathsFor({ home })] : []),
    ...(entry?.customPaths ?? []).map((overrides) => piPathsFor({ home, ...overrides })),
  ];
}

/**
 * Install or refresh the Nexus extension (the served-model footer line) for
 * each Pi config Nexus routes through Fireworks, the default one and any
 * recorded `--settings-path` one, so users who ran `on` before it existed get
 * it without another `on`. Offline: a file copy. A folder of the same name
 * Nexus didn't create is left alone. Configs sharing an extension folder are
 * handled once. One that fails doesn't stop the rest; the failure is thrown
 * after them, so the upgrade notice asks for `on`.
 * @param {string} home
 * @returns {Promise<boolean>} true when an extension was installed or refreshed
 */
export async function migratePiExtensionOnUpgrade(home) {
  if (!home) return false;
  let installed = false;
  const failed = new Set();
  const seen = new Set();
  for (const paths of await piUpgradePaths(home)) {
    const dir = piExtensionDir(paths.settingsPath);
    if (seen.has(dir)) continue;
    // An unreadable config doesn't claim the folder: a sibling config may still route it.
    try {
      // Bounded and non-blocking first, so a FIFO or huge file can't hang or flood the upgrade.
      await Promise.all([paths.settingsPath, paths.authPath].map((file) => readConfigFile(file).catch((error) => {
        if (error?.code !== "ENOENT") throw error;
      })));
      if (await piNexusProviderStatus({ ...paths, home }) !== "fireworks") continue;
    } catch {
      failed.add(dir);
      continue;
    }
    seen.add(dir);
    failed.delete(dir);
    try {
      if (!isPiExtensionStale(paths.settingsPath)) continue;
      if (!await installPiExtension(paths.settingsPath)) throw new Error("install failed");
      installed = true;
    } catch {
      failed.add(dir);
    }
  }
  if (failed.size) throw new Error(`could not install the Pi extension folder at ${[...failed].join(", ")}`);
  return installed;
}
