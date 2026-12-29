// Shared by the CLI, /rate and the Claude Code sandbox. No Node imports.
const REFRESH_MS = 30 * 60_000;
const MAX_DEFAULT_AGE_MS = 24 * 60 * 60_000;
const MODES = ["UNSPECIFIED", "DEFAULT_ON", "FORCE_OFF"];

export function resolveFeedbackEnabled(localEnabled, mode) {
  if (mode === "FORCE_OFF") return false;
  return localEnabled ?? (mode === "DEFAULT_ON");
}

export async function feedbackPolicyScope(home, gatewayUrl, key) {
  if (!home || !gatewayUrl || !key?.trim()) return null;
  const subtle = globalThis.crypto?.subtle;
  if (typeof subtle?.digest !== "function") return null;
  const input = `${new URL(gatewayUrl).origin}\n${key.trim()}`;
  const hash = await subtle.digest("SHA-256", new TextEncoder().encode(input));
  const fingerprint = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
  return {
    fingerprint,
    file: `${home}/.nexus/statusline-refresh/account-feedback-${fingerprint.slice(0, 16)}.json`,
  };
}

export function parseFeedbackPolicyMode(policy) {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) return null;
  const value = Object.hasOwn(policy, "nexusFeedbackMode") ? policy.nexusFeedbackMode : policy.nexus_feedback_mode;
  if (value === undefined || value === "NEXUS_FEEDBACK_MODE_UNSPECIFIED") return "UNSPECIFIED";
  if (Number.isInteger(value)) return MODES[value] ?? null;
  return MODES.includes(value) ? value : null;
}

function parseStoredFeedbackPolicy(scope, entry) {
  if (!scope) return null;
  if (entry?.fingerprint !== scope.fingerprint || !MODES.includes(entry.mode)) return null;
  if (!Number.isSafeInteger(entry.fetchedAt) || entry.fetchedAt <= 0) return null;
  if (entry.requestedAt !== undefined && (!Number.isSafeInteger(entry.requestedAt) || entry.requestedAt <= 0)) return null;
  return entry;
}

function filterFeedbackPolicyForNow(entry, now) {
  if (!entry) return null;
  // An offline default must expire. A known prohibition needs a successful read to lift it.
  if (entry.fetchedAt > now && entry.mode !== "FORCE_OFF") return null;
  if (entry.mode === "DEFAULT_ON" && now - entry.fetchedAt >= MAX_DEFAULT_AGE_MS) return null;
  return entry;
}

export async function readStoredFeedbackPolicy(scope, readJson) {
  if (!scope) return null;
  try {
    return parseStoredFeedbackPolicy(scope, await readJson(scope.file));
  } catch {
    return null;
  }
}

export async function readFeedbackPolicy(scope, readJson, now) {
  return filterFeedbackPolicyForNow(await readStoredFeedbackPolicy(scope, readJson), now);
}

function keepPrevious(previous, next) {
  const start = previous.requestedAt ?? previous.fetchedAt;
  if (next.requestedAt > previous.fetchedAt) return false;
  if (start > next.fetchedAt) return true;
  // Overlapping reads have no reliable server order. Only a separate read can lift a denial.
  if (previous.mode === next.mode) return previous.fetchedAt >= next.fetchedAt;
  if (previous.mode === "FORCE_OFF" || next.mode === "FORCE_OFF") return previous.mode === "FORCE_OFF";
  return start > next.requestedAt || (start === next.requestedAt && next.mode === "DEFAULT_ON");
}

export function shouldKeepFeedbackPolicy(previous, next, now) {
  return Boolean(previous && next && previous.fetchedAt <= now && keepPrevious(previous, next));
}

export function samePolicyEntry(a, b) {
  return Boolean(
    a && b
    && a.fingerprint === b.fingerprint
    && a.mode === b.mode
    && a.fetchedAt === b.fetchedAt
    && a.requestedAt === b.requestedAt,
  );
}

export async function refreshFeedbackPolicy(scope, {
  readJson, writeJson, withLock, fetchPolicy, requestedAt, clock = Date.now, ttlMs = REFRESH_MS,
}) {
  if (!scope) return null;
  const read = async () => readFeedbackPolicy(scope, readJson, await clock());
  const now = await clock();
  const storedBefore = await readStoredFeedbackPolicy(scope, readJson);
  const cached = filterFeedbackPolicyForNow(storedBefore, now);
  if (!fetchPolicy || (cached && now >= cached.fetchedAt && now - cached.fetchedAt < ttlMs)) return cached;
  let liveForceOff = null;
  try {
    requestedAt ??= await clock();
    const mode = parseFeedbackPolicyMode(await fetchPolicy());
    if (!mode) return read();
    if (mode === "FORCE_OFF") {
      liveForceOff = { fingerprint: scope.fingerprint, mode, requestedAt, fetchedAt: requestedAt };
    }
    const fetchedAt = await clock();
    const entry = { fingerprint: scope.fingerprint, mode, requestedAt: Math.min(requestedAt, fetchedAt), fetchedAt };
    if (mode === "FORCE_OFF") liveForceOff = entry;
    const result = await withLock(async () => {
      const now = await clock();
      const latest = await readFeedbackPolicy(scope, readJson, now);
      // A read spanning a clock rollback cannot safely lift a denial. The next stable read can.
      if (mode !== "FORCE_OFF" && (requestedAt > fetchedAt || fetchedAt > now)) return latest;
      if (shouldKeepFeedbackPolicy(latest, entry, now)) return latest;
      await writeJson(scope.file, entry);
      return entry;
    });
    if (result.ok) return result.value;
  } catch {}
  // A peer may have refreshed the file while our read or write failed,
  // but a live denial must not fail open on lock timeout or write errors.
  let fallbackNow = null;
  let disk = null;
  try {
    fallbackNow = await clock();
    disk = await readFeedbackPolicy(scope, readJson, fallbackNow);
  } catch {}
  if (liveForceOff) {
    if (!disk) return liveForceOff;
    if (disk.mode === "FORCE_OFF") {
      return disk.fetchedAt >= liveForceOff.fetchedAt ? disk : liveForceOff;
    }
    if (
      fallbackNow === null
      || disk.fetchedAt > fallbackNow
      || (liveForceOff.fetchedAt > fallbackNow && samePolicyEntry(storedBefore, disk))
      || shouldKeepFeedbackPolicy(liveForceOff, disk, fallbackNow)
    ) {
      return liveForceOff;
    }
    return disk;
  }
  return disk;
}
