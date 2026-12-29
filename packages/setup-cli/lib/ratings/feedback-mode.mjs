export const DEFAULT_FEEDBACK_COOLDOWN_MINUTES = 60;
export const MIN_FEEDBACK_COOLDOWN_MINUTES = 1;
export const MAX_FEEDBACK_COOLDOWN_MINUTES = 1440;
export const DEFAULT_FEEDBACK_MIN_TURNS = 2;
export const DEFAULT_FEEDBACK_MAX_TURNS = 5;
export const DEFAULT_FEEDBACK_ANSWERS_PER_WINDOW = 3;
export const DEFAULT_FEEDBACK_IGNORE_BACKOFF_STREAK = 3;
export const FEEDBACK_STATE_RELATIVE_PATH = ".nexus/claude/feedback-state.json";
export const FEEDBACK_STATE_LOCK_RELATIVE_PATH = ".nexus/claude/feedback-state.json.lock";
export const FEEDBACK_STATE_LOCK_STALE_MS = 10_000;
export const FEEDBACK_STATE_LOCK_WAIT_MS = 1_500;
export const FEEDBACK_STATE_LOCK_RETRY_MS = 25;
export const FEEDBACK_SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const FEEDBACK_MAX_RETAINED_SESSIONS = 200;
const MAX_RATING_HISTORY_MS = MAX_FEEDBACK_COOLDOWN_MINUTES * 60_000;
const CLOCK_SKEW_RESET_MS = 24 * 60 * 60 * 1000;

export const FEEDBACK_MODE_SUMMARY =
  "Rating surveys for Nexus Auto sessions in Claude Code.";
export const FEEDBACK_CHOICES_SUMMARY =
  "[1] Good, [2] Bad, [0] Dismiss; press 1/2/0 on empty prompt or click, $0 tokens";
export const FEEDBACK_BANNER_HEADLINE =
  "✦ How did this Auto session feel?";
export const FEEDBACK_PROMPT_HINT = "/rate good|bad";

function parseCooldownValue(raw) {
  if (typeof raw === "number") {
    return Number.isInteger(raw)
      && raw >= MIN_FEEDBACK_COOLDOWN_MINUTES
      && raw <= MAX_FEEDBACK_COOLDOWN_MINUTES
      ? raw
      : null;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed)
    && parsed >= MIN_FEEDBACK_COOLDOWN_MINUTES
    && parsed <= MAX_FEEDBACK_COOLDOWN_MINUTES
    ? parsed
    : null;
}

export function parseFeedbackCooldownMinutes(raw) {
  const parsed = parseCooldownValue(raw);
  if (parsed === null) {
    throw new Error(
      `--cooldown must be a whole number of minutes between ${MIN_FEEDBACK_COOLDOWN_MINUTES} and ${MAX_FEEDBACK_COOLDOWN_MINUTES}.`,
    );
  }
  return parsed;
}

export function normalizeFeedbackSettings(raw) {
  return {
    enabled: typeof raw?.enabled === "boolean" ? raw.enabled : null,
    cooldownMinutes: parseCooldownValue(raw?.cooldownMinutes) ?? DEFAULT_FEEDBACK_COOLDOWN_MINUTES,
  };
}

export function resolveFeedbackCooldownMinutes(settings, env = {}) {
  const envOverride = parseCooldownValue(env?.NEXUS_FEEDBACK_COOLDOWN_MIN);
  if (envOverride !== null) return envOverride;
  return normalizeFeedbackSettings(settings).cooldownMinutes;
}

export function isFeedbackSilencedByEnv(env = {}) {
  return env?.NEXUS_RATINGS === "0" || env?.NEXUS_RATE_REMINDER === "0";
}

export function pickFeedbackTurnTarget({
  minTurns = DEFAULT_FEEDBACK_MIN_TURNS,
  maxTurns = DEFAULT_FEEDBACK_MAX_TURNS,
  random = Math.random,
} = {}) {
  const low = Math.max(1, Math.floor(minTurns));
  const high = Math.max(low, Math.floor(maxTurns));
  const raw = typeof random === "function" ? random() : Math.random();
  const clamped = Number.isFinite(raw) ? Math.min(0.999999999999, Math.max(0, raw)) : 0;
  return low + Math.floor(clamped * (high - low + 1));
}

function nonNegInt(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function normalizeGrade(value) {
  return value === "good" || value === "bad" ? value : "";
}

function normalizeRatedTimestamps(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    const ts = nonNegInt(item);
    if (ts > 0) out.push(ts);
  }
  out.sort((a, b) => a - b);
  return out.slice(-FEEDBACK_MAX_RETAINED_SESSIONS);
}

function pruneRatedTimestamps(timestamps, now = Date.now()) {
  const kept = [];
  for (const item of timestamps ?? []) {
    const ts = nonNegInt(item);
    if (ts <= 0) continue;
    const elapsed = now - ts;
    if ((elapsed >= 0 && elapsed <= MAX_RATING_HISTORY_MS) || (elapsed < 0 && -elapsed <= CLOCK_SKEW_RESET_MS)) {
      kept.push(ts);
    }
  }
  kept.sort((a, b) => a - b);
  return kept.slice(-FEEDBACK_MAX_RETAINED_SESSIONS);
}

function recentRatedTimestamps(timestamps, { now, windowMs }) {
  const recent = [];
  for (const item of timestamps ?? []) {
    const ts = nonNegInt(item);
    if (ts <= 0) continue;
    const elapsed = now - ts;
    if ((elapsed >= 0 && elapsed < windowMs) || (elapsed < 0 && -elapsed <= CLOCK_SKEW_RESET_MS)) {
      recent.push(ts);
    }
  }
  recent.sort((a, b) => a - b);
  return recent;
}

export function computeFeedbackMinGapMs({
  windowMs = DEFAULT_FEEDBACK_COOLDOWN_MINUTES * 60_000,
  answersPerWindow = DEFAULT_FEEDBACK_ANSWERS_PER_WINDOW,
} = {}) {
  const safeWindowMs = typeof windowMs === "number" && Number.isFinite(windowMs) && windowMs > 0
    ? Math.floor(windowMs)
    : 0;
  const safeAnswers = typeof answersPerWindow === "number" && Number.isFinite(answersPerWindow) && answersPerWindow >= 1
    ? Math.floor(answersPerWindow)
    : 1;
  return Math.floor(safeWindowMs / safeAnswers);
}

function validActivityTimestamp(ts, now) {
  const clean = nonNegInt(ts);
  return clean > 0 && clean <= now + CLOCK_SKEW_RESET_MS ? clean : 0;
}

function latestValidNudgedAt(normState, now) {
  const globalValid = validActivityTimestamp(normState.lastNudgedAt, now);
  if (globalValid > 0) return globalValid;
  let latest = 0;
  for (const entry of Object.values(normState.sessions)) {
    const valid = validActivityTimestamp(entry.nudgedAt, now);
    if (valid > latest) latest = valid;
  }
  return latest;
}

function lastActivityAtNormalized(normState, now) {
  let latest = latestValidNudgedAt(normState, now);
  for (const ts of normState.ratedTimestamps) {
    const valid = validActivityTimestamp(ts, now);
    if (valid > latest) latest = valid;
  }
  return latest;
}

export function lastFeedbackActivityAt(state, now = Date.now()) {
  return lastActivityAtNormalized(normalizeFeedbackState(state), now);
}

function activeMinGapRemainingMsNormalized(normState, { now, minGapMs }) {
  if (!(minGapMs > 0)) return 0;
  const lastAt = lastActivityAtNormalized(normState, now);
  if (lastAt <= 0) return 0;
  const elapsed = now >= lastAt ? now - lastAt : 0;
  return elapsed < minGapMs ? minGapMs - elapsed : 0;
}

export function activeMinGapRemainingMs(
  state,
  { now = Date.now(), minGapMs = computeFeedbackMinGapMs() } = {},
) {
  return activeMinGapRemainingMsNormalized(normalizeFeedbackState(state), { now, minGapMs });
}

export function normalizeFeedbackState(raw) {
  const record = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const sessions = {};
  let maxSessionNudgedAt = 0;
  if (record.sessions && typeof record.sessions === "object" && !Array.isArray(record.sessions)) {
    for (const [id, entry] of Object.entries(record.sessions)) {
      if (!id || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const nudgedAt = nonNegInt(entry.nudgedAt);
      const ratedAt = nonNegInt(entry.ratedAt);
      const grade = normalizeGrade(entry.grade);
      if (nudgedAt > maxSessionNudgedAt) maxSessionNudgedAt = nudgedAt;
      if (nudgedAt > 0 || ratedAt > 0) {
        sessions[id] = { nudgedAt, ratedAt, grade };
      }
    }
  }
  const explicitLastNudgedAt = nonNegInt(record.lastNudgedAt);
  const lastNudgedAt = explicitLastNudgedAt > 0 ? explicitLastNudgedAt : maxSessionNudgedAt;
  return {
    ratedTimestamps: normalizeRatedTimestamps(record.ratedTimestamps),
    consecutiveIgnored: nonNegInt(record.consecutiveIgnored),
    backoffUntil: nonNegInt(record.backoffUntil),
    lastNudgedAt,
    sessions,
  };
}

export function pruneFeedbackSessions(sessions, now = Date.now()) {
  const entries = [];
  for (const [id, entry] of Object.entries(sessions ?? {})) {
    if (!id || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const lastTouched = Math.max(nonNegInt(entry.nudgedAt), nonNegInt(entry.ratedAt));
    if (lastTouched <= 0) continue;
    if (now - lastTouched > FEEDBACK_SESSION_TTL_MS) continue;
    entries.push([id, {
      nudgedAt: nonNegInt(entry.nudgedAt),
      ratedAt: nonNegInt(entry.ratedAt),
      grade: normalizeGrade(entry.grade),
    }, lastTouched]);
  }
  entries.sort((a, b) => b[2] - a[2]);
  const kept = {};
  for (const [id, entry] of entries.slice(0, FEEDBACK_MAX_RETAINED_SESSIONS)) {
    kept[id] = entry;
  }
  return kept;
}

function activeBackoffRemainingMs(backoffUntil, now) {
  if (!(backoffUntil > 0) || now >= backoffUntil) return 0;
  const remaining = backoffUntil - now;
  return remaining <= CLOCK_SKEW_RESET_MS ? remaining : 0;
}

export function evaluateActiveFeedbackNudge({
  settings,
  state,
  sessionId,
  isAutoSession,
  completedTurns,
  now = Date.now(),
  env = {},
  minTurns = DEFAULT_FEEDBACK_MIN_TURNS,
  answersPerWindow = DEFAULT_FEEDBACK_ANSWERS_PER_WINDOW,
}) {
  const cfg = normalizeFeedbackSettings(settings);
  if (!cfg.enabled) return { shouldNudge: false, reason: "disabled", remainingMs: 0 };
  if (isFeedbackSilencedByEnv(env)) return { shouldNudge: false, reason: "silenced", remainingMs: 0 };
  if (!isAutoSession) return { shouldNudge: false, reason: "not-auto", remainingMs: 0 };
  if (!sessionId || typeof sessionId !== "string") return { shouldNudge: false, reason: "no-session", remainingMs: 0 };
  if (!Number.isFinite(completedTurns) || completedTurns < minTurns) {
    return { shouldNudge: false, reason: "below-min-turns", remainingMs: 0 };
  }

  const norm = normalizeFeedbackState(state);
  const backoffRemainingMs = activeBackoffRemainingMs(norm.backoffUntil, now);
  if (backoffRemainingMs > 0) {
    return { shouldNudge: false, reason: "ignore-backoff", remainingMs: backoffRemainingMs };
  }

  const windowMs = resolveFeedbackCooldownMinutes(cfg, env) * 60_000;
  const recent = recentRatedTimestamps(norm.ratedTimestamps, { now, windowMs });
  if (recent.length >= answersPerWindow) {
    const cutoff = recent[recent.length - answersPerWindow] ?? 0;
    const remainingMs = cutoff > now ? windowMs : Math.max(1, (cutoff + windowMs) - now);
    return { shouldNudge: false, reason: "cooldown", remainingMs };
  }

  const minGapMs = computeFeedbackMinGapMs({ windowMs, answersPerWindow });
  const minGapRemainingMs = activeMinGapRemainingMsNormalized(norm, { now, minGapMs });
  if (minGapRemainingMs > 0) {
    return { shouldNudge: false, reason: "min-gap", remainingMs: minGapRemainingMs };
  }

  return { shouldNudge: true, reason: "eligible", remainingMs: 0 };
}

export function applyActiveFeedbackNudge(
  state,
  {
    sessionId,
    now = Date.now(),
    cooldownMinutes = DEFAULT_FEEDBACK_COOLDOWN_MINUTES,
    ignoreBackoffStreak = DEFAULT_FEEDBACK_IGNORE_BACKOFF_STREAK,
  },
) {
  const norm = normalizeFeedbackState(state);
  const ts = Math.max(0, Math.floor(now));
  const backoffExpired = norm.backoffUntil > 0 && activeBackoffRemainingMs(norm.backoffUntil, ts) === 0;
  const prevIgnored = backoffExpired ? 0 : norm.consecutiveIgnored;
  const consecutiveIgnored = prevIgnored + 1;
  const parsedWindow = parseCooldownValue(cooldownMinutes) ?? DEFAULT_FEEDBACK_COOLDOWN_MINUTES;
  const windowMs = parsedWindow * 60_000;
  const hasSession = typeof sessionId === "string" && sessionId.length > 0;
  const existing = hasSession && Object.hasOwn(norm.sessions, sessionId)
    ? norm.sessions[sessionId]
    : { nudgedAt: 0, ratedAt: 0, grade: "" };
  const sessions = hasSession
    ? pruneFeedbackSessions(
      {
        ...norm.sessions,
        [sessionId]: { ...existing, nudgedAt: ts },
      },
      ts,
    )
    : pruneFeedbackSessions(norm.sessions, ts);
  return {
    ratedTimestamps: pruneRatedTimestamps(norm.ratedTimestamps, ts),
    consecutiveIgnored,
    backoffUntil: consecutiveIgnored >= ignoreBackoffStreak
      ? ts + windowMs
      : (backoffExpired ? 0 : norm.backoffUntil),
    lastNudgedAt: ts,
    sessions,
  };
}

export function applyFeedbackDismissed(state, { now = Date.now() } = {}) {
  const norm = normalizeFeedbackState(state);
  const ts = nonNegInt(now);
  if (ts <= 0) return norm;
  const prevLastNudgedAt = latestValidNudgedAt(norm, ts);
  return {
    ratedTimestamps: pruneRatedTimestamps(norm.ratedTimestamps, ts),
    consecutiveIgnored: norm.consecutiveIgnored,
    backoffUntil: norm.backoffUntil,
    lastNudgedAt: Math.max(prevLastNudgedAt, ts),
    sessions: pruneFeedbackSessions(norm.sessions, ts),
  };
}

export function applySessionRated(state, { sessionId, grade = "", now = Date.now() }) {
  const norm = normalizeFeedbackState(state);
  const ts = Math.max(0, Math.floor(now));
  const hasSession = typeof sessionId === "string" && sessionId.length > 0;
  const existing = hasSession && Object.hasOwn(norm.sessions, sessionId)
    ? norm.sessions[sessionId]
    : { nudgedAt: 0, ratedAt: 0, grade: "" };
  const sessions = hasSession
    ? pruneFeedbackSessions(
      {
        ...norm.sessions,
        [sessionId]: {
          ...existing,
          ratedAt: ts,
          grade: normalizeGrade(grade),
        },
      },
      ts,
    )
    : pruneFeedbackSessions(norm.sessions, ts);
  return {
    ratedTimestamps: pruneRatedTimestamps([...norm.ratedTimestamps, ts], ts),
    consecutiveIgnored: 0,
    backoffUntil: 0,
    lastNudgedAt: latestValidNudgedAt(norm, ts),
    sessions,
  };
}

export function summarizeFeedbackActivity(
  state,
  {
    settings,
    now = Date.now(),
    env = {},
    answersPerWindow = DEFAULT_FEEDBACK_ANSWERS_PER_WINDOW,
    ignoreBackoffStreak = DEFAULT_FEEDBACK_IGNORE_BACKOFF_STREAK,
  },
) {
  const cfg = normalizeFeedbackSettings(settings);
  const norm = normalizeFeedbackState(state);
  const envCooldown = parseCooldownValue(env?.NEXUS_FEEDBACK_COOLDOWN_MIN);
  const effectiveCooldownMinutes = envCooldown ?? cfg.cooldownMinutes;
  const windowMs = effectiveCooldownMinutes * 60_000;
  const recent = recentRatedTimestamps(norm.ratedTimestamps, { now, windowMs });
  let cooldownRemainingMs = 0;
  if (recent.length >= answersPerWindow) {
    const cutoff = recent[recent.length - answersPerWindow] ?? 0;
    cooldownRemainingMs = cutoff > now ? windowMs : Math.max(1, (cutoff + windowMs) - now);
  }
  const minGapMs = computeFeedbackMinGapMs({ windowMs, answersPerWindow });
  const minGapRemainingMs = activeMinGapRemainingMsNormalized(norm, { now, minGapMs });
  const validLastNudgedAt = latestValidNudgedAt(norm, now);
  const backoffRemainingMs = activeBackoffRemainingMs(norm.backoffUntil, now);
  const backoffActive = backoffRemainingMs > 0;
  const backoffExpired = norm.backoffUntil > 0 && !backoffActive;
  const consecutiveIgnored = backoffExpired ? 0 : norm.consecutiveIgnored;

  return {
    enabled: cfg.enabled === true,
    cooldownMinutes: cfg.cooldownMinutes,
    effectiveCooldownMinutes,
    cooldownEnvOverride: envCooldown,
    silencedByEnv: isFeedbackSilencedByEnv(env),
    minTurns: DEFAULT_FEEDBACK_MIN_TURNS,
    maxTurns: DEFAULT_FEEDBACK_MAX_TURNS,
    answersPerWindow,
    minGapMs,
    ignoreBackoffStreak,
    answeredInWindow: recent.length,
    consecutiveIgnored,
    backoffActive,
    backoffRemainingMs,
    cooldownRemainingMs,
    lastNudgedAt: validLastNudgedAt > 0 ? validLastNudgedAt : null,
    minGapRemainingMs,
  };
}
