import { HARNESS } from "./id.mjs";

// `unusable` outranks `matching` so an unreadable backup that may still hold
// the original snapshot beats a snapshot-free match and forces `off`/uninstall
// to fail closed, while verified `snapshot`/`exact` backups still win;
// `engine.mjs` range checks (`>= backupRank("snapshot")` and `"unusable"`)
// depend on this ordering.
export const BACKUP_RANK = Object.freeze({
  none: 0,
  matching: 1,
  unusable: 2,
  snapshot: 3,
  exact: 4,
});

/**
 * Harnesses whose backup is keyed to the config it was taken from (it records
 * that config's path), and whose `off` checks that, keeps edits made since
 * `on`, and removes only what Nexus wrote. Uninstall restores their
 * custom-path configs; every other custom-path config is left as it is and
 * named in a note:
 * - Claude, Copilot CLI and the rest keep one backup per data dir, so `off`
 *   at a custom path could restore another config's snapshot over it, and
 *   their routed check can't tell a Nexus setup from the user's own.
 * - Codex uses a separate inventory because an inactive provider table
 *   or a missing config may still have a backup that needs restoring.
 * - OpenCode restores the snapshot taken at `on` without checking
 *   for later edits, which `nexus uninstall` must not discard unasked
 *   (`<harness> off --config-path` still restores it on request).
 * - Pi decides whether a `fireworks` settings file is Nexus's from one
 *   profile per HOME, so a hand-written custom file selecting Pi's own
 *   Fireworks provider would look routed while the default config is on,
 *   and `off` would overwrite its model choice with the default's.
 */
export const CUSTOM_PATH_RESTORE_HARNESSES = new Set([
  HARNESS.HERMES,
  HARNESS.FACTORY,
  HARNESS.PI_ROAM,
]);

export function backupRank(status) {
  return BACKUP_RANK[status] ?? 0;
}

export function prefersBackupCandidate(candidate, best) {
  if (candidate.rank !== best.rank) {
    return candidate.rank > best.rank;
  }
  return Boolean(candidate.overrides?.dataDir) && !best.overrides?.dataDir;
}
