import {
  parseFeedbackPolicyMode,
  readFeedbackPolicy,
  readStoredFeedbackPolicy,
  refreshFeedbackPolicy,
  resolveFeedbackEnabled,
  samePolicyEntry,
  shouldKeepFeedbackPolicy,
} from "./feedback-policy.mjs";
import { boostsModel } from "./frames.mjs";
import { isMissingApiCallError } from "./session.mjs";

export { samePolicyEntry, shouldKeepFeedbackPolicy };

export const DEFAULT_FEEDBACK_COOLDOWN_MINUTES = 60;
export const MIN_FEEDBACK_COOLDOWN_MINUTES = 1;
export const MAX_FEEDBACK_COOLDOWN_MINUTES = 1440;
export const DEFAULT_FEEDBACK_MIN_TURNS = 2;
export const DEFAULT_FEEDBACK_MAX_TURNS = 5;
export const DEFAULT_FEEDBACK_ANSWERS_PER_WINDOW = 3;
export const DEFAULT_FEEDBACK_IGNORE_BACKOFF_STREAK = 3;
export const FEEDBACK_CONFIG_FILE = ".nexus/config.json";
export const MINTED_KEY_STATE_FILE = ".nexus/minted-key.json";
export const FEEDBACK_STATE_FILE = ".nexus/claude/feedback-state.json";
export const FEEDBACK_STATE_LOCK_FILE = ".nexus/claude/feedback-state.json.lock";
export const FEEDBACK_STATE_LOCK_STALE_MS = 10_000;
export const FEEDBACK_STATE_LOCK_WAIT_MS = 1_500;
export const FEEDBACK_STATE_LOCK_RETRY_MS = 25;
export const FEEDBACK_SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const FEEDBACK_MAX_RETAINED_SESSIONS = 200;
export const FEEDBACK_RATED_FLASH_MS = 3_500;
export const FEEDBACK_ERROR_FLASH_MS = 4_500;
export const FEEDBACK_HOTKEY_PAUSE_MS = 400;
export const FEEDBACK_SUBMIT_TIMEOUT_MS = 5_000;
export const FEEDBACK_WATCH_INTERVAL_MS = 1_500;
export const FEEDBACK_WATCH_MAX_MS = 10 * 60_000;
export const RATE_COMMAND_MARKER = "<!-- nexus-managed: rate-command -->";
const RATE_HOOK_MARKER = "bin/claude-rate-hook.mjs";
const RATE_COMMAND_MAX_BYTES = 16 * 1024;
const EXTERNAL_RATE_HOOK_RE = /(?:^|[/\\'"\s])(?:claude-)?rate(?:-reason)?-hook\.m?js(?=$|['"\s])/i;
export const MAX_FEEDBACK_CONFIG_BYTES = 512 * 1024;
const MINTED_KEY_STATE_MAX_BYTES = 16 * 1024;
const MAX_FEEDBACK_FILE_BYTES = 128 * 1024;
const MAX_LOCK_FILE_BYTES = 1024;
const LOCK_FUTURE_SKEW_MS = 60_000;
const MAX_RATING_HISTORY_MS = MAX_FEEDBACK_COOLDOWN_MINUTES * 60_000;
const CLOCK_SKEW_RESET_MS = 24 * 60 * 60 * 1000;
const FIREWORKS_GATEWAY_URL = "https://api.fireworks.ai";
const FIREWORKS_GATEWAY_HOST = "api.fireworks.ai";
const ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export const FEEDBACK_BANNER_HEADLINE =
  "✦ How did this Auto session feel?";
export const FEEDBACK_PROMPT_HINT = "/rate good|bad";
export const RATE_USAGE_MESSAGE =
  "Usage: /rate good [reason] or /rate bad [reason] (handled locally, $0 tokens).";
const RATE_INVALID_GATEWAY_MESSAGE =
  "Could not send rating: invalid Fireworks gateway URL (expected HTTPS api.fireworks.ai or *.api.fireworks.ai on default port 443).";
const MAX_RATE_REASON_BYTES = 4096;
const MAX_SIGNALS_RESPONSE_BYTES = 64 * 1024;
const RATE_DISALLOWED_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const FEEDBACK_SUBMIT_HINT = "(press 1/2/0 or click · $0 tokens)";
const FEEDBACK_SUBMIT_HINT_COMPACT = "(key or click)";
const FEEDBACK_SUBMIT_HINT_DRAFT = "(click · $0 tokens)";
const FEEDBACK_CLICK_HINT_COMPACT = "(click)";

export function resolveFeedbackActionHint({ status, maxRows, columns, hasDraft = false } = {}) {
  const cols = typeof columns === "number" && Number.isFinite(columns) && columns > 0
    ? Math.floor(columns)
    : Number.POSITIVE_INFINITY;
  const compactRows = typeof maxRows === "number" && Number.isFinite(maxRows) && maxRows < 2;
  const draft = Boolean(hasDraft);
  if (status === "remind") {
    if (draft) {
      if (compactRows) {
        return cols >= 56 ? FEEDBACK_CLICK_HINT_COMPACT : "";
      }
      if (cols >= 57) return FEEDBACK_SUBMIT_HINT_DRAFT;
      if (cols >= 45) return FEEDBACK_CLICK_HINT_COMPACT;
      return "";
    }
    if (compactRows) {
      return cols >= 63 ? FEEDBACK_SUBMIT_HINT_COMPACT : "";
    }
    if (cols >= 72) return FEEDBACK_SUBMIT_HINT;
    if (cols >= 52) return FEEDBACK_SUBMIT_HINT_COMPACT;
    return "";
  }
  return "";
}

export function formatFeedbackRatedNotice(grade) {
  const label = grade === "good" || grade === "bad" ? `Rated ${grade}` : "Rating recorded";
  return `✓ ${label}. Thank you for your feedback ($0 tokens)`;
}

export function parseFeedbackHotkeyAction(text, status) {
  if (typeof text !== "string" || status !== "remind") return null;
  if (text === "1") return "good";
  if (text === "2") return "bad";
  if (text === "0") return "dismiss";
  return null;
}

export function formatFeedbackSubmitError(result, { allowRateCommand = true } = {}) {
  if (result?.reason === "missing-key") {
    return "Could not record rating: no Fireworks API key found. Run nexus login.";
  }
  if (result?.reason === "rejected") {
    return "Could not record rating: Fireworks API key was rejected. Run nexus login.";
  }
  if (result?.reason === "forbidden") {
    return "Session ratings are not enabled for this account.";
  }
  if (result?.reason === "invalid-gateway") {
    return "Could not send rating: invalid Fireworks gateway URL.";
  }
  return allowRateCommand
    ? "Could not send rating right now. Run /rate good|bad to retry."
    : "Could not send rating right now. Please try again later.";
}

export function showsFeedbackPrompt(entrypoint) {
  const value = typeof entrypoint === "string" ? entrypoint.trim().toLowerCase() : "";
  return value === "" || value === "cli" || value === "claude-desktop";
}

export function normalizeFeedbackGatewayUrl(rawUrl, { allowLoopback = false } = {}) {
  const candidate = typeof rawUrl === "string" && rawUrl.trim()
    ? rawUrl.trim()
    : FIREWORKS_GATEWAY_URL;
  try {
    const parsed = new URL(candidate);
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return "";
    const host = parsed.hostname.toLowerCase();
    const isFireworksHttps = parsed.protocol === "https:"
      && !parsed.port
      && (host === FIREWORKS_GATEWAY_HOST || host.endsWith(`.${FIREWORKS_GATEWAY_HOST}`));
    const isLoopbackHttp = allowLoopback
      && parsed.protocol === "http:"
      && (host === "127.0.0.1" || host === "localhost" || host === "::1");
    if (!isFireworksHttps && !isLoopbackHttp) return "";
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return "";
  }
}

const RESIDENCY_POLICY_GATEWAY_ORIGINS = new Set(["https://us.api.fireworks.ai"]);

export function normalizeFeedbackPolicyGatewayUrl(gatewayUrl) {
  try {
    const origin = new URL(gatewayUrl).origin;
    return RESIDENCY_POLICY_GATEWAY_ORIGINS.has(origin) ? FIREWORKS_GATEWAY_URL : origin;
  } catch {
    return typeof gatewayUrl === "string" ? gatewayUrl : "";
  }
}

export function isRatePromptText(text) {
  return typeof text === "string" && /^\/rate(?:\s|$)/i.test(text.trim());
}

function utf8CharBytes(ch) {
  const cp = ch.codePointAt(0);
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

function utf8ByteLength(text) {
  let bytes = 0;
  for (const ch of text) bytes += utf8CharBytes(ch);
  return bytes;
}

function normalizeRateReason(rawReason) {
  const cleaned = typeof rawReason === "string"
    ? rawReason.replace(RATE_DISALLOWED_CONTROL_RE, " ").trim()
    : "";
  if (!cleaned) return "";
  if (utf8ByteLength(cleaned) <= MAX_RATE_REASON_BYTES) {
    return cleaned;
  }
  let out = "";
  let bytes = 0;
  for (const ch of cleaned) {
    const chBytes = utf8CharBytes(ch);
    if (bytes + chBytes > MAX_RATE_REASON_BYTES) break;
    out += ch;
    bytes += chBytes;
  }
  return out.trimEnd();
}

export function parseRateArgs(rawArgs) {
  const rest = typeof rawArgs === "string" ? rawArgs.trim() : "";
  if (!rest) {
    return { ok: false, usageError: true };
  }
  const argMatch = /^(good|bad)(?:\s+([\s\S]*))?$/i.exec(rest);
  if (!argMatch) {
    return { ok: false, usageError: true };
  }
  return {
    ok: true,
    grade: argMatch[1].toLowerCase(),
    reason: normalizeRateReason(argMatch[2] ?? ""),
  };
}

export function isValidRateSessionId(sessionId) {
  return typeof sessionId === "string" && SESSION_ID_RE.test(sessionId);
}

export function formatRateCommandKeyError(helperOutcome) {
  const detail = typeof helperOutcome === "string" ? helperOutcome.trim() : "";
  if (!detail || detail === "Nexus's key helper printed no Fireworks key") {
    return "Could not record rating: no Fireworks API key found — run `nexus login`.";
  }
  if (detail === "Nexus's key helper didn't finish") {
    return "Could not send rating right now — please try /rate again.";
  }
  if (detail === "no Node.js found to run Nexus's key helper") {
    return "Could not record rating: no Node.js found to run Nexus's key helper — run `nexus claude on` to repair it.";
  }
  if (detail === "Nexus's key helper does not support --read-only") {
    return "Could not record rating: Nexus's key helper is out of date — run `nexus claude on` to update it.";
  }
  if (detail.startsWith("Nexus's key helper exited ")) {
    return "Could not read your stored Fireworks API key — unlock your keychain or run `nexus login`.";
  }
  return "Could not send rating right now — please try /rate again.";
}

export function formatRateCommandSubmitMessage(result) {
  if (result?.ok) {
    if (result.reasonUnsupported) {
      return "✓ Rating recorded ($0 tokens; feedback text is not enabled for this account).";
    }
    return result.reasonRecorded
      ? "✓ Rating and feedback recorded ($0 tokens)."
      : "✓ Rating recorded ($0 tokens).";
  }
  if (result?.reason === "invalid-gateway") {
    return RATE_INVALID_GATEWAY_MESSAGE;
  }
  if (result?.reason === "missing-key") {
    return "Could not record rating: no Fireworks API key found — run `nexus login`.";
  }
  if (result?.reason === "rejected" || result?.status === 401) {
    return "Could not record rating: Fireworks API key was rejected — run `nexus login`.";
  }
  if (result?.stage === "verify") {
    return "Could not verify your Fireworks account right now — please try /rate again.";
  }
  if (result?.reason === "forbidden" || result?.status === 403) {
    return "Session ratings are not enabled for this account.";
  }
  if (result?.status === 404) {
    return "Session ratings are not available on this gateway.";
  }
  if (result?.status === 429) {
    return "Rate limited while sending rating — please try /rate again shortly.";
  }
  return "Could not send rating right now — please try /rate again.";
}

export function isCountableFeedbackTurn(event) {
  if (!event || typeof event !== "object") return true;
  if (typeof event.agentId === "string" && event.agentId.trim()) return false;
  if (event.isAborted === true) return false;
  if (typeof event.reason === "string" && event.reason && event.reason !== "answer") return false;
  if (typeof event.turnId === "string" && event.turnId && !event.usage) return false;
  const usage = event.usage;
  if (usage && typeof usage === "object") {
    const model = typeof usage.model === "string" ? usage.model.trim().toLowerCase() : "";
    if (model === "<synthetic>") return false;
    const output = typeof usage.output_tokens === "number" ? usage.output_tokens : null;
    const input = typeof usage.input_tokens === "number" ? usage.input_tokens : null;
    if (output === 0 && input === 0) return false;
  }
  return true;
}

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

export function applyFeedbackRated(state, { sessionId, grade = "", now = Date.now() }) {
  const norm = normalizeFeedbackState(state);
  const ts = Math.max(0, Math.floor(now));
  const hasSession = typeof sessionId === "string" && sessionId.length > 0;
  const existing = hasSession && Object.hasOwn(norm.sessions, sessionId)
    ? norm.sessions[sessionId]
    : { nudgedAt: 0, ratedAt: 0, grade: "" };
  const nextSessions = hasSession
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
    sessions: nextSessions,
  };
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== "object") return "";
  const lower = name.toLowerCase();
  if (typeof headers.get === "function") {
    return String(headers.get(name) ?? headers.get(lower) ?? "").trim();
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return String(v ?? "").trim();
  }
  return "";
}

function runWithTimeout(fn, timeoutMs, after) {
  if (!(timeoutMs > 0)) return Promise.reject(Object.assign(new Error("timeout"), { isTimeout: true }));
  const schedule = after ?? ((ms, fn) => {
    const id = setTimeout(fn, ms);
    return { cancel: () => clearTimeout(id) };
  });
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    const done = (cb, value) => {
      if (settled) return;
      settled = true;
      try { timer?.cancel?.(); } catch {}
      cb(value);
    };
    try {
      timer = schedule(timeoutMs, () => done(reject, Object.assign(new Error("timeout"), { isTimeout: true })));
    } catch {
      done(reject, Object.assign(new Error("timeout"), { isTimeout: true }));
      return;
    }
    Promise.resolve()
      .then(fn)
      .then(
        (res) => done(resolve, res),
        (err) => done(reject, err),
      );
  });
}

function fetchWithTimeout(rawFetch, url, init, timeoutMs, after) {
  return runWithTimeout(() => rawFetch(url, init), timeoutMs, after);
}

async function sha256Hex(text) {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (!trimmed) return "";
  const subtle = globalThis.crypto?.subtle;
  if (typeof subtle?.digest !== "function") return "";
  const hash = await subtle.digest("SHA-256", new TextEncoder().encode(trimmed));
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function readModSavedAccountId(fs, home, key) {
  if (!fs || !home) return "";
  const trimmedKey = typeof key === "string" ? key.trim() : "";
  if (!trimmedKey) return "";
  const filePath = joinSubpath(home, MINTED_KEY_STATE_FILE);
  if (!filePath) return "";
  const saved = await readBoundedModJson(fs, filePath, MINTED_KEY_STATE_MAX_BYTES);
  if (
    !saved
    || typeof saved.keyId !== "string"
    || !saved.keyId
    || typeof saved.userName !== "string"
    || !saved.userName
    || typeof saved.keyFingerprint !== "string"
    || !saved.keyFingerprint
  ) {
    return "";
  }
  const activeFingerprint = await sha256Hex(trimmedKey).catch(() => "");
  if (!activeFingerprint || saved.keyFingerprint !== activeFingerprint) return "";
  const accountId = /^accounts\/([^/]+)\//.exec(saved.userName)?.[1] ?? "";
  return ACCOUNT_ID_RE.test(accountId) ? accountId : "";
}

function makeEventId(sessionId, now) {
  try {
    if (typeof globalThis.crypto?.randomUUID === "function") {
      return globalThis.crypto.randomUUID();
    }
  } catch {}
  return `${sessionId}-${Math.floor(now)}-${Math.random().toString(36).slice(2, 10)}`;
}

function fingerprintText(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${text.length}:${(h >>> 0).toString(16)}`;
}

function responseRecordedReasonFromText(rawText) {
  if (typeof rawText !== "string" || !rawText || utf8ByteLength(rawText) > MAX_SIGNALS_RESPONSE_BYTES) {
    return null;
  }
  try {
    const body = JSON.parse(rawText);
    const signals = body?.signals;
    if (!Array.isArray(signals)) return null;
    return signals.some((sig) => (sig?.signalName ?? sig?.signal_name) === "user_rating_reason");
  } catch {
    return null;
  }
}

export async function submitFeedbackRating({
  fetch: rawFetch,
  key,
  sessionId,
  grade,
  reason = "",
  gatewayUrl = "",
  allowLoopback = false,
  fs = null,
  home = "",
  now = Date.now(),
  clock = Date.now,
  cache = null,
  timeoutMs = FEEDBACK_SUBMIT_TIMEOUT_MS,
  after,
  eventId = "",
  includeDetails = false,
}) {
  const trimmedKey = typeof key === "string" ? key.trim() : "";
  if (!trimmedKey) return { ok: false, reason: "missing-key", status: 0 };
  if ((grade !== "good" && grade !== "bad") || !SESSION_ID_RE.test(String(sessionId ?? ""))) {
    return { ok: false, reason: "invalid-input", status: 0 };
  }
  const base = normalizeFeedbackGatewayUrl(gatewayUrl, { allowLoopback });
  if (!base) return { ok: false, reason: "invalid-gateway", status: 0 };
  if (!(timeoutMs > 0)) {
    return {
      ok: false,
      reason: "timeout",
      status: 0,
      ...(includeDetails ? { stage: "verify" } : {}),
    };
  }

  const normalizedReason = normalizeRateReason(reason);
  const withReasonDetails = Boolean(includeDetails || normalizedReason);
  const readClock = typeof clock === "function" ? clock : Date.now;
  let stage = "verify";
  try {
    const wallStart = await readClock();
    const rawRemaining = async () => {
      const current = await readClock();
      const elapsed = Number.isFinite(current) && Number.isFinite(wallStart)
        ? Math.max(0, current - wallStart)
        : 0;
      return timeoutMs - elapsed;
    };
    const print = fingerprintText(`${base}\n${trimmedKey}`);
    let accountId = cache && cache.fingerprint === print && ACCOUNT_ID_RE.test(cache.accountId ?? "")
      ? cache.accountId
      : "";
    let checkedSavedAccount = false;
    if (!accountId && fs && home) {
      checkedSavedAccount = true;
      const savedBudget = Math.min(250, await rawRemaining());
      if (savedBudget > 0) {
        const savedAccount = await runWithTimeout(
          () => readModSavedAccountId(fs, home, trimmedKey),
          savedBudget,
          after,
        ).catch(() => "");
        if (ACCOUNT_ID_RE.test(savedAccount)) {
          accountId = savedAccount;
          if (cache) {
            cache.fingerprint = print;
            cache.accountId = accountId;
          }
        }
      }
    }
    let verifiedAccount = false;
    if (!accountId) {
      const verifyBudget = checkedSavedAccount ? await rawRemaining() : timeoutMs;
      if (verifyBudget <= 0) {
        return {
          ok: false,
          reason: "timeout",
          status: 0,
          ...(includeDetails ? { stage: "verify" } : {}),
        };
      }
      verifiedAccount = true;
      const verified = await fetchWithTimeout(
        rawFetch,
        `${base}/verifyApiKey`,
        {
          method: "GET",
          redirect: "manual",
          headers: { Authorization: `Bearer ${trimmedKey}` },
        },
        Math.max(1, verifyBudget),
        after,
      );
      if (verified?.status === 401 || verified?.status === 403) {
        if (cache) {
          cache.fingerprint = undefined;
          cache.accountId = undefined;
        }
        return {
          ok: false,
          reason: "rejected",
          status: verified.status,
          ...(includeDetails ? { stage: "verify" } : {}),
        };
      }
      accountId = headerValue(verified?.headers, "x-fireworks-account-id").replace(/^accounts\//, "");
      if (!verified?.ok || !ACCOUNT_ID_RE.test(accountId)) {
        return {
          ok: false,
          reason: "http",
          status: verified?.status ?? 0,
          ...(includeDetails ? { stage: "verify" } : {}),
        };
      }
      if (cache) {
        cache.fingerprint = print;
        cache.accountId = accountId;
      }
    }

    stage = "submit";
    const resolvedEventId = eventId || makeEventId(sessionId, now);
    const send = async (itemReason, useElapsedBudget) => {
      const remainingMs = useElapsedBudget ? await rawRemaining() : timeoutMs;
      if (useElapsedBudget && includeDetails && remainingMs <= 0) {
        return { ok: false, reason: "timeout", status: 0, stage: "submit" };
      }
      const res = await fetchWithTimeout(
        rawFetch,
        `${base}/v1/accounts/${encodeURIComponent(accountId)}/signals:batch`,
        {
          method: "POST",
          redirect: "manual",
          headers: {
            "Content-Type": "application/json",
            "X-Api-Key": trimmedKey,
          },
          body: JSON.stringify({
            signals: [{
              session_id: sessionId,
              external_event_id: resolvedEventId,
              grade,
              ...(itemReason ? { reason: itemReason } : {}),
            }],
          }),
        },
        Math.max(1, remainingMs),
        after,
      );
      if (res?.ok) {
        if (!withReasonDetails) {
          return { ok: true, status: res.status };
        }
        const recordedReason = itemReason ? responseRecordedReasonFromText(res?.text) : null;
        return {
          ok: true,
          status: res.status,
          reasonRecorded: recordedReason === true,
          reasonUnsupported: recordedReason === false,
        };
      }
      if (res?.status === 409) {
        return withReasonDetails
          ? { ok: true, status: 409, reasonRecorded: false, reasonUnsupported: false }
          : { ok: true, status: 409 };
      }
      if (res?.status === 401) {
        if (cache) {
          cache.fingerprint = undefined;
          cache.accountId = undefined;
        }
        return {
          ok: false,
          reason: "rejected",
          status: res.status,
          ...(includeDetails ? { stage: "submit" } : {}),
        };
      }
      if (res?.status === 403) {
        return {
          ok: false,
          reason: "forbidden",
          status: res.status,
          ...(includeDetails ? { stage: "submit" } : {}),
        };
      }
      return {
        ok: false,
        reason: "http",
        status: res?.status ?? 0,
        ...(includeDetails ? { stage: "submit" } : {}),
      };
    };

    const first = await send(normalizedReason, verifiedAccount || checkedSavedAccount);
    if (first.ok) {
      return first;
    }
    // Retry once without reason if the server rejects the optional reason field
    // (400 or 403) so the grade is still recorded.
    if (normalizedReason && (first.status === 400 || first.status === 403) && (await rawRemaining()) > 250) {
      const fallback = await send("", true);
      if (fallback.ok) {
        return { ...fallback, reasonRecorded: false, reasonUnsupported: true };
      }
      return fallback;
    }
    return first;
  } catch (error) {
    return {
      ok: false,
      reason: error?.isTimeout ? "timeout" : "network",
      status: 0,
      ...(includeDetails ? { stage } : {}),
    };
  }
}

export function newFeedbackSession(random) {
  return {
    conversationId: "",
    autoTurns: 0,
    turnsSinceSurvey: 0,
    nextSurveyTurns: pickFeedbackTurnTarget({ random }),
  };
}

export function resetFeedbackSurveyCounter(session, random) {
  session.turnsSinceSurvey = 0;
  session.nextSurveyTurns = pickFeedbackTurnTarget({ random });
}

export function feedbackConversationSeen(session, id, random) {
  const value = typeof id === "string" ? id.trim() : "";
  if (!value) return false;
  const changed = session.conversationId !== "" && session.conversationId !== value;
  session.conversationId = value;
  if (changed) {
    session.autoTurns = 0;
    resetFeedbackSurveyCounter(session, random);
  }
  return changed;
}

export function feedbackSessionEnded(session, reason, random) {
  if (reason !== "clear" && reason !== "resume") return false;
  session.conversationId = "";
  session.autoTurns = 0;
  resetFeedbackSurveyCounter(session, random);
  return true;
}

export function resolveFeedbackModelIsAuto({
  model = "",
  why = "",
  userSettingsModel = "",
  envModel = "",
} = {}) {
  if (why === "ok") return boostsModel(model);
  if (why !== "unavailable") return false;
  // Older Claude Code builds without `$.session.model()` fall back to the highest-precedence configured model.
  const configured = String(envModel ?? "").trim() || String(userSettingsModel ?? "").trim();
  return boostsModel(configured);
}

function isNexusRateHookCommand(hook) {
  return typeof hook?.command === "string"
    && hook.command.replaceAll("\\", "/").includes(RATE_HOOK_MARKER);
}

export function hasNexusRateHook(settings) {
  const entries = settings?.hooks?.UserPromptSubmit;
  return Array.isArray(entries) && entries.some((entry) => (
    entry && typeof entry === "object" && Array.isArray(entry.hooks)
    && entry.hooks.some(isNexusRateHookCommand)
  ));
}

export function hasExternalRateHook(settings) {
  const entries = settings?.hooks?.UserPromptSubmit;
  return Array.isArray(entries) && entries.some((entry) => (
    Array.isArray(entry?.hooks)
    && entry.hooks.some((hook) => (
      !isNexusRateHookCommand(hook)
      && typeof hook?.command === "string"
      && EXTERNAL_RATE_HOOK_RE.test(hook.command)
    ))
  ));
}

export function isModFsNotFoundError(error) {
  if (!error) return false;
  if (typeof error === "object" && error.code === "ENOENT") return true;
  const message = typeof error === "string"
    ? error
    : typeof error?.message === "string"
      ? error.message
      : "";
  return / failed: ENOENT$/.test(message) || /^ENOENT(?::|\b)/.test(message);
}

async function safeStat(fs, filePath) {
  if (typeof fs?.stat !== "function") return { supported: false, info: null, error: null };
  try {
    return { supported: true, info: (await fs.stat(filePath)) ?? null, error: null };
  } catch (error) {
    if (isMissingApiCallError(error, "stat")) return { supported: false, info: null, error: null };
    if (isModFsNotFoundError(error)) return { supported: true, info: null, error: null };
    return { supported: true, info: null, error };
  }
}

async function safeExists(fs, filePath) {
  if (typeof fs?.exists !== "function") return { supported: false, exists: false, error: null };
  try {
    return { supported: true, exists: Boolean(await fs.exists(filePath)), error: null };
  } catch (error) {
    if (isMissingApiCallError(error, "exists")) return { supported: false, exists: false, error: null };
    return { supported: true, exists: false, error };
  }
}

async function safeRead(fs, filePath) {
  try {
    const content = await fs.read(filePath);
    return typeof content === "string" ? content : null;
  } catch {
    return null;
  }
}

async function safeRemove(fs, filePath, options) {
  if (typeof fs?.remove !== "function") return;
  try {
    await (options ? fs.remove(filePath, options) : fs.remove(filePath));
  } catch {}
}

function joinSubpath(base, suffix) {
  const clean = typeof base === "string" ? base.trim().replace(/[\\/]+$/, "") : "";
  return clean ? `${clean}/${suffix}` : "";
}

function normalizeComparePath(filePath) {
  const slashes = filePath.replaceAll("\\", "/");
  return slashes.startsWith("//")
    ? `//${slashes.slice(2).replace(/\/+/g, "/")}`
    : slashes.replace(/\/+/g, "/");
}

export async function hasCustomRateCommandFile(fs, rateCommandPath, { allowManagedMarker = true } = {}) {
  if (!rateCommandPath || !fs) return false;
  const st = await safeStat(fs, rateCommandPath);
  if (st.error) return true;
  if (st.supported) {
    if (!st.info) return false;
    if (!allowManagedMarker) return true;
    if (st.info.isLink || st.info.kind !== "file" || st.info.size > RATE_COMMAND_MAX_BYTES) {
      return true;
    }
  } else {
    const ex = await safeExists(fs, rateCommandPath);
    if (ex.error) return true;
    if (ex.supported) {
      if (!ex.exists) return false;
      if (!allowManagedMarker) return true;
    } else {
      if (!allowManagedMarker) {
        try {
          const content = await fs.read(rateCommandPath);
          return typeof content === "string";
        } catch (error) {
          return !isModFsNotFoundError(error);
        }
      }
      const content = await safeRead(fs, rateCommandPath);
      if (content === null) return false;
      return !content.includes(RATE_COMMAND_MARKER);
    }
  }
  const content = await safeRead(fs, rateCommandPath);
  return content === null || !content.includes(RATE_COMMAND_MARKER);
}

export async function isNexusRateCommandActive({
  fs,
  userSettings = null,
  projectSettings = null,
  localSettings = null,
  flagSettings = null,
  policySettings = null,
  home = "",
  claudeConfigDir = "",
  cwd = "",
  root = "",
} = {}) {
  if (!hasNexusRateHook(userSettings)) return false;
  if (
    hasExternalRateHook(userSettings)
    || hasExternalRateHook(projectSettings)
    || hasExternalRateHook(localSettings)
    || hasExternalRateHook(flagSettings)
    || hasExternalRateHook(policySettings)
  ) {
    return false;
  }
  const configDir = typeof claudeConfigDir === "string" && claudeConfigDir.trim()
    ? claudeConfigDir.trim()
    : joinSubpath(home, ".claude");
  const userRatePath = joinSubpath(configDir, "commands/rate.md");
  if (userRatePath && await hasCustomRateCommandFile(fs, userRatePath, { allowManagedMarker: true })) {
    return false;
  }
  const seenCompare = new Set(userRatePath ? [normalizeComparePath(userRatePath)] : []);
  for (const dir of [cwd, root]) {
    const projectRatePath = joinSubpath(dir, ".claude/commands/rate.md");
    if (!projectRatePath) continue;
    const compare = normalizeComparePath(projectRatePath);
    if (seenCompare.has(compare)) continue;
    seenCompare.add(compare);
    if (await hasCustomRateCommandFile(fs, projectRatePath, { allowManagedMarker: false })) {
      return false;
    }
  }
  return true;
}

export function newFeedbackLifecycle() {
  return {
    generation: 0,
    abovePromptSeen: false,
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    bannerShowing: false,
    activePromptId: 0,
    renderedPromptId: 0,
    pendingNudge: null,
    customRateOverride: false,
  };
}

export function bumpFeedbackGeneration(lifecycle) {
  lifecycle.generation += 1;
  lifecycle.pendingNudge = null;
  lifecycle.activePromptId = 0;
  lifecycle.renderedPromptId = 0;
  return lifecycle.generation;
}

export function isFeedbackBannerSuppressed(lifecycle, { timerActive = false } = {}) {
  return Boolean(
    lifecycle.hasSurvey
    || lifecycle.isCollapsed
    || lifecycle.bannerShowing
    || timerActive
    || (lifecycle.abovePromptSeen && lifecycle.isWorking),
  );
}

export function recordAbovePromptRender(
  lifecycle,
  {
    hasSurvey = false,
    isCollapsed = false,
    isWorking = false,
    bannerShowing = false,
    promptStatus = null,
  } = {},
) {
  lifecycle.abovePromptSeen = true;
  lifecycle.hasSurvey = Boolean(hasSurvey);
  lifecycle.isCollapsed = Boolean(isCollapsed);
  lifecycle.isWorking = Boolean(isWorking);
  lifecycle.bannerShowing = Boolean(bannerShowing);

  const canDisplayFeedback = !lifecycle.hasSurvey
    && !lifecycle.isCollapsed
    && !lifecycle.isWorking
    && !lifecycle.bannerShowing;
  if (
    canDisplayFeedback
    && promptStatus === "remind"
    && lifecycle.activePromptId > 0
  ) {
    lifecycle.renderedPromptId = lifecycle.activePromptId;
  }

  const shouldCommitPending = Boolean(
    canDisplayFeedback
    && lifecycle.pendingNudge
    && !promptStatus,
  );
  return { canDisplayFeedback, shouldCommitPending };
}

export function shouldClearBannerOnPromptSubmit(
  lifecycle,
  {
    text = "",
    promptStatus = null,
    allowRateCommand = true,
  } = {},
) {
  if (!promptStatus) return false;
  if (
    promptStatus === "remind"
    && lifecycle.abovePromptSeen
    && lifecycle.activePromptId > 0
    && lifecycle.renderedPromptId !== lifecycle.activePromptId
  ) {
    return false;
  }
  if (allowRateCommand && isRatePromptText(text)) {
    return false;
  }
  return true;
}

function makeLockToken() {
  try {
    if (typeof globalThis.crypto?.randomUUID === "function") {
      return `mod-${globalThis.crypto.randomUUID()}`;
    }
  } catch {}
  return `mod-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function parseLockPayload(raw) {
  if (typeof raw !== "string" || !raw || raw.length > MAX_LOCK_FILE_BYTES) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isModLockStale(info, parsed, clockMs, staleMs) {
  const createdAt = typeof parsed?.createdAt === "number" && Number.isFinite(parsed.createdAt) && parsed.createdAt > 0
    ? parsed.createdAt
    : 0;
  const refTs = createdAt || (typeof info?.mtimeMs === "number" ? info.mtimeMs : 0);
  if (!(refTs > 0)) return false;
  return (clockMs - refTs >= staleMs) || (refTs - clockMs > LOCK_FUTURE_SKEW_MS);
}

function parentDirsBelowRoot(filePath, rootDir) {
  if (typeof filePath !== "string" || !filePath || typeof rootDir !== "string" || !rootDir) {
    return null;
  }
  const normFile = normalizeComparePath(filePath);
  if (normFile.endsWith("/")) return null;
  const rawRoot = normalizeComparePath(rootDir);
  const isPosixRoot = /^\/+$/.test(rawRoot);
  const normRoot = isPosixRoot ? "/" : rawRoot.replace(/\/+$/, "");
  let rel = "";
  if (isPosixRoot) {
    if (!normFile.startsWith("/")) return null;
    rel = normFile.replace(/^\/+/, "");
  } else if (normFile.startsWith(`${normRoot}/`)) {
    rel = normFile.slice(normRoot.length + 1);
  } else {
    return null;
  }
  const segments = rel.split("/").filter(Boolean);
  if (segments.length === 0 || segments.some((seg) => seg === "." || seg === "..")) {
    return null;
  }
  if (segments.length === 1) return [];
  const base = isPosixRoot ? "" : rootDir.replace(/[\\/]+$/, "");
  const dirs = [];
  let current = base;
  for (const seg of segments.slice(0, -1)) {
    current = `${current}/${seg}`;
    dirs.push(current);
  }
  return dirs;
}

function makeInvalidParentDirError(info) {
  if (info?.isLink) {
    return Object.assign(new Error("parent path is a symlink"), { code: "ELOOP" });
  }
  return Object.assign(new Error("parent path is not a directory"), { code: "ENOTDIR" });
}

// Reject symlinked or non-directory parents strictly below rootDir so OS-level
// symlinks above home (e.g. /tmp -> /private/tmp) never trigger false positives.
async function checkModParentDirs(fs, filePath, rootDir) {
  if (!rootDir) return null;
  const dirs = parentDirsBelowRoot(filePath, rootDir);
  if (!dirs) {
    return Object.assign(new Error("path escapes root directory"), { code: "EINVAL" });
  }
  for (const dir of dirs) {
    const st = await safeStat(fs, dir);
    if (st.error) return st.error;
    if (!st.supported) return null;
    if (!st.info) return null;
    if (st.info.isLink || st.info.kind !== "dir") {
      return makeInvalidParentDirError(st.info);
    }
  }
  return null;
}

async function releaseModFeedbackLock(fs, lockPath, token, lockVersion, rootDir) {
  if (await checkModParentDirs(fs, lockPath, rootDir)) return;
  const st = await safeStat(fs, lockPath);
  if (st.error || (st.supported && (!st.info || st.info.isLink || st.info.kind !== "file"))) {
    return;
  }
  if (typeof lockVersion === "number" && typeof fs?.remove === "function") {
    try {
      const removed = await fs.remove(lockPath, { ifVersion: lockVersion });
      if (removed && typeof removed === "object" && ("isDeleted" in removed || "deleted" in removed)) {
        return;
      }
    } catch {}
  }
  const parsed = parseLockPayload(await safeRead(fs, lockPath));
  if (parsed?.token !== token) return;
  await safeRemove(fs, lockPath);
}

const fsRenameSupport = new WeakMap();

export function markFsRenameSupported(fs, supported) {
  if (fs && typeof fs === "object") {
    fsRenameSupport.set(fs, Boolean(supported));
  }
}

async function probeFsRenameSupport(fs, targetPath) {
  if (typeof fs?.rename !== "function" || fsRenameSupport.get(fs) === false) {
    return false;
  }
  if (fsRenameSupport.get(fs) === undefined) {
    const probePath = `${targetPath}.probe.${makeLockToken()}.tmp`;
    try {
      await fs.rename(probePath, probePath);
      fsRenameSupport.set(fs, true);
    } catch (error) {
      fsRenameSupport.set(fs, !isMissingApiCallError(error, "rename"));
    }
  }
  return fsRenameSupport.get(fs) !== false;
}

async function tryClearStaleModLock(fs, lockPath, expectedToken, clock, staleMs, rootDir) {
  if (await checkModParentDirs(fs, lockPath, rootDir)) return false;
  if (await probeFsRenameSupport(fs, lockPath)) {
    const asidePath = `${lockPath}.stale.${makeLockToken()}`;
    let renamed = false;
    try {
      await fs.rename(lockPath, asidePath);
      renamed = true;
    } catch (error) {
      if (isMissingApiCallError(error, "rename")) {
        fsRenameSupport.set(fs, false);
      } else {
        return false;
      }
    }
    if (renamed) {
      const asideStat = await safeStat(fs, asidePath);
      if (asideStat.error || (asideStat.supported && (!asideStat.info || asideStat.info.isLink || asideStat.info.kind !== "file"))) {
        return false;
      }
      const asideRaw = await safeRead(fs, asidePath);
      const asideParsed = parseLockPayload(asideRaw);
      const sameHolder = !expectedToken || asideParsed?.token === expectedToken;
      const nowMs = await clock();
      if (sameHolder && isModLockStale(asideStat.info, asideParsed, nowMs, staleMs)) {
        await safeRemove(fs, asidePath);
        return true;
      }
      // Another process replaced the lock right before our rename: restore without overwriting a newer lock.
      if (asideRaw !== null && typeof fs?.write === "function") {
        try {
          await fs.write(lockPath, asideRaw, { ifVersion: 0 });
        } catch {}
      }
      await safeRemove(fs, asidePath);
      return false;
    }
  }

  if (typeof fs?.remove !== "function") return false;
  const cur = await safeStat(fs, lockPath);
  if (cur.error || !cur.supported || !cur.info || cur.info.isLink || cur.info.kind !== "file") {
    return false;
  }
  if (typeof cur.info.version !== "number" || !Number.isFinite(cur.info.version)) {
    return false;
  }
  const parsed = parseLockPayload(await safeRead(fs, lockPath));
  const sameHolder = !expectedToken || parsed?.token === expectedToken;
  if (!sameHolder || !isModLockStale(cur.info, parsed, await clock(), staleMs)) {
    return false;
  }
  try {
    const removed = await fs.remove(lockPath, { ifVersion: cur.info.version });
    if (removed && typeof removed === "object") {
      if ("isDeleted" in removed) return removed.isDeleted === true;
      if ("deleted" in removed) return removed.deleted === true;
    }
    return false;
  } catch {
    return false;
  }
}

function isModFsExistsError(error) {
  if (!error) return false;
  if (typeof error === "object" && error.code === "EEXIST") return true;
  const message = typeof error === "string"
    ? error
    : typeof error?.message === "string"
      ? error.message
      : "";
  return / failed: EEXIST$/.test(message) || /^EEXIST(?::|\b)/.test(message);
}

function makeInvalidLockPathError(info) {
  if (info?.isLink) {
    return Object.assign(new Error("lock path is a symlink"), { code: "ELOOP" });
  }
  if (info?.kind === "dir") {
    return Object.assign(new Error("lock path is a directory"), { code: "EISDIR" });
  }
  return Object.assign(new Error("lock path is not a regular file"), { code: "EINVAL" });
}

export async function withModFeedbackStateLock(
  fs,
  {
    lockPath,
    rootDir,
    clock = () => Date.now(),
    sleep,
    staleMs = FEEDBACK_STATE_LOCK_STALE_MS,
    waitMs = FEEDBACK_STATE_LOCK_WAIT_MS,
    retryMs = FEEDBACK_STATE_LOCK_RETRY_MS,
    token = makeLockToken(),
  } = {},
  fn,
) {
  if (!fs || !lockPath || typeof fs.write !== "function" || typeof fn !== "function") {
    return {
      ok: false,
      acquired: false,
      timedOut: false,
      error: Object.assign(new Error("invalid lock arguments"), { code: "EINVAL" }),
    };
  }
  const wait = typeof sleep === "function"
    ? sleep
    : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const deadline = (await clock()) + Math.max(0, waitMs);
  const maxAttempts = Math.max(1, Math.ceil(Math.max(1, waitMs) / Math.max(1, retryMs)) + 8);

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const parentErr = await checkModParentDirs(fs, lockPath, rootDir);
    if (parentErr) return { ok: false, acquired: false, timedOut: false, error: parentErr };
    const pre = await safeStat(fs, lockPath);
    if (pre.error) return { ok: false, acquired: false, timedOut: false, error: pre.error };
    if (pre.supported && pre.info && (pre.info.isLink || pre.info.kind !== "file")) {
      return { ok: false, acquired: false, timedOut: false, error: makeInvalidLockPathError(pre.info) };
    }

    let acquired = false;
    let lockVersion;
    let writeError = null;
    if (!pre.info) {
      const payload = `${JSON.stringify({ token, createdAt: await clock() })}\n`;
      try {
        const res = await fs.write(lockPath, payload, { ifVersion: 0 });
        if (res && typeof res === "object" && "isSet" in res) {
          acquired = res.isSet === true;
          lockVersion = typeof res.version === "number" ? res.version : undefined;
        } else {
          acquired = parseLockPayload(await safeRead(fs, lockPath))?.token === token;
        }
      } catch (error) {
        acquired = false;
        writeError = error;
      }
    }

    if (acquired) {
      try {
        const value = await fn();
        return { ok: true, acquired: true, value };
      } finally {
        await releaseModFeedbackLock(fs, lockPath, token, lockVersion, rootDir);
      }
    }

    const cur = await safeStat(fs, lockPath);
    if (cur.error) return { ok: false, acquired: false, timedOut: false, error: cur.error };
    if (cur.supported && !cur.info) {
      if (writeError && !isModFsExistsError(writeError)) {
        return { ok: false, acquired: false, timedOut: false, error: writeError };
      }
      continue;
    }
    if (cur.supported && (cur.info.isLink || cur.info.kind !== "file")) {
      return { ok: false, acquired: false, timedOut: false, error: makeInvalidLockPathError(cur.info) };
    }
    if (!cur.supported && writeError && !isModFsExistsError(writeError)) {
      return { ok: false, acquired: false, timedOut: false, error: writeError };
    }
    const parsed = parseLockPayload(await safeRead(fs, lockPath));
    if (isModLockStale(cur.info, parsed, await clock(), staleMs)) {
      const cleared = await tryClearStaleModLock(
        fs,
        lockPath,
        typeof parsed?.token === "string" ? parsed.token : "",
        clock,
        staleMs,
        rootDir,
      );
      if (cleared) continue;
    }
    if ((await clock()) >= deadline) {
      return {
        ok: false,
        acquired: false,
        timedOut: true,
        error: Object.assign(new Error("timed out acquiring lock"), { code: "ELOCKTIMEOUT" }),
      };
    }
    try {
      await wait(retryMs);
    } catch (error) {
      return { ok: false, acquired: false, timedOut: false, error };
    }
  }
  return {
    ok: false,
    acquired: false,
    timedOut: true,
    error: Object.assign(new Error("timed out acquiring lock"), { code: "ELOCKTIMEOUT" }),
  };
}

async function readBoundedModJson(fs, filePath, maxBytes = MAX_FEEDBACK_FILE_BYTES) {
  const st = await safeStat(fs, filePath);
  if (st.error) return null;
  if (st.supported) {
    if (!st.info || st.info.isLink || st.info.kind !== "file" || st.info.size > maxBytes) {
      return null;
    }
  }
  const raw = await safeRead(fs, filePath);
  if (!raw || raw.length > maxBytes) return null;
  if (typeof TextEncoder === "function" && new TextEncoder().encode(raw).length > maxBytes) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function readModStoredFeedbackPolicy(fs, scope) {
  return readStoredFeedbackPolicy(scope, path => readBoundedModJson(fs, path, 1024));
}

export async function readModFeedbackPolicy(fs, scope, now = Date.now()) {
  return readFeedbackPolicy(scope, path => readBoundedModJson(fs, path, 1024), now);
}

export async function readModFeedbackSettingsSnapshot(
  fs,
  configPath,
  scope = null,
  now = Date.now(),
  blockScope = null,
) {
  const [raw, policy, blockPolicy] = await Promise.all([
    readBoundedModJson(fs, configPath, MAX_FEEDBACK_CONFIG_BYTES),
    readModFeedbackPolicy(fs, scope, now),
    blockScope ? readModFeedbackPolicy(fs, blockScope, now) : null,
  ]);
  const settings = normalizeFeedbackSettings(raw?.feedback);
  const mode = blockPolicy?.mode === "FORCE_OFF" ? "FORCE_OFF" : policy?.mode;
  return {
    settings: { ...settings, enabled: resolveFeedbackEnabled(settings.enabled, mode) },
    policy,
    blockPolicy,
  };
}

export async function readModFeedbackSettings(fs, configPath, scope = null, now = Date.now(), blockScope = null) {
  const { settings } = await readModFeedbackSettingsSnapshot(fs, configPath, scope, now, blockScope);
  return settings;
}

function formatPolicyPersistError(error, key) {
  const code = typeof error?.code === "string"
    ? error.code.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim()
    : "";
  let message = String(error instanceof Error ? error.message : (error ?? ""))
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .trim();
  const trimmedKey = typeof key === "string" ? key.trim() : "";
  if (trimmedKey) {
    message = message.replaceAll(trimmedKey, "[redacted]");
  }
  if (code && message && !message.includes(code)) return `${code}: ${message}`;
  return message || code || "unknown error";
}

function logPolicyPersistFailure(host, mode, error, key) {
  if (!host) return;
  const label = mode ? ` (${mode})` : "";
  try {
    host.log?.(`feedback policy cache persistence failed${label}: ${formatPolicyPersistError(error, key)}`);
  } catch {}
}

export async function refreshModFeedbackPolicy(host, { gatewayUrl, key, scope, mock, account, home }) {
  const get = url => fetchWithTimeout(
    (target, init) => host.http.fetch(target, init),
    url,
    { method: "GET", redirect: "manual", headers: { Authorization: `Bearer ${key}` } },
    3_000,
    (ms, fn) => host.clock.after(ms, fn),
  );
  const { fs } = host;
  let fetchedMode = "";
  return refreshFeedbackPolicy(scope, {
    clock: () => host.clock.now(),
    ttlMs: mock ? 0 : undefined,
    readJson: path => readBoundedModJson(fs, path, 1024),
    withLock: async fn => {
      const result = await withModFeedbackStateLock(fs, {
        lockPath: `${scope.file}.lock`,
        rootDir: home,
        clock: () => host.clock.now(),
        sleep: ms => new Promise(resolve => host.clock.after(ms, resolve)),
        waitMs: 250,
      }, fn);
      if (!result.acquired) {
        const lockError = result.timedOut
          ? Object.assign(new Error("timed out acquiring policy cache lock"), { code: "ELOCKTIMEOUT" })
          : (result.error ?? Object.assign(new Error("failed to acquire policy cache lock"), { code: "ELOCKFAILED" }));
        logPolicyPersistFailure(host, fetchedMode, lockError, key);
      }
      return result;
    },
    writeJson: async (filePath, value) => {
      try {
        await writeModFileAtomic(fs, filePath, JSON.stringify(value), { exclusiveTmp: true, rootDir: home });
      } catch (error) {
        logPolicyPersistFailure(host, value?.mode || fetchedMode, error, key);
        throw error;
      }
    },
    fetchPolicy: async () => {
      if (account.fingerprint !== scope.fingerprint) {
        const verified = await get(`${gatewayUrl}/verifyApiKey`);
        const id = headerValue(verified?.headers, "x-fireworks-account-id").replace(/^accounts\//, "");
        if (!verified?.ok || !ACCOUNT_ID_RE.test(id)) return null;
        account.fingerprint = scope.fingerprint;
        account.id = id;
      }
      const result = await get(`${gatewayUrl}/v1/accounts/${account.id}/policySettings`);
      if (result?.status === 401 || result?.status === 403) account.fingerprint = undefined;
      if (!result?.ok || typeof result.text !== "string" || result.text.length > 2 * 1024 * 1024) return null;
      const parsed = JSON.parse(result.text);
      fetchedMode = parseFeedbackPolicyMode(parsed) ?? "";
      return parsed;
    },
  });
}

export async function readModFeedbackState(fs, statePath) {
  const raw = await readBoundedModJson(fs, statePath, MAX_FEEDBACK_FILE_BYTES);
  return normalizeFeedbackState(raw);
}

async function readModFeedbackStateStrict(fs, statePath) {
  const st = await safeStat(fs, statePath);
  if (st.error) return { ok: false, missing: false, state: null };
  if (st.supported) {
    if (!st.info) return { ok: true, missing: true, state: normalizeFeedbackState(null) };
    if (st.info.isLink || st.info.kind !== "file" || st.info.size > MAX_FEEDBACK_FILE_BYTES) {
      return { ok: false, missing: false, state: null };
    }
  }
  let raw;
  try {
    raw = await fs.read(statePath);
  } catch (error) {
    if (isModFsNotFoundError(error)) {
      return { ok: true, missing: true, state: normalizeFeedbackState(null) };
    }
    return { ok: false, missing: false, state: null };
  }
  if (typeof raw !== "string" || raw.length > MAX_FEEDBACK_FILE_BYTES) {
    return { ok: false, missing: false, state: null };
  }
  if (typeof TextEncoder === "function" && new TextEncoder().encode(raw).length > MAX_FEEDBACK_FILE_BYTES) {
    return { ok: false, missing: false, state: null };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, missing: false, state: null };
    }
    return { ok: true, missing: false, state: normalizeFeedbackState(parsed) };
  } catch {
    return { ok: false, missing: false, state: null };
  }
}

async function writeModFileAtomic(
  fs,
  filePath,
  payload,
  { token = makeLockToken(), exclusiveTmp = false, ifVersion, rootDir } = {},
) {
  if (!fs || !filePath || typeof fs.write !== "function") {
    throw new Error("File write unavailable");
  }
  const parentErr = await checkModParentDirs(fs, filePath, rootDir);
  if (parentErr) throw parentErr;
  const st = await safeStat(fs, filePath);
  if (st.error) throw st.error;
  if (st.supported && st.info && (st.info.isLink || st.info.kind !== "file")) {
    throw new Error("Target path is not a regular file");
  }
  if (ifVersion !== undefined) {
    // fs.rename cannot enforce ifVersion; conditional overwrites must go directly through fs.write.
    const written = await fs.write(filePath, payload, { ifVersion });
    const version = typeof written?.version === "number" && Number.isFinite(written.version)
      ? written.version
      : undefined;
    if (!written || typeof written !== "object" || written.isSet !== true) {
      return { isSet: false, version };
    }
    return { isSet: true, version };
  }
  if (await probeFsRenameSupport(fs, filePath)) {
    const tmpPath = `${filePath}.${token}.tmp`;
    let wroteTmp = false;
    let preRenameErr = null;
    try {
      const written = exclusiveTmp
        ? await fs.write(tmpPath, payload, { ifVersion: 0 })
        : await fs.write(tmpPath, payload);
      if (written?.isSet === false) {
        throw new Error(exclusiveTmp ? "Policy cache write failed" : "File write failed");
      }
      wroteTmp = true;
      preRenameErr = await checkModParentDirs(fs, filePath, rootDir);
      if (preRenameErr) throw preRenameErr;
      await fs.rename(tmpPath, filePath);
      return { isSet: true, version: undefined };
    } catch (error) {
      if (!preRenameErr && (wroteTmp || !exclusiveTmp)) await safeRemove(fs, tmpPath);
      if (wroteTmp && !preRenameErr && isMissingApiCallError(error, "rename")) {
        fsRenameSupport.set(fs, false);
      } else {
        throw error;
      }
    }
  }
  const written = await fs.write(filePath, payload);
  if (written?.isSet === false) {
    throw new Error("File write failed");
  }
  return {
    isSet: true,
    version: typeof written?.version === "number" && Number.isFinite(written.version)
      ? written.version
      : undefined,
  };
}

async function writeModFeedbackStateAtomicWithMeta(
  fs,
  statePath,
  nextState,
  token = makeLockToken(),
  { rootDir } = {},
) {
  try {
    const payload = `${JSON.stringify(normalizeFeedbackState(nextState), null, 2)}\n`;
    const written = await writeModFileAtomic(fs, statePath, payload, { token, rootDir });
    return { ok: true, version: written?.version };
  } catch {
    return { ok: false, version: undefined };
  }
}

async function writeModFeedbackStateConditional(
  fs,
  statePath,
  nextState,
  ifVersion,
  { rootDir } = {},
) {
  try {
    const payload = `${JSON.stringify(normalizeFeedbackState(nextState), null, 2)}\n`;
    const written = await writeModFileAtomic(fs, statePath, payload, { ifVersion, rootDir });
    return { ok: true, isSet: Boolean(written?.isSet), version: written?.version };
  } catch {
    return { ok: false, isSet: false, version: undefined };
  }
}

export async function writeModFeedbackStateAtomic(
  fs,
  statePath,
  nextState,
  token = makeLockToken(),
  { rootDir } = {},
) {
  const res = await writeModFeedbackStateAtomicWithMeta(fs, statePath, nextState, token, { rootDir });
  return res.ok;
}

export async function persistModFeedbackRated({
  fs,
  home,
  sessionId,
  grade = "",
  now = Date.now(),
  clock = () => Date.now(),
  sleep,
  lockOptions,
} = {}) {
  if (!home || !sessionId) return false;
  const lockPath = `${home}/${FEEDBACK_STATE_LOCK_FILE}`;
  const statePath = `${home}/${FEEDBACK_STATE_FILE}`;
  const token = makeLockToken();
  const res = await withModFeedbackStateLock(
    fs,
    { ...lockOptions, lockPath, rootDir: home, clock, sleep, token },
    async () => {
      const current = await readModFeedbackState(fs, statePath);
      const next = applyFeedbackRated(current, { sessionId, grade, now });
      return await writeModFeedbackStateAtomic(fs, statePath, next, token, { rootDir: home });
    },
  );
  return Boolean(res.ok && res.acquired && res.value);
}

function makeSafeLockClock(clock) {
  return async () => {
    try {
      const ts = await clock();
      if (typeof ts === "number" && Number.isFinite(ts)) return ts;
    } catch {}
    return Date.now();
  };
}

export async function refreshModFeedbackNudgePublishedAt({
  fs,
  home,
  sessionId = "",
  claimedAt = 0,
  publishedAt = 0,
  clock = () => Date.now(),
  sleep,
  lockOptions,
} = {}) {
  const claimed = nonNegInt(claimedAt);
  const published = nonNegInt(publishedAt);
  if (!home || claimed <= 0 || published <= claimed) return false;
  const lockPath = `${home}/${FEEDBACK_STATE_LOCK_FILE}`;
  const statePath = `${home}/${FEEDBACK_STATE_FILE}`;
  const readLockClock = makeSafeLockClock(clock);
  try {
    const token = makeLockToken();
    const res = await withModFeedbackStateLock(
      fs,
      { ...lockOptions, lockPath, rootDir: home, clock: readLockClock, sleep, token },
      async () => {
        const current = await readModFeedbackStateStrict(fs, statePath);
        if (!current.ok || current.missing) return false;
        if (current.state.lastNudgedAt !== claimed) return false;
        const hasSession = typeof sessionId === "string" && sessionId.length > 0;
        const existing = hasSession && Object.hasOwn(current.state.sessions, sessionId)
          ? current.state.sessions[sessionId]
          : null;
        const sessions = existing && existing.nudgedAt === claimed
          ? {
            ...current.state.sessions,
            [sessionId]: { ...existing, nudgedAt: published },
          }
          : current.state.sessions;
        const next = {
          ...current.state,
          lastNudgedAt: published,
          sessions,
        };
        return await writeModFeedbackStateAtomic(fs, statePath, next, token, { rootDir: home });
      },
    );
    return Boolean(res.ok && res.acquired && res.value);
  } catch {
    return false;
  }
}

export async function persistModFeedbackDismissed({
  fs,
  home,
  now = Date.now(),
  clock = () => Date.now(),
  sleep,
  lockOptions,
} = {}) {
  const ts = nonNegInt(now);
  if (!home || ts <= 0) return false;
  const lockPath = `${home}/${FEEDBACK_STATE_LOCK_FILE}`;
  const statePath = `${home}/${FEEDBACK_STATE_FILE}`;
  const token = makeLockToken();
  try {
    const res = await withModFeedbackStateLock(
      fs,
      { ...lockOptions, lockPath, rootDir: home, clock: makeSafeLockClock(clock), sleep, token },
      async () => {
        const current = await readModFeedbackStateStrict(fs, statePath);
        if (!current.ok) return false;
        const next = applyFeedbackDismissed(current.state, { now: ts });
        return await writeModFeedbackStateAtomic(fs, statePath, next, token, { rootDir: home });
      },
    );
    return Boolean(res.ok && res.acquired && res.value);
  } catch {
    return false;
  }
}

function sameNumberList(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export async function revertModFeedbackNudgeClaim({
  fs,
  home,
  claim,
  clock = () => Date.now(),
  sleep,
  lockOptions,
} = {}) {
  const claimedAt = nonNegInt(claim?.claimedAt);
  if (!home || claimedAt <= 0 || !claim?.previousState || !claim?.persistedState) return false;
  const lockPath = `${home}/${FEEDBACK_STATE_LOCK_FILE}`;
  const statePath = `${home}/${FEEDBACK_STATE_FILE}`;
  const readLockClock = makeSafeLockClock(clock);
  const prev = normalizeFeedbackState(claim.previousState);
  const persisted = normalizeFeedbackState(claim.persistedState);
  const sessionId = typeof claim.sessionId === "string" ? claim.sessionId : "";
  try {
    const token = makeLockToken();
    const res = await withModFeedbackStateLock(
      fs,
      { ...lockOptions, lockPath, rootDir: home, clock: readLockClock, sleep, token },
      async () => {
        const current = await readModFeedbackStateStrict(fs, statePath);
        if (!current.ok || current.missing) return false;
        const cur = current.state;
        if (cur.lastNudgedAt !== claimedAt) return false;

        const unchangedPacing = cur.consecutiveIgnored === persisted.consecutiveIgnored
          && cur.backoffUntil === persisted.backoffUntil
          && sameNumberList(cur.ratedTimestamps, persisted.ratedTimestamps);
        const concurrentRating = !unchangedPacing
          && cur.consecutiveIgnored === 0
          && cur.backoffUntil === 0
          && cur.ratedTimestamps.length > 0
          && !sameNumberList(cur.ratedTimestamps, persisted.ratedTimestamps);
        if (!unchangedPacing && !concurrentRating) return false;

        const sessions = { ...cur.sessions };
        if (sessionId && Object.hasOwn(sessions, sessionId) && sessions[sessionId].nudgedAt === claimedAt) {
          const prevSession = Object.hasOwn(prev.sessions, sessionId) ? prev.sessions[sessionId] : null;
          if (prevSession) {
            sessions[sessionId] = {
              ...sessions[sessionId],
              nudgedAt: prevSession.nudgedAt,
            };
          } else if (sessions[sessionId].ratedAt === 0 && !sessions[sessionId].grade) {
            delete sessions[sessionId];
          } else {
            sessions[sessionId] = {
              ...sessions[sessionId],
              nudgedAt: 0,
            };
          }
        }

        const next = unchangedPacing
          ? {
            ratedTimestamps: cur.ratedTimestamps,
            consecutiveIgnored: prev.consecutiveIgnored,
            backoffUntil: prev.backoffUntil,
            lastNudgedAt: prev.lastNudgedAt,
            sessions,
          }
          : {
            ratedTimestamps: cur.ratedTimestamps,
            consecutiveIgnored: cur.consecutiveIgnored,
            backoffUntil: cur.backoffUntil,
            lastNudgedAt: prev.lastNudgedAt,
            sessions,
          };
        return await writeModFeedbackStateAtomic(fs, statePath, next, token, { rootDir: home });
      },
    );
    return Boolean(res.ok && res.acquired && res.value);
  } catch {
    return false;
  }
}

export async function claimAndPersistFeedbackPrompt({
  fs,
  home,
  env = {},
  conversation,
  generation,
  lifecycle,
  session,
  checkStartedAt = 0,
  settingsEnabledAtStart = false,
  readSessionId,
  readSettings = () => readModFeedbackSettings(fs, `${home}/${FEEDBACK_CONFIG_FILE}`),
  isBannerTimerActive,
  now = () => Date.now(),
  clock = () => Date.now(),
  sleep,
  random,
  resetSession = true,
  lockOptions,
} = {}) {
  if (!home || !conversation || !lifecycle || !session) {
    return { kind: "none", persisted: false, settingsEnabled: false, now: 0 };
  }
  if (lifecycle.generation !== generation) {
    return { kind: "none", persisted: false, settingsEnabled: false, now: 0 };
  }
  if (session.turnsSinceSurvey < session.nextSurveyTurns) {
    return { kind: "none", persisted: false, settingsEnabled: settingsEnabledAtStart, now: 0 };
  }
  const suppressed = () => isFeedbackBannerSuppressed(lifecycle, {
    timerActive: Boolean(typeof isBannerTimerActive === "function" && isBannerTimerActive()),
  });
  if (suppressed()) {
    return { kind: "none", persisted: false, suppressed: true, settingsEnabled: settingsEnabledAtStart, now: 0 };
  }

  const lockPath = `${home}/${FEEDBACK_STATE_LOCK_FILE}`;
  const statePath = `${home}/${FEEDBACK_STATE_FILE}`;
  const token = makeLockToken();
  let outcome = { kind: "none", persisted: false, settingsEnabled: settingsEnabledAtStart, now: 0 };
  let needsSelectiveRollback = false;

  const lockRes = await withModFeedbackStateLock(
    fs,
    { ...lockOptions, lockPath, rootDir: home, clock, sleep, token },
    async () => {
      if (lifecycle.generation !== generation) {
        outcome = { kind: "none", persisted: false, settingsEnabled: false, now: 0 };
        return;
      }
      if (suppressed()) {
        outcome = { kind: "none", persisted: false, suppressed: true, settingsEnabled: settingsEnabledAtStart, now: 0 };
        return;
      }
      const liveSessionId = typeof readSessionId === "function"
        ? String((await readSessionId()) ?? "").trim()
        : conversation;
      if (!liveSessionId || liveSessionId !== conversation || lifecycle.generation !== generation) {
        outcome = { kind: "none", persisted: false, settingsEnabled: false, now: 0 };
        return;
      }

      const freshSettings = await readSettings();
      const freshState = await readModFeedbackState(fs, statePath);
      const currentNow = await now();
      if (lifecycle.generation !== generation) {
        outcome = { kind: "none", persisted: false, settingsEnabled: freshSettings.enabled, now: currentNow };
        return;
      }

      const existingEntry = freshState.sessions[conversation];
      if (existingEntry && checkStartedAt > 0 && existingEntry.ratedAt >= checkStartedAt) {
        outcome = { kind: "none", persisted: false, settingsEnabled: freshSettings.enabled, now: currentNow };
        return;
      }

      if (!freshSettings.enabled) {
        outcome = { kind: "none", persisted: false, settingsEnabled: false, now: currentNow };
        return;
      }

      const decision = evaluateActiveFeedbackNudge({
        settings: freshSettings,
        state: freshState,
        sessionId: conversation,
        isAutoSession: true,
        completedTurns: session.turnsSinceSurvey,
        minTurns: session.nextSurveyTurns,
        now: currentNow,
        env,
      });
      if (!decision.shouldNudge || lifecycle.generation !== generation) {
        outcome = { kind: "none", persisted: false, settingsEnabled: freshSettings.enabled, now: currentNow };
        return;
      }
      if (suppressed()) {
        outcome = { kind: "none", persisted: false, suppressed: true, settingsEnabled: freshSettings.enabled, now: currentNow };
        return;
      }

      const cooldownMinutes = resolveFeedbackCooldownMinutes(freshSettings, env);
      const nextState = applyActiveFeedbackNudge(freshState, {
        sessionId: conversation,
        now: currentNow,
        cooldownMinutes,
      });
      const writeRes = await writeModFeedbackStateAtomicWithMeta(fs, statePath, nextState, token, { rootDir: home });
      const claim = writeRes.ok
        ? {
          sessionId: conversation,
          claimedAt: Math.max(0, Math.floor(currentNow)),
          previousState: freshState,
          persistedState: nextState,
        }
        : undefined;
      if (writeRes.ok && (lifecycle.generation !== generation || suppressed())) {
        let reverted = false;
        let revertErrored = false;
        if (typeof writeRes.version === "number" && Number.isFinite(writeRes.version) && writeRes.version > 0) {
          const rollbackRes = await writeModFeedbackStateConditional(
            fs,
            statePath,
            freshState,
            writeRes.version,
            { rootDir: home },
          );
          if (rollbackRes.ok && rollbackRes.isSet) {
            reverted = true;
          } else if (!rollbackRes.ok || rollbackRes.version === writeRes.version) {
            revertErrored = true;
          }
        }
        if (reverted) {
          outcome = {
            kind: "none",
            persisted: false,
            suppressed: lifecycle.generation === generation,
            settingsEnabled: freshSettings.enabled,
            now: currentNow,
          };
          return;
        }
        if (revertErrored) {
          outcome = {
            kind: "none",
            persisted: false,
            suppressed: lifecycle.generation === generation,
            revertFailed: true,
            settingsEnabled: freshSettings.enabled,
            now: currentNow,
            claim,
          };
          return;
        }
        // Release our lock before acquiring a fresh lock for a selective merge rollback.
        needsSelectiveRollback = true;
        outcome = {
          kind: "none",
          persisted: false,
          suppressed: lifecycle.generation === generation,
          settingsEnabled: freshSettings.enabled,
          now: currentNow,
          claim,
        };
        return;
      }
      outcome = writeRes.ok
        ? {
          kind: "remind",
          persisted: true,
          settingsEnabled: freshSettings.enabled,
          now: currentNow,
          claim,
        }
        : { kind: "none", persisted: false, settingsEnabled: freshSettings.enabled, now: currentNow };
    },
  );

  if (!lockRes.ok || !lockRes.acquired) {
    return { kind: "none", persisted: false, settingsEnabled: settingsEnabledAtStart, now: 0 };
  }

  if (needsSelectiveRollback && outcome.claim) {
    const reverted = await revertModFeedbackNudgeClaim({
      fs,
      home,
      claim: outcome.claim,
      clock,
      sleep,
      lockOptions,
    });
    const isSuppressed = lifecycle.generation === generation;
    return reverted
      ? {
        kind: "none",
        persisted: false,
        suppressed: isSuppressed,
        settingsEnabled: outcome.settingsEnabled,
        now: outcome.now,
      }
      : {
        kind: "none",
        persisted: false,
        suppressed: isSuppressed,
        revertFailed: true,
        settingsEnabled: outcome.settingsEnabled,
        now: outcome.now,
        claim: outcome.claim,
      };
  }

  if (outcome.revertFailed) {
    return {
      ...outcome,
      suppressed: lifecycle.generation === generation,
    };
  }

  if (lifecycle.generation !== generation) {
    return {
      kind: "none",
      persisted: false,
      settingsEnabled: outcome.settingsEnabled,
      now: outcome.now,
      claim: outcome.claim,
    };
  }
  if (outcome.persisted && outcome.claim && suppressed()) {
    const reverted = await revertModFeedbackNudgeClaim({
      fs,
      home,
      claim: outcome.claim,
      clock,
      sleep,
      lockOptions,
    });
    const isSuppressed = lifecycle.generation === generation;
    return reverted
      ? {
        kind: "none",
        persisted: false,
        suppressed: isSuppressed,
        settingsEnabled: outcome.settingsEnabled,
        now: outcome.now,
      }
      : {
        kind: "none",
        persisted: false,
        suppressed: isSuppressed,
        revertFailed: true,
        settingsEnabled: outcome.settingsEnabled,
        now: outcome.now,
        claim: outcome.claim,
      };
  }
  if (outcome.persisted && outcome.kind === "remind" && resetSession) {
    resetFeedbackSurveyCounter(session, random);
  }
  return outcome;
}
