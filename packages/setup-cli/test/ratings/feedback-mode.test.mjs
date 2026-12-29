import assert from "node:assert/strict";
import { constants as fsConstants } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import {
  DEFAULT_FEEDBACK_ANSWERS_PER_WINDOW,
  DEFAULT_FEEDBACK_COOLDOWN_MINUTES,
  DEFAULT_FEEDBACK_IGNORE_BACKOFF_STREAK,
  DEFAULT_FEEDBACK_MAX_TURNS,
  DEFAULT_FEEDBACK_MIN_TURNS,
  FEEDBACK_CHOICES_SUMMARY,
  FEEDBACK_MAX_RETAINED_SESSIONS,
  FEEDBACK_PROMPT_HINT,
  FEEDBACK_SESSION_TTL_MS,
  MAX_FEEDBACK_COOLDOWN_MINUTES,
  MIN_FEEDBACK_COOLDOWN_MINUTES,
  applyActiveFeedbackNudge,
  applyFeedbackDismissed,
  applySessionRated,
  computeFeedbackMinGapMs,
  evaluateActiveFeedbackNudge,
  isFeedbackSilencedByEnv,
  lastFeedbackActivityAt,
  normalizeFeedbackSettings,
  normalizeFeedbackState,
  parseFeedbackCooldownMinutes,
  pickFeedbackTurnTarget,
  pruneFeedbackSessions,
  resolveFeedbackCooldownMinutes,
  summarizeFeedbackActivity,
} from "../../lib/ratings/feedback-mode.mjs";
import {
  feedbackStateLockPath,
  feedbackStatePath,
  loadFeedbackMode,
  readBoundedRegularJson,
  readFeedbackConfig,
  readFeedbackState,
  recordClaudeActiveFeedbackNudge,
  recordClaudeSessionRated,
  withFeedbackStateLock,
} from "../../lib/ratings/feedback-store.mjs";
import { FIREWORKS_GATEWAY_URL } from "../../lib/ratings/rate-core.mjs";
import { feedbackPolicyScope } from "../../mods/ultrafast-fireworks/hooks/feedback-policy.mjs";
import {
  GLOBAL_CONFIG_MAX_BYTES,
  globalConfigPath,
  readGlobalConfig,
  writeGlobalConfig,
} from "../../lib/config/global-config.mjs";
import { withTempHome } from "../helpers.mjs";

const BASE_NOW = Date.parse("2026-06-15T14:00:00Z");

describe("feedback-mode settings, cooldown parsing, and random turn target", () => {
  it("inherits the account default with a 60-minute cooldown on missing or malformed config", () => {
    for (const bad of [null, undefined, "", 42, [], { enabled: "true", cooldownMinutes: "bad" }]) {
      assert.deepEqual(normalizeFeedbackSettings(bad), {
        enabled: null,
        cooldownMinutes: DEFAULT_FEEDBACK_COOLDOWN_MINUTES,
      });
    }
    assert.deepEqual(normalizeFeedbackSettings({ enabled: true, cooldownMinutes: 30 }), {
      enabled: true,
      cooldownMinutes: 30,
    });
    assert.deepEqual(normalizeFeedbackSettings({ enabled: true, cooldownMinutes: 0 }), {
      enabled: true,
      cooldownMinutes: DEFAULT_FEEDBACK_COOLDOWN_MINUTES,
    });
    assert.deepEqual(normalizeFeedbackSettings({ enabled: true, cooldownMinutes: 2000 }), {
      enabled: true,
      cooldownMinutes: DEFAULT_FEEDBACK_COOLDOWN_MINUTES,
    });
  });

  it("parses whole-number cooldown minutes in [1, 1440] and rejects invalid values", () => {
    assert.equal(parseFeedbackCooldownMinutes("1"), MIN_FEEDBACK_COOLDOWN_MINUTES);
    assert.equal(parseFeedbackCooldownMinutes(" 45 "), 45);
    assert.equal(parseFeedbackCooldownMinutes(MAX_FEEDBACK_COOLDOWN_MINUTES), MAX_FEEDBACK_COOLDOWN_MINUTES);
    for (const bad of ["", "0", "-5", "1441", "30.5", "abc", "10m", NaN, Infinity, null]) {
      assert.throws(() => parseFeedbackCooldownMinutes(bad), /--cooldown must be a whole number/);
    }
  });

  it("prefers valid NEXUS_FEEDBACK_COOLDOWN_MIN env override and ignores invalid values", () => {
    const settings = { enabled: true, cooldownMinutes: 90 };
    assert.equal(resolveFeedbackCooldownMinutes(settings, {}), 90);
    assert.equal(resolveFeedbackCooldownMinutes(settings, { NEXUS_FEEDBACK_COOLDOWN_MIN: "15" }), 15);
    assert.equal(resolveFeedbackCooldownMinutes(settings, { NEXUS_FEEDBACK_COOLDOWN_MIN: "0" }), 90);
    assert.equal(resolveFeedbackCooldownMinutes(settings, { NEXUS_FEEDBACK_COOLDOWN_MIN: "invalid" }), 90);
  });

  it("honors NEXUS_RATINGS=0 and NEXUS_RATE_REMINDER=0 kill switches", () => {
    assert.equal(isFeedbackSilencedByEnv({}), false);
    assert.equal(isFeedbackSilencedByEnv({ NEXUS_RATINGS: "1", NEXUS_RATE_REMINDER: "1" }), false);
    assert.equal(isFeedbackSilencedByEnv({ NEXUS_RATINGS: "0" }), true);
    assert.equal(isFeedbackSilencedByEnv({ NEXUS_RATE_REMINDER: "0" }), true);
  });

  it("picks a uniform random turn target in [2, 5] with a 3/window answered cap", () => {
    assert.equal(DEFAULT_FEEDBACK_MIN_TURNS, 2);
    assert.equal(DEFAULT_FEEDBACK_MAX_TURNS, 5);
    assert.equal(DEFAULT_FEEDBACK_ANSWERS_PER_WINDOW, 3);
    assert.equal(pickFeedbackTurnTarget({ random: () => 0 }), 2);
    assert.equal(pickFeedbackTurnTarget({ random: () => 0.25 }), 3);
    assert.equal(pickFeedbackTurnTarget({ random: () => 0.5 }), 4);
    assert.equal(pickFeedbackTurnTarget({ random: () => 0.75 }), 5);
    assert.equal(pickFeedbackTurnTarget({ random: () => 0.999999 }), 5);
    assert.equal(pickFeedbackTurnTarget({ random: () => 1 }), 5);
    assert.equal(pickFeedbackTurnTarget({ random: () => -0.5 }), 2);
  });
});

describe("feedback-mode active survey state machine", () => {
  const onSettings = { enabled: true, cooldownMinutes: 60 };

  it("blocks when disabled, silenced, non-Auto, missing session, or below turn target", () => {
    const base = {
      settings: onSettings,
      state: normalizeFeedbackState(null),
      sessionId: "sess-1",
      isAutoSession: true,
      completedTurns: 4,
      minTurns: 4,
      now: BASE_NOW,
    };
    assert.equal(evaluateActiveFeedbackNudge({ ...base, settings: { enabled: false, cooldownMinutes: 60 } }).reason, "disabled");
    assert.equal(evaluateActiveFeedbackNudge({ ...base, env: { NEXUS_RATINGS: "0" } }).reason, "silenced");
    assert.equal(evaluateActiveFeedbackNudge({ ...base, env: { NEXUS_RATE_REMINDER: "0" } }).reason, "silenced");
    assert.equal(evaluateActiveFeedbackNudge({ ...base, isAutoSession: false }).reason, "not-auto");
    assert.equal(evaluateActiveFeedbackNudge({ ...base, sessionId: "" }).reason, "no-session");
    assert.equal(evaluateActiveFeedbackNudge({ ...base, completedTurns: 0 }).reason, "below-min-turns");
    assert.equal(evaluateActiveFeedbackNudge({ ...base, completedTurns: 3 }).reason, "below-min-turns");
    assert.deepEqual(evaluateActiveFeedbackNudge(base), { shouldNudge: true, reason: "eligible", remainingMs: 0 });
  });

  it("enforces minimum spacing between prompts and caps at 3 answered per rolling window with no daily cap", () => {
    const minGapMs = computeFeedbackMinGapMs({ windowMs: 60 * 60_000, answersPerWindow: DEFAULT_FEEDBACK_ANSWERS_PER_WINDOW });
    assert.equal(minGapMs, 20 * 60_000);
    assert.equal(computeFeedbackMinGapMs({ windowMs: 30 * 60_000, answersPerWindow: 3 }), 10 * 60_000);
    assert.equal(computeFeedbackMinGapMs({ windowMs: 120 * 60_000, answersPerWindow: 3 }), 40 * 60_000);
    assert.equal(computeFeedbackMinGapMs({ windowMs: 60_000, answersPerWindow: 3 }), 20_000);
    assert.equal(computeFeedbackMinGapMs({ windowMs: 60 * 60_000, answersPerWindow: 0 }), 60 * 60_000);
    assert.equal(computeFeedbackMinGapMs({ windowMs: 1001, answersPerWindow: 3 }), 333);
    assert.equal(computeFeedbackMinGapMs({ windowMs: 1004, answersPerWindow: 3 }), 334);
    assert.equal(computeFeedbackMinGapMs({ windowMs: 60_005, answersPerWindow: 3 }), 20_001);
    assert.equal(computeFeedbackMinGapMs({ windowMs: 1, answersPerWindow: 2 }), 0);

    let state = normalizeFeedbackState(null);
    let t = BASE_NOW;

    // 3 answered surveys spaced by the 20-minute min-gap fit inside the 60-minute rolling window.
    for (let i = 1; i <= DEFAULT_FEEDBACK_ANSWERS_PER_WINDOW; i += 1) {
      const check = evaluateActiveFeedbackNudge({
        settings: onSettings,
        state,
        sessionId: "sess-1",
        isAutoSession: true,
        completedTurns: 3,
        now: t,
      });
      assert.equal(check.shouldNudge, true, `survey #${i}`);
      state = applyActiveFeedbackNudge(state, { sessionId: "sess-1", now: t, cooldownMinutes: 60 });
      assert.equal(state.lastNudgedAt, t);
      state = applySessionRated(state, { sessionId: "sess-1", grade: i % 2 ? "good" : "bad", now: t + 5_000 });
      if (i < DEFAULT_FEEDBACK_ANSWERS_PER_WINDOW) {
        const tooSoon = evaluateActiveFeedbackNudge({
          settings: onSettings,
          state,
          sessionId: "sess-1",
          isAutoSession: true,
          completedTurns: 3,
          now: t + 30_000,
        });
        assert.equal(tooSoon.shouldNudge, false, `survey #${i} too soon`);
        assert.equal(tooSoon.reason, "min-gap");
        assert.equal(tooSoon.remainingMs, minGapMs - 25_000);

        const oneMsShort = evaluateActiveFeedbackNudge({
          settings: onSettings,
          state,
          sessionId: "sess-1",
          isAutoSession: true,
          completedTurns: 3,
          now: t + 5_000 + minGapMs - 1,
        });
        assert.equal(oneMsShort.shouldNudge, false);
        assert.equal(oneMsShort.reason, "min-gap");
        assert.equal(oneMsShort.remainingMs, 1);
      }
      t = t + 5_000 + minGapMs;
    }

    // 4th survey within the 60-minute rolling window enters cooldown until the oldest of the 3 ages out.
    const checkCooldownAt = BASE_NOW + 50 * 60_000;
    const blocked = evaluateActiveFeedbackNudge({
      settings: onSettings,
      state,
      sessionId: "sess-1",
      isAutoSession: true,
      completedTurns: 5,
      now: checkCooldownAt,
    });
    assert.equal(blocked.shouldNudge, false);
    assert.equal(blocked.reason, "cooldown");
    assert.equal(blocked.remainingMs, (BASE_NOW + 5_000 + 60 * 60_000) - checkCooldownAt);

    // Tuning --cooldown down reacts immediately (shrinks both rolling window and min-gap).
    const tuned = evaluateActiveFeedbackNudge({
      settings: { enabled: true, cooldownMinutes: 10 },
      state,
      sessionId: "sess-1",
      isAutoSession: true,
      completedTurns: 3,
      now: checkCooldownAt,
    });
    assert.equal(tuned.shouldNudge, true);

    // When the oldest rating rolls past 60m, min-gap still protects the last 10s from the 3rd rating; once it clears, surveys resume (no daily cap!).
    const stillPaced = evaluateActiveFeedbackNudge({
      settings: onSettings,
      state,
      sessionId: "sess-1",
      isAutoSession: true,
      completedTurns: 3,
      now: BASE_NOW + 5_000 + 60 * 60_000,
    });
    assert.equal(stillPaced.shouldNudge, false);
    assert.equal(stillPaced.reason, "min-gap");
    assert.equal(stillPaced.remainingMs, 10_000);

    const resumed = evaluateActiveFeedbackNudge({
      settings: onSettings,
      state,
      sessionId: "sess-1",
      isAutoSession: true,
      completedTurns: 3,
      now: BASE_NOW + 15_000 + 60 * 60_000,
    });
    assert.equal(resumed.shouldNudge, true);

    // Answering 6 ratings across 2 hours continues cleanly with no daily cap.
    t = BASE_NOW + 62 * 60_000;
    for (let i = 4; i <= 6; i += 1) {
      assert.equal(
        evaluateActiveFeedbackNudge({
          settings: onSettings,
          state,
          sessionId: "sess-2",
          isAutoSession: true,
          completedTurns: 3,
          now: t,
        }).shouldNudge,
        true,
      );
      state = applySessionRated(state, { sessionId: "sess-2", grade: "good", now: t });
      t += minGapMs;
    }
    assert.equal(
      evaluateActiveFeedbackNudge({
        settings: onSettings,
        state,
        sessionId: "sess-2",
        isAutoSession: true,
        completedTurns: 3,
        now: BASE_NOW + 110 * 60_000,
      }).reason,
      "cooldown",
    );
  });

  it("pauses for one cooldown window after 3 consecutive ignored surveys and resets on rating or expiry", () => {
    const minGapMs = computeFeedbackMinGapMs({ windowMs: 60 * 60_000, answersPerWindow: DEFAULT_FEEDBACK_ANSWERS_PER_WINDOW });
    assert.equal(DEFAULT_FEEDBACK_IGNORE_BACKOFF_STREAK, 3);
    let state = normalizeFeedbackState(null);
    let t = BASE_NOW;
    for (let i = 1; i <= DEFAULT_FEEDBACK_IGNORE_BACKOFF_STREAK; i += 1) {
      assert.equal(
        evaluateActiveFeedbackNudge({
          settings: { enabled: true, cooldownMinutes: 60 },
          state,
          sessionId: `sess-${i}`,
          isAutoSession: true,
          completedTurns: 3,
          minTurns: 3,
          now: t,
        }).shouldNudge,
        true,
      );
      state = applyActiveFeedbackNudge(state, { sessionId: `sess-${i}`, now: t, cooldownMinutes: 60 });
      if (i < DEFAULT_FEEDBACK_IGNORE_BACKOFF_STREAK) {
        const paced = evaluateActiveFeedbackNudge({
          settings: onSettings,
          state,
          sessionId: `sess-${i + 1}`,
          isAutoSession: true,
          completedTurns: 3,
          minTurns: 3,
          now: t + 60_000,
        });
        assert.equal(paced.shouldNudge, false);
        assert.equal(paced.reason, "min-gap");
        assert.equal(paced.remainingMs, minGapMs - 60_000);
      }
      t += minGapMs;
    }
    assert.equal(state.consecutiveIgnored, DEFAULT_FEEDBACK_IGNORE_BACKOFF_STREAK);
    const lastNudgeAt = BASE_NOW + 2 * minGapMs;
    assert.equal(state.backoffUntil, lastNudgeAt + 60 * 60_000);

    const backedOff = evaluateActiveFeedbackNudge({
      settings: onSettings,
      state,
      sessionId: "sess-4",
      isAutoSession: true,
      completedTurns: 4,
      minTurns: 2,
      now: lastNudgeAt + 10 * 60_000,
    });
    assert.equal(backedOff.shouldNudge, false);
    assert.equal(backedOff.reason, "ignore-backoff");
    assert.equal(backedOff.remainingMs, 50 * 60_000);

    // Rating immediately clears ignore backoff, and min-gap paces the next prompt from the rating timestamp.
    const ratedAt = lastNudgeAt + 11 * 60_000;
    const afterRate = applySessionRated(state, { sessionId: "sess-3", grade: "good", now: ratedAt });
    assert.equal(afterRate.consecutiveIgnored, 0);
    assert.equal(afterRate.backoffUntil, 0);
    assert.equal(
      evaluateActiveFeedbackNudge({
        settings: onSettings,
        state: afterRate,
        sessionId: "sess-4",
        isAutoSession: true,
        completedTurns: 3,
        minTurns: 2,
        now: ratedAt + 60_000,
      }).reason,
      "min-gap",
    );
    assert.equal(
      evaluateActiveFeedbackNudge({
        settings: onSettings,
        state: afterRate,
        sessionId: "sess-4",
        isAutoSession: true,
        completedTurns: 3,
        minTurns: 2,
        now: ratedAt + minGapMs,
      }).shouldNudge,
      true,
    );

    // Without rating, backoff expires after one window and resets ignore streak on the next nudge.
    const afterExpiry = lastNudgeAt + 60 * 60_000;
    assert.equal(
      evaluateActiveFeedbackNudge({
        settings: onSettings,
        state,
        sessionId: "sess-5",
        isAutoSession: true,
        completedTurns: 3,
        minTurns: 2,
        now: afterExpiry,
      }).shouldNudge,
      true,
    );
    const nextNudge = applyActiveFeedbackNudge(state, { sessionId: "sess-5", now: afterExpiry, cooldownMinutes: 60 });
    assert.equal(nextNudge.consecutiveIgnored, 1);
    assert.equal(nextNudge.backoffUntil, 0);
    assert.equal(nextNudge.lastNudgedAt, afterExpiry);
  });

  it("anchors min-gap across nudges, explicit dismissals, ratings, legacy session nudges, and clock skew", () => {
    // Legacy state without top-level lastNudgedAt backfills from sessions[id].nudgedAt.
    const legacy = normalizeFeedbackState({
      sessions: {
        s1: { nudgedAt: BASE_NOW - 5 * 60_000, ratedAt: 0, grade: "" },
        s2: { nudgedAt: BASE_NOW - 2 * 60_000, ratedAt: 0, grade: "" },
      },
    });
    assert.equal(legacy.lastNudgedAt, BASE_NOW - 2 * 60_000);
    const fromLegacy = evaluateActiveFeedbackNudge({
      settings: onSettings,
      state: legacy,
      sessionId: "s3",
      isAutoSession: true,
      completedTurns: 3,
      minTurns: 2,
      now: BASE_NOW,
    });
    assert.equal(fromLegacy.shouldNudge, false);
    assert.equal(fromLegacy.reason, "min-gap");
    assert.equal(fromLegacy.remainingMs, 18 * 60_000);

    // Explicit [0] Dismiss after being AFK refreshes lastNudgedAt without changing ignore streak or backoff.
    const nudged = applyActiveFeedbackNudge(normalizeFeedbackState(null), {
      sessionId: "s1",
      now: BASE_NOW,
      cooldownMinutes: 60,
    });
    const dismissedAt = BASE_NOW + 25 * 60_000;
    const afterDismiss = applyFeedbackDismissed(nudged, { now: dismissedAt });
    assert.equal(afterDismiss.lastNudgedAt, dismissedAt);
    assert.equal(afterDismiss.consecutiveIgnored, 1);
    assert.equal(afterDismiss.backoffUntil, 0);
    const tooSoonAfterDismiss = evaluateActiveFeedbackNudge({
      settings: onSettings,
      state: afterDismiss,
      sessionId: "s1",
      isAutoSession: true,
      completedTurns: 3,
      minTurns: 2,
      now: dismissedAt + 2 * 60_000,
    });
    assert.equal(tooSoonAfterDismiss.shouldNudge, false);
    assert.equal(tooSoonAfterDismiss.reason, "min-gap");
    assert.equal(tooSoonAfterDismiss.remainingMs, 18 * 60_000);
    assert.equal(
      evaluateActiveFeedbackNudge({
        settings: onSettings,
        state: afterDismiss,
        sessionId: "s1",
        isAutoSession: true,
        completedTurns: 3,
        minTurns: 2,
        now: dismissedAt + 20 * 60_000,
      }).shouldNudge,
      true,
    );

    // Dismiss preserves active ignore-backoff and monotonic newer lastNudgedAt within 24h skew.
    const backedOffState = {
      ...nudged,
      consecutiveIgnored: 3,
      backoffUntil: BASE_NOW + 60 * 60_000,
      lastNudgedAt: BASE_NOW + 5 * 60_000,
    };
    const dismissedBackedOff = applyFeedbackDismissed(backedOffState, { now: BASE_NOW + 2 * 60_000 });
    assert.equal(dismissedBackedOff.consecutiveIgnored, 3);
    assert.equal(dismissedBackedOff.backoffUntil, BASE_NOW + 60 * 60_000);
    assert.equal(dismissedBackedOff.lastNudgedAt, BASE_NOW + 5 * 60_000);

    // Small forward clock skew (<= 24h) stays defensive; huge future skew (> 24h) self-heals.
    const dayMs = 24 * 60 * 60_000;
    const skewedOnly = normalizeFeedbackState({ lastNudgedAt: BASE_NOW + dayMs + 1 });
    assert.equal(
      evaluateActiveFeedbackNudge({
        settings: onSettings,
        state: skewedOnly,
        sessionId: "s1",
        isAutoSession: true,
        completedTurns: 3,
        minTurns: 2,
        now: BASE_NOW,
      }).shouldNudge,
      true,
    );
    assert.equal(applyFeedbackDismissed(skewedOnly, { now: BASE_NOW }).lastNudgedAt, BASE_NOW);
    // Non-positive or non-finite `now` is non-destructive and preserves normalized state.
    const ratedAndNudged = applySessionRated(nudged, { sessionId: "s1", grade: "good", now: BASE_NOW + 1_000 });
    for (const badNow of [0, -50, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.deepEqual(applyFeedbackDismissed(ratedAndNudged, { now: badNow }), ratedAndNudged);
    }
    const skewedWithValidRating = normalizeFeedbackState({
      lastNudgedAt: BASE_NOW + dayMs + 1,
      ratedTimestamps: [BASE_NOW - 5 * 60_000],
    });
    const fallbackGap = evaluateActiveFeedbackNudge({
      settings: onSettings,
      state: skewedWithValidRating,
      sessionId: "s1",
      isAutoSession: true,
      completedTurns: 3,
      minTurns: 2,
      now: BASE_NOW,
    });
    assert.equal(fallbackGap.reason, "min-gap");
    assert.equal(fallbackGap.remainingMs, 15 * 60_000);

    // Legacy state with a >24h future-skewed session nudge must not mask a valid recent session nudge.
    const legacySkewedAndRecent = normalizeFeedbackState({
      sessions: {
        sSkewed: { nudgedAt: BASE_NOW + dayMs + 1, ratedAt: 0, grade: "" },
        sRecent: { nudgedAt: BASE_NOW - 60_000, ratedAt: 0, grade: "" },
      },
    });
    assert.equal(lastFeedbackActivityAt(legacySkewedAndRecent, BASE_NOW), BASE_NOW - 60_000);
    const legacyFallback = evaluateActiveFeedbackNudge({
      settings: onSettings,
      state: legacySkewedAndRecent,
      sessionId: "s-next",
      isAutoSession: true,
      completedTurns: 3,
      minTurns: 2,
      now: BASE_NOW,
    });
    assert.equal(legacyFallback.shouldNudge, false);
    assert.equal(legacyFallback.reason, "min-gap");
    assert.equal(legacyFallback.remainingMs, 19 * 60_000);
    const legacySummary = summarizeFeedbackActivity(legacySkewedAndRecent, {
      settings: onSettings,
      now: BASE_NOW,
    });
    assert.equal(legacySummary.lastNudgedAt, BASE_NOW - 60_000);
    assert.equal(legacySummary.minGapRemainingMs, 19 * 60_000);
    assert.equal(
      applySessionRated(legacySkewedAndRecent, { sessionId: "sRecent", grade: "good", now: BASE_NOW }).lastNudgedAt,
      BASE_NOW - 60_000,
    );
    assert.equal(
      applyFeedbackDismissed(legacySkewedAndRecent, { now: BASE_NOW }).lastNudgedAt,
      BASE_NOW,
    );

    // After a >24h-future nudge in session A, clock correction, and a survey in session B,
    // advancing into the 24h tolerance past min-gap must not revive session A's timestamp.
    const hourMs = 60 * 60_000;
    const correctedAt = new Date(2026, 5, 15, 12, 0, 0, 0).getTime();
    const futureNudgeAt = correctedAt + 25 * hourMs;
    const laterAt = correctedAt + 2 * hourMs;
    let corrected = applyActiveFeedbackNudge(normalizeFeedbackState(null), {
      sessionId: "sess-a",
      now: futureNudgeAt,
    });
    assert.equal(
      evaluateActiveFeedbackNudge({
        settings: onSettings,
        state: corrected,
        sessionId: "sess-b",
        isAutoSession: true,
        completedTurns: 3,
        minTurns: 2,
        now: correctedAt,
      }).shouldNudge,
      true,
    );
    corrected = applyActiveFeedbackNudge(corrected, { sessionId: "sess-b", now: correctedAt });
    assert.equal(corrected.lastNudgedAt, correctedAt);
    assert.equal(corrected.sessions["sess-a"]?.nudgedAt, futureNudgeAt);

    assert.ok(futureNudgeAt > laterAt && futureNudgeAt <= laterAt + 24 * hourMs);
    assert.equal(lastFeedbackActivityAt(corrected, laterAt), correctedAt);
    const correctedSummary = summarizeFeedbackActivity(corrected, { settings: onSettings, now: laterAt });
    assert.equal(correctedSummary.lastNudgedAt, correctedAt);
    assert.equal(correctedSummary.minGapRemainingMs, 0);
    assert.equal(
      evaluateActiveFeedbackNudge({
        settings: onSettings,
        state: corrected,
        sessionId: "sess-c",
        isAutoSession: true,
        completedTurns: 3,
        minTurns: 2,
        now: laterAt,
      }).shouldNudge,
      true,
    );
    assert.equal(
      applySessionRated(corrected, { sessionId: "sess-b", grade: "good", now: laterAt }).lastNudgedAt,
      correctedAt,
    );
    assert.equal(
      applyFeedbackDismissed(corrected, { now: laterAt }).lastNudgedAt,
      laterAt,
    );
  });

  it("preserves future session nudgedAt entries across apply helpers when chaining into evaluateActiveFeedbackNudge", () => {
    const skewedFuture = {
      ...normalizeFeedbackState(null),
      lastNudgedAt: 0,
      sessions: { skewed: { nudgedAt: BASE_NOW + 60_000, ratedAt: 0, grade: "" } },
    };

    const afterNudge = applyActiveFeedbackNudge(skewedFuture, {
      sessionId: "current",
      now: BASE_NOW,
      cooldownMinutes: 60,
    });
    assert.equal(afterNudge.lastNudgedAt, BASE_NOW);
    assert.equal(afterNudge.sessions.skewed?.nudgedAt, BASE_NOW + 60_000);
    assert.equal(afterNudge.sessions.current?.nudgedAt, BASE_NOW);
    assert.deepEqual(
      evaluateActiveFeedbackNudge({
        settings: onSettings,
        state: afterNudge,
        sessionId: "next",
        isAutoSession: true,
        completedTurns: 3,
        now: BASE_NOW + 60_000,
      }),
      { shouldNudge: false, reason: "min-gap", remainingMs: 19 * 60_000 },
    );

    const afterRated = applySessionRated(skewedFuture, {
      sessionId: "current",
      grade: "good",
      now: BASE_NOW,
    });
    assert.equal(afterRated.sessions.skewed?.nudgedAt, BASE_NOW + 60_000);
    assert.deepEqual(
      evaluateActiveFeedbackNudge({
        settings: onSettings,
        state: afterRated,
        sessionId: "next",
        isAutoSession: true,
        completedTurns: 3,
        now: BASE_NOW + 60_000,
      }),
      { shouldNudge: false, reason: "min-gap", remainingMs: 20 * 60_000 },
    );

    const afterDismissed = applyFeedbackDismissed(skewedFuture, { now: BASE_NOW });
    assert.equal(afterDismissed.lastNudgedAt, BASE_NOW + 60_000);
    assert.equal(afterDismissed.sessions.skewed?.nudgedAt, BASE_NOW + 60_000);
    assert.deepEqual(
      evaluateActiveFeedbackNudge({
        settings: onSettings,
        state: afterDismissed,
        sessionId: "next",
        isAutoSession: true,
        completedTurns: 3,
        now: BASE_NOW + 60_000,
      }),
      { shouldNudge: false, reason: "min-gap", remainingMs: 20 * 60_000 },
    );

    // A far-future (>24h) session nudgedAt survives applySessionRated with lastNudgedAt = 0
    // and enforces min-gap once the clock advances within 24h of it.
    const farFuture = {
      ...normalizeFeedbackState(null),
      lastNudgedAt: 0,
      sessions: { skewed: { nudgedAt: BASE_NOW + 25 * 60 * 60_000, ratedAt: 0, grade: "" } },
    };
    const farAfterRated = applySessionRated(farFuture, {
      sessionId: "current",
      grade: "good",
      now: BASE_NOW,
    });
    assert.equal(farAfterRated.lastNudgedAt, 0);
    assert.equal(farAfterRated.sessions.skewed?.nudgedAt, BASE_NOW + 25 * 60 * 60_000);
    assert.deepEqual(
      evaluateActiveFeedbackNudge({
        settings: onSettings,
        state: farAfterRated,
        sessionId: "next",
        isAutoSession: true,
        completedTurns: 3,
        now: BASE_NOW + 2 * 60 * 60_000,
      }),
      { shouldNudge: false, reason: "min-gap", remainingMs: 20 * 60_000 },
    );

    const farAfterDismissed = applyFeedbackDismissed(farFuture, { now: BASE_NOW });
    assert.equal(farAfterDismissed.lastNudgedAt, BASE_NOW);
    assert.equal(farAfterDismissed.sessions.skewed?.nudgedAt, BASE_NOW + 25 * 60 * 60_000);
    assert.deepEqual(
      evaluateActiveFeedbackNudge({
        settings: onSettings,
        state: farAfterDismissed,
        sessionId: "next",
        isAutoSession: true,
        completedTurns: 3,
        now: BASE_NOW + 2 * 60 * 60_000,
      }),
      { shouldNudge: true, reason: "eligible", remainingMs: 0 },
    );
  });

  it("handles small backward clock skew defensively and self-heals huge clock jumps", () => {
    let state = normalizeFeedbackState(null);
    for (let i = 0; i < 4; i += 1) {
      state = applySessionRated(state, { sessionId: "s", grade: "good", now: BASE_NOW + i * 1000 });
    }
    assert.equal(
      evaluateActiveFeedbackNudge({
        settings: onSettings,
        state,
        sessionId: "s",
        isAutoSession: true,
        completedTurns: 3,
        minTurns: 2,
        now: BASE_NOW - 10_000,
      }).reason,
      "cooldown",
    );
    assert.equal(
      evaluateActiveFeedbackNudge({
        settings: onSettings,
        state,
        sessionId: "s",
        isAutoSession: true,
        completedTurns: 3,
        minTurns: 2,
        now: BASE_NOW - 48 * 60 * 60_000,
      }).shouldNudge,
      true,
    );
  });

  it("prunes expired sessions and caps retained sessions to 200", () => {
    const sessions = {
      expired: { nudgedAt: BASE_NOW - FEEDBACK_SESSION_TTL_MS - 1000, ratedAt: 0, grade: "" },
    };
    for (let i = 0; i < FEEDBACK_MAX_RETAINED_SESSIONS + 25; i += 1) {
      sessions[`s-${i}`] = { nudgedAt: BASE_NOW - i * 1000, ratedAt: 0, grade: "" };
    }
    const pruned = pruneFeedbackSessions(sessions, BASE_NOW);
    assert.equal(pruned.expired, undefined);
    assert.equal(Object.keys(pruned).length, FEEDBACK_MAX_RETAINED_SESSIONS);
    assert.ok(pruned["s-0"]);
    assert.equal(pruned[`s-${FEEDBACK_MAX_RETAINED_SESSIONS + 10}`], undefined);
  });
});

describe("feedback-mode prompt hint and summary", () => {
  it("exports concise copy without emdashes", () => {
    assert.equal(FEEDBACK_PROMPT_HINT, "/rate good|bad");
    assert.equal(
      FEEDBACK_CHOICES_SUMMARY,
      "[1] Good, [2] Bad, [0] Dismiss; press 1/2/0 on empty prompt or click, $0 tokens",
    );
    assert.doesNotMatch(FEEDBACK_CHOICES_SUMMARY, /[\r\n—]/);
  });

  it("summarizes rolling window activity cleanly for status output", () => {
    const localNow = new Date(2026, 5, 15, 14, 0, 0, 0).getTime();
    let state = normalizeFeedbackState(null);
    state = applySessionRated(state, { sessionId: "s1", grade: "good", now: localNow });
    state = applySessionRated(state, { sessionId: "s1", grade: "bad", now: localNow + 5 * 60_000 });
    state = applySessionRated(state, { sessionId: "s2", grade: "good", now: localNow + 8 * 60_000 });
    state = applySessionRated(state, { sessionId: "s2", grade: "good", now: localNow + 10 * 60_000 });

    const summary = summarizeFeedbackActivity(state, {
      settings: { enabled: true, cooldownMinutes: 60 },
      now: localNow + 15 * 60_000,
      env: { NEXUS_FEEDBACK_COOLDOWN_MIN: "30" },
    });
    assert.equal(summary.enabled, true);
    assert.equal(summary.cooldownMinutes, 60);
    assert.equal(summary.cooldownEnvOverride, 30);
    assert.equal(summary.effectiveCooldownMinutes, 30);
    assert.equal(summary.minGapMs, 10 * 60_000);
    assert.equal(summary.minGapRemainingMs, 5 * 60_000);
    assert.equal(summary.lastNudgedAt, null);
    assert.equal(summary.answeredInWindow, 4);
    assert.equal(summary.cooldownRemainingMs, 20 * 60_000);
    assert.equal(summary.backoffActive, false);
    assert.equal("rateTipShownToday" in summary, false);
    assert.equal("rateTipWindowHour" in summary, false);
  });
});

describe("feedback-store persistence", () => {
  it("handles missing or corrupt state safely and persists nudge + rating atomically", async () => {
    await withTempHome("feedback-store", async (home) => {
      assert.deepEqual(await readFeedbackConfig(home), {
        enabled: false,
        cooldownMinutes: DEFAULT_FEEDBACK_COOLDOWN_MINUTES,
      });
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 25 } });
      assert.deepEqual(await readFeedbackConfig(home), { enabled: true, cooldownMinutes: 25 });

      const statePath = feedbackStatePath(home);
      await mkdir(path.dirname(statePath), { recursive: true });
      await writeFile(statePath, "{corrupt json", "utf8");
      assert.deepEqual((await readFeedbackState(home)).ratedTimestamps, []);

      await recordClaudeActiveFeedbackNudge(home, { sessionId: "sess-a", now: BASE_NOW, cooldownMinutes: 25 });
      const afterNudge = await readFeedbackState(home);
      assert.equal(afterNudge.consecutiveIgnored, 1);
      assert.equal(afterNudge.sessions["sess-a"]?.nudgedAt, BASE_NOW);

      await recordClaudeSessionRated(home, { sessionId: "sess-a", grade: "good", now: BASE_NOW + 5000 });
      const afterRate = await readFeedbackState(home);
      assert.equal(afterRate.consecutiveIgnored, 0);
      assert.equal(afterRate.backoffUntil, 0);
      assert.deepEqual(afterRate.ratedTimestamps, [BASE_NOW + 5000]);
      assert.equal(afterRate.sessions["sess-a"]?.grade, "good");
      assert.equal(afterRate.sessions["sess-a"]?.ratedAt, BASE_NOW + 5000);
    });
  });

  it("serializes concurrent feedback-state updates via lockfile, recovers stale locks, and refuses symlinks", async () => {
    await withTempHome("feedback-store-lock", async (home) => {
      // Concurrent ratings and nudges never clobber each other's updates.
      const ops = [
        recordClaudeSessionRated(home, { sessionId: "sess-1", grade: "good", now: BASE_NOW + 1_000 }),
        recordClaudeSessionRated(home, { sessionId: "sess-2", grade: "bad", now: BASE_NOW + 2_000 }),
        recordClaudeActiveFeedbackNudge(home, { sessionId: "sess-3", now: BASE_NOW + 3_000, cooldownMinutes: 60 }),
        recordClaudeSessionRated(home, { sessionId: "sess-4", grade: "good", now: BASE_NOW + 4_000 }),
      ];
      const results = await Promise.all(ops);
      assert.deepEqual(results, [true, true, true, true]);
      const merged = await readFeedbackState(home);
      assert.equal(merged.ratedTimestamps.length, 3);
      assert.equal(merged.sessions["sess-1"]?.grade, "good");
      assert.equal(merged.sessions["sess-2"]?.grade, "bad");
      assert.equal(merged.sessions["sess-3"]?.nudgedAt, BASE_NOW + 3_000);
      assert.equal(merged.sessions["sess-4"]?.grade, "good");

      // A stale lock left by a crashed process is cleared safely and the update succeeds.
      const lockPath = feedbackStateLockPath(home);
      await writeFile(lockPath, `${JSON.stringify({ token: "dead-proc", createdAt: Date.now() - 60_000 })}\n`, "utf8");
      const recovered = await recordClaudeSessionRated(home, {
        sessionId: "sess-5",
        grade: "good",
        now: BASE_NOW + 5_000,
      });
      assert.equal(recovered, true);
      assert.equal((await readFeedbackState(home)).sessions["sess-5"]?.grade, "good");

      // A fresh lock held by another process blocks writes until released or timed out.
      let releaseHolder;
      let holderPromise;
      const holderReady = new Promise((resolve) => {
        holderPromise = withFeedbackStateLock(home, async () => {
          resolve();
          await new Promise((done) => { releaseHolder = done; });
        });
      });
      await holderReady;
      const timedOut = await recordClaudeSessionRated(home, {
        sessionId: "sess-blocked",
        grade: "bad",
        now: BASE_NOW + 6_000,
        lockOptions: { waitMs: 40, retryMs: 10 },
      });
      assert.equal(timedOut, false);
      releaseHolder();
      await holderPromise;

      // Symlinked lockfile is refused without unlinking or following the target.
      const decoy = path.join(home, ".nexus", "decoy.txt");
      await writeFile(decoy, "keep", "utf8");
      await symlink(decoy, lockPath);
      const blockedBySymlink = await recordClaudeSessionRated(home, {
        sessionId: "sess-sym",
        grade: "good",
        now: BASE_NOW + 7_000,
      });
      assert.equal(blockedBySymlink, false);
      assert.equal(await readFile(decoy, "utf8"), "keep");
    });
  });

  it("readBoundedRegularJson uses O_NOFOLLOW, checks handle.stat(), and bounds growing reads", async () => {
    await withTempHome("feedback-bounded-read", async (home) => {
      const dir = path.join(home, ".nexus");
      await mkdir(dir, { recursive: true });

      const regularPath = path.join(dir, "regular.json");
      await writeFile(regularPath, JSON.stringify({ ok: true }), "utf8");
      assert.deepEqual(await readBoundedRegularJson(regularPath, 1024), { ok: true });

      const oversizedPath = path.join(dir, "oversized.json");
      await writeFile(oversizedPath, JSON.stringify({ pad: "x".repeat(2048) }), "utf8");
      assert.equal(await readBoundedRegularJson(oversizedPath, 1024), null);

      assert.equal(await readBoundedRegularJson(dir, 1024), null);

      if (process.platform !== "win32") {
        const linkPath = path.join(dir, "link.json");
        await symlink(regularPath, linkPath);
        assert.equal(await readBoundedRegularJson(linkPath, 1024), null);
      }

      let observedFlags = 0;
      let totalRead = 0;
      let closed = false;
      const result = await readBoundedRegularJson(regularPath, 100, {
        async openFn(_filePath, flags) {
          observedFlags = flags;
          return {
            async stat() {
              return { isFile: () => true, size: 16 };
            },
            async read(buffer, offset, length) {
              const step = Math.min(length, 40);
              buffer.fill("a", offset, offset + step);
              totalRead += step;
              return { bytesRead: step, buffer };
            },
            async close() {
              closed = true;
            },
          };
        },
      });
      assert.equal(result, null);
      assert.equal(totalRead, 101);
      assert.equal(closed, true);
      if (process.platform !== "win32" && fsConstants.O_NOFOLLOW) {
        assert.ok((observedFlags & fsConstants.O_NOFOLLOW) !== 0);
      }
    });
  });

  it("keeps readGlobalConfig and readFeedbackConfig aligned for configs larger than 128 KiB", async () => {
    await withTempHome("feedback-large-config", async (home) => {
      const cfgPath = globalConfigPath(home);
      await mkdir(path.dirname(cfgPath), { recursive: true });

      const largeValid = JSON.stringify({
        feedback: { enabled: true, cooldownMinutes: 25 },
        padding: "x".repeat(200 * 1024),
      });
      assert.ok(Buffer.byteLength(largeValid, "utf8") > 128 * 1024);
      assert.ok(Buffer.byteLength(largeValid, "utf8") < GLOBAL_CONFIG_MAX_BYTES);
      await writeFile(cfgPath, largeValid, "utf8");

      const globalCfg = await readGlobalConfig(home);
      const feedbackCfg = await readFeedbackConfig(home);
      assert.deepEqual(globalCfg.feedback, { enabled: true, cooldownMinutes: 25 });
      assert.deepEqual(feedbackCfg, { enabled: true, cooldownMinutes: 25 });

      const oversized = JSON.stringify({
        feedback: { enabled: true, cooldownMinutes: 25 },
        padding: "x".repeat(GLOBAL_CONFIG_MAX_BYTES + 1024),
      });
      await writeFile(cfgPath, oversized, "utf8");
      await assert.rejects(() => readGlobalConfig(home), /exceeds maximum size/);
      assert.deepEqual(await readFeedbackConfig(home), { enabled: false, cooldownMinutes: 60 });
    });
  });

  it("logs a concise warning without leaking keys when loadFeedbackMode cache write or URL parsing fails", async (t) => {
    await withTempHome("feedback-policy-warn", async (home) => {
      const secretKey = "fw_secret_policy_key_do_not_log";
      const warnings = [];
      t.mock.method(console, "warn", (line) => {
        warnings.push(String(line));
      });

      // Replace the target cache file with a directory so writePrivateFileAtomic throws on rename.
      const scope = await feedbackPolicyScope(home, FIREWORKS_GATEWAY_URL, secretKey);
      await mkdir(scope.file, { recursive: true });
      const writeResult = await loadFeedbackMode(home, secretKey, FIREWORKS_GATEWAY_URL, {
        fetchPolicy: async () => ({ nexusFeedbackMode: "DEFAULT_ON" }),
      });
      assert.equal(writeResult, "UNSPECIFIED");
      assert.equal(warnings.length, 1);
      assert.ok(warnings[0].includes(scope.file), `expected scope file in warning: ${warnings[0]}`);
      assert.match(warnings[0], /EISDIR|EPERM|EACCES|ENOTEMPTY|EEXIST/);
      assert.equal(warnings[0].includes(secretKey), false);

      // Injected write failure also emits a single diagnostic line and fails open to UNSPECIFIED.
      warnings.length = 0;
      const injectedResult = await loadFeedbackMode(home, secretKey, FIREWORKS_GATEWAY_URL, {
        fetchPolicy: async () => ({ nexusFeedbackMode: "DEFAULT_ON" }),
        writeFile: async () => {
          throw Object.assign(new Error(`disk full for ${secretKey}`), { code: "ENOSPC" });
        },
      });
      assert.equal(injectedResult, "UNSPECIFIED");
      assert.equal(warnings.length, 1);
      assert.ok(warnings[0].includes("ENOSPC"));
      assert.ok(warnings[0].includes(scope.file));
      assert.equal(warnings[0].includes(secretKey), false);

      // Malformed gatewayUrl hits loadFeedbackMode's outer catch block and logs a concise warning.
      warnings.length = 0;
      const urlResult = await loadFeedbackMode(home, secretKey, "://not-a-valid-url", {
        fetchPolicy: async () => ({ nexusFeedbackMode: "DEFAULT_ON" }),
      });
      assert.equal(urlResult, "UNSPECIFIED");
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /Invalid URL|ERR_INVALID_URL/);
      assert.equal(warnings[0].includes(secretKey), false);

      // Missing crypto.subtle warns without leaking the key and fails closed in readFeedbackConfig.
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 25 } });
      warnings.length = 0;
      const prevCrypto = Object.getOwnPropertyDescriptor(globalThis, "crypto");
      const origCrypto = globalThis.crypto;
      Object.defineProperty(globalThis, "crypto", {
        value: {
          randomUUID: origCrypto?.randomUUID?.bind(origCrypto),
          getRandomValues: origCrypto?.getRandomValues?.bind(origCrypto),
          subtle: undefined,
        },
        configurable: true,
        writable: true,
        enumerable: true,
      });
      try {
        const subtleResult = await loadFeedbackMode(home, secretKey, FIREWORKS_GATEWAY_URL, {
          fetchPolicy: async () => ({ nexusFeedbackMode: "DEFAULT_ON" }),
        });
        assert.equal(subtleResult, "UNSPECIFIED");
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /subtle\.digest/);
        assert.equal(warnings[0].includes(secretKey), false);
        assert.deepEqual(
          await readFeedbackConfig(home, { key: secretKey, gatewayUrl: FIREWORKS_GATEWAY_URL }),
          { enabled: false, cooldownMinutes: 25 },
        );
      } finally {
        if (prevCrypto) {
          Object.defineProperty(globalThis, "crypto", prevCrypto);
        } else {
          delete globalThis.crypto;
        }
      }
    });
  });

  it("enforces live FORCE_OFF in loadFeedbackMode on write errors and lock timeout even over stale DEFAULT_ON", async (t) => {
    await withTempHome("feedback-policy-force-off-fallback", async (home) => {
      const secretKey = "fw_secret_force_off_fallback_key";
      const warnings = [];
      t.mock.method(console, "warn", (line) => {
        warnings.push(String(line));
      });

      const scope = await feedbackPolicyScope(home, FIREWORKS_GATEWAY_URL, secretKey);
      const staleAt = Date.now() - 60 * 60_000;
      await mkdir(path.dirname(scope.file), { recursive: true });
      await writeFile(
        scope.file,
        JSON.stringify({
          fingerprint: scope.fingerprint,
          mode: "DEFAULT_ON",
          requestedAt: staleAt,
          fetchedAt: staleAt,
        }),
        "utf8",
      );

      for (const code of ["ENOSPC", "EACCES"]) {
        warnings.length = 0;
        const result = await loadFeedbackMode(home, secretKey, FIREWORKS_GATEWAY_URL, {
          ttlMs: 0,
          fetchPolicy: async () => ({ nexusFeedbackMode: "FORCE_OFF" }),
          writeFile: async () => {
            throw Object.assign(new Error(`write failed for ${secretKey}`), { code });
          },
        });
        assert.equal(result, "FORCE_OFF", `expected FORCE_OFF on ${code}`);
        assert.equal(warnings.length, 1);
        assert.ok(warnings[0].includes(code));
        assert.equal(warnings[0].includes(secretKey), false);
      }

      // Hold the policy cache lock so withFeedbackStateLock times out after 250ms.
      warnings.length = 0;
      let releaseLock;
      const lockAcquired = Promise.withResolvers();
      const heldLock = withFeedbackStateLock(
        home,
        async () => {
          lockAcquired.resolve();
          await new Promise((resolve) => {
            releaseLock = resolve;
          });
        },
        { lockPath: `${scope.file}.lock` },
      );
      await lockAcquired.promise;
      try {
        const timedOutForceOff = await loadFeedbackMode(home, secretKey, FIREWORKS_GATEWAY_URL, {
          ttlMs: 0,
          fetchPolicy: async () => ({ nexusFeedbackMode: "FORCE_OFF" }),
        });
        assert.equal(timedOutForceOff, "FORCE_OFF");
        assert.equal(warnings.length, 1);
        assert.ok(warnings[0].includes("ELOCKTIMEOUT"));
        assert.equal(warnings[0].includes(secretKey), false);
      } finally {
        releaseLock?.();
        await heldLock;
      }

      // Confirm DEFAULT_ON write failure on a fresh key still returns UNSPECIFIED.
      const otherKey = "fw_secret_default_on_write_fail";
      warnings.length = 0;
      const failedDefault = await loadFeedbackMode(home, otherKey, FIREWORKS_GATEWAY_URL, {
        fetchPolicy: async () => ({ nexusFeedbackMode: "DEFAULT_ON" }),
        writeFile: async () => {
          throw Object.assign(new Error("no space"), { code: "ENOSPC" });
        },
      });
      assert.equal(failedDefault, "UNSPECIFIED");
      assert.equal(warnings.length, 1);
    });
  });
});
