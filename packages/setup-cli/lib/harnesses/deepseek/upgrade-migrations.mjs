import { isEnabledFireworksHarness, readGlobalConfig, recordHarnessCustomPath } from "../../config/global-config.mjs";
import { savedAutoProviderKeys } from "../../config/auto-providers.mjs";
import { deepseekEnvironmentPathOverride, deepseekPathsFor, deepseekRecoveryInventory, deepseekRecoveryTargets } from "../../harness/context.mjs";
import { HARNESS } from "../../harness/id.mjs";
import { resolveAutoProviderKeyHeaders } from "../../firerouter/flag.mjs";
import { firerouterByokHeaders } from "../../firerouter/core.mjs";
import { readStoredFireworksKey } from "../../keys/export-key.mjs";
import { deepseekNexusProfile, migrateDeepseekFirerouterModel, migrateDeepseekProfile } from "./core.mjs";

class DeepseekProfileMigrationError extends AggregateError {
  constructor(failures) {
    super(failures.map(({ error }) => error), failures.map(({ error }) => error.message).join("; "));
    this.recoveryPaths = failures.flatMap(({ candidates }) => candidates);
  }
}

export function deepseekProfileMigrationFailure(error) {
  const intro = "Couldn't isolate DeepSeek Harness's Fireworks settings. A Fireworks key in shared DeepSeek files may still be usable by other profiles. Run nexus deepseek off with the original DSH_HOME, --config-path, and --data-dir as applicable. If the backup is missing, review the old shared files, remove stale keys and rotate them.";
  if (!(error instanceof DeepseekProfileMigrationError)) return intro;
  return [intro, ...error.recoveryPaths.map(({ paths }) =>
    `Review the shared settings at ${JSON.stringify(paths.settingsPath)} and backup directory ${JSON.stringify(paths.dataDir)}. To retry, run nexus deepseek on with those locations as --config-path and --data-dir.`,
  )].join("\n");
}

export async function migrateDeepseekProfileOnUpgrade(home) {
  if (!home) return false;
  const config = await readGlobalConfig(home);
  const { harnesses } = config;
  let changed = false;
  const failures = [];
  for (const { backups, fallbacks, backupFailures } of await deepseekRecoveryInventory(home, harnesses[HARNESS.DEEPSEEK]?.customPaths)) {
    if (backupFailures.length) {
      failures.push(...backupFailures.map(({ candidate, error }) => ({ candidates: [candidate], error })));
      continue;
    }
    if (backups.length > 1) {
      failures.push({ candidates: backups, error: new Error("Multiple DeepSeek backups target the same shared home; refusing to replay overlapping snapshots.") });
      continue;
    }
    const candidates = deepseekRecoveryTargets({ fallbacks, backups, backupFailures });
    for (const candidate of candidates) {
        const { paths, overrides } = candidate;
      try {
        const profile = deepseekNexusProfile(paths.settingsPath);
        const backed = backups.includes(candidate);
        const environmentOverride = candidate.ambient && deepseekEnvironmentPathOverride({ home, dataDir: overrides.dataDir });
        const ambient = backed && environmentOverride && {
          configPath: paths.settingsPath,
          ...(overrides.dataDir ? { dataDir: paths.dataDir } : {}),
        };
        changed = await migrateDeepseekProfile({
          ...paths,
          installationHome: home,
          profile,
          beforeWriteProfile: ambient ? () => recordHarnessCustomPath(home, HARNESS.DEEPSEEK, ambient, true) : undefined,
          readSavedProviderHeaders: () => resolveAutoProviderKeyHeaders({ home }),
          savedProviderHeaders: firerouterByokHeaders(savedAutoProviderKeys(config)),
          readStoredKey: () => readStoredFireworksKey(home),
        }) || changed;
      } catch (error) {
        failures.push({ candidates: [candidate], error });
      }
    }
  }
  if (failures.length) throw new DeepseekProfileMigrationError(failures);
  return changed;
}

/**
 * Move the Nexus profile off FireRouter. The profile migration handles
 * snapshot-backed legacy routing separately.
 * @param {string} home
 * @returns {Promise<boolean>} true when any layer was rewritten
 */
export async function migrateDeepseekFirerouterOnUpgrade(home) {
  if (!home) {
    return false;
  }
  const { harnesses } = await readGlobalConfig(home);
  if (!isEnabledFireworksHarness(harnesses, HARNESS.DEEPSEEK)) {
    return false;
  }
  const { settingsPath } = deepseekPathsFor({ home });
  return migrateDeepseekFirerouterModel({ settingsPath, profileOnly: true, installationHome: home });
}
