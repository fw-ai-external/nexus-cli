import path from "node:path";
import process from "node:process";
import { resolveFeedbackEnabled } from "../../../mods/ultrafast-fireworks/hooks/feedback-policy.mjs";
import {
  FIREWORKS_GATEWAY_URL,
  MOCK_API_KEY,
  fireworksKeyFromEnv,
  mockOrigin,
  nexusKeyHelperArgv,
} from "../../../mods/ultrafast-fireworks/hooks/rewards.mjs";
import { readGlobalConfig, writeGlobalConfig } from "../../config/global-config.mjs";
import { loadAccountFeedback } from "../../fireworks/account-policy.mjs";
import { isWindowsUncPath, readSmallRegularJsonIfExists } from "../../io/safe-read.mjs";
import {
  DEFAULT_FEEDBACK_ANSWERS_PER_WINDOW,
  DEFAULT_FEEDBACK_IGNORE_BACKOFF_STREAK,
  DEFAULT_FEEDBACK_MAX_TURNS,
  DEFAULT_FEEDBACK_MIN_TURNS,
  FEEDBACK_CHOICES_SUMMARY,
  FEEDBACK_MODE_SUMMARY,
  normalizeFeedbackSettings,
  summarizeFeedbackActivity,
} from "../../ratings/feedback-mode.mjs";
import { loadFeedbackMode, readFeedbackState } from "../../ratings/feedback-store.mjs";
import { resolveStoredRateKeyOutcome } from "../../ratings/hook-auth.mjs";
import { accent } from "../../ui/term.mjs";
import { printNote, printSuccess } from "../messages.mjs";

function formatCooldownLabel(minutes) {
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

export function formatMinGapLabel(ms) {
  if (ms % 60_000 === 0) {
    return formatCooldownLabel(ms / 60_000);
  }
  if (ms < 60_000) {
    const seconds = Math.max(1, Math.round(ms / 1_000));
    return seconds === 1 ? "1 second" : `${seconds} seconds`;
  }
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1_000);
  return seconds > 0 ? `${minutes}m ${seconds}s` : formatCooldownLabel(minutes);
}

function formatRemainingMinutes(ms) {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  return formatCooldownLabel(minutes);
}

function formatRemainingDuration(ms) {
  if (ms < 60_000) {
    const seconds = Math.max(1, Math.ceil(ms / 1_000));
    return `${seconds}s`;
  }
  return formatRemainingMinutes(ms);
}

function buildFeedbackPayload(activity) {
  return {
    enabled: activity.enabled,
    effectiveEnabled: activity.enabled && !activity.silencedByEnv,
    localEnabled: activity.localEnabled,
    accountPolicy: activity.accountPolicy,
    cooldownMinutes: activity.cooldownMinutes,
    effectiveCooldownMinutes: activity.effectiveCooldownMinutes,
    ...(activity.cooldownEnvOverride !== null ? { cooldownEnvOverride: activity.cooldownEnvOverride } : {}),
    silencedByEnv: activity.silencedByEnv,
    harness: "claude",
    cadence: {
      minTurns: activity.minTurns,
      maxTurns: activity.maxTurns,
      answersPerWindow: activity.answersPerWindow,
      minGapMs: activity.minGapMs,
      ignoreBackoffStreak: activity.ignoreBackoffStreak,
    },
    window: {
      answered: activity.answeredInWindow,
      consecutiveIgnored: activity.consecutiveIgnored,
      backoffActive: activity.backoffActive,
      backoffRemainingMs: activity.backoffRemainingMs,
      cooldownRemainingMs: activity.cooldownRemainingMs,
      lastNudgedAt: activity.lastNudgedAt,
      minGapRemainingMs: activity.minGapRemainingMs,
    },
  };
}

function statusLabel(activity) {
  if (activity.silencedByEnv) return "off (silenced in this shell)";
  if (activity.accountPolicy === "FORCE_OFF") return "off (disabled by account policy)";
  if (activity.localEnabled === false) return "off (disabled locally)";
  if (activity.localEnabled === true) return "on (enabled locally)";
  return activity.enabled ? "on (account default)" : "off (default)";
}

function printFeedbackStatus(activity, { ratingsDisabledByEnv = false } = {}) {
  console.log("Nexus Feedback Mode");
  console.log(`  ${FEEDBACK_MODE_SUMMARY}`);
  console.log("");
  console.log(`  Status:           ${statusLabel(activity)}`);
  if (activity.localEnabled !== null) {
    console.log(`  Local choice:     ${activity.localEnabled ? "on" : "off"} (follow account: ${accent("nexus feedback reset")})`);
  }
  console.log(`  Cooldown window:  ${formatCooldownLabel(activity.cooldownMinutes)} (after ${activity.answersPerWindow} answered)`);
  if (activity.cooldownEnvOverride !== null) {
    console.log(`  Env override:     NEXUS_FEEDBACK_COOLDOWN_MIN=${activity.cooldownEnvOverride} (${formatCooldownLabel(activity.effectiveCooldownMinutes)})`);
  }
  if (activity.silencedByEnv) {
    console.log("  Env kill switch:  active (NEXUS_RATINGS=0 or NEXUS_RATE_REMINDER=0)");
  }
  console.log(
    `  Cadence:          every ${activity.minTurns}-${activity.maxTurns} random Auto turns, at least ${formatMinGapLabel(activity.minGapMs)} between prompts, up to ${activity.answersPerWindow} answered per ${formatCooldownLabel(activity.effectiveCooldownMinutes)}, pauses after ${activity.ignoreBackoffStreak} ignored`,
  );
  if (activity.enabled) {
    const windowParts = [`${activity.answeredInWindow}/${activity.answersPerWindow} answered in current window`];
    if (activity.backoffActive) {
      windowParts.push(`paused ${formatRemainingMinutes(activity.backoffRemainingMs)} after ${activity.ignoreBackoffStreak} ignored (resets on next /rate)`);
    } else if (activity.cooldownRemainingMs > 0) {
      windowParts.push(`cooldown ${formatRemainingMinutes(activity.cooldownRemainingMs)} remaining`);
    }
    console.log(`  Activity:         ${windowParts.join(", ")}`);
    if (!activity.backoffActive && activity.cooldownRemainingMs === 0 && activity.minGapRemainingMs > 0) {
      console.log(`  Pacing:           ${formatRemainingDuration(activity.minGapRemainingMs)} remaining (${formatMinGapLabel(activity.minGapMs)} gap between prompts)`);
    }
  }
  console.log("");
  console.log(`  Tune cooldown:    ${accent("nexus feedback --cooldown <minutes>")}`);
  if (activity.enabled && !activity.silencedByEnv) {
    console.log(`  Turn off:         ${accent("nexus feedback off")}`);
  } else {
    if (activity.accountPolicy !== "FORCE_OFF" && !activity.silencedByEnv) {
      console.log(`  Turn on:          ${accent("nexus feedback on")}`);
    }
    console.log(
      ratingsDisabledByEnv
        ? "  Manual /rate is disabled while NEXUS_RATINGS=0."
        : "  Manual /rate always works even while feedback mode is off.",
    );
  }
}

function claudeUserSettingsPath(home, env) {
  const configDir = typeof env?.CLAUDE_CONFIG_DIR === "string" ? env.CLAUDE_CONFIG_DIR.trim() : "";
  if (configDir && !isWindowsUncPath(configDir)) {
    const resolved = path.resolve(configDir);
    if (!isWindowsUncPath(resolved)) {
      return path.join(resolved, "settings.json");
    }
  }
  return path.join(home, ".claude", "settings.json");
}

async function resolveFeedbackAccountKey(home, env) {
  const userSettings = await readSmallRegularJsonIfExists(
    claudeUserSettingsPath(home, env),
    { followSymlinks: true },
  ).catch(() => null);
  const envKey = fireworksKeyFromEnv(userSettings?.env);
  if (envKey) return envKey;
  const helperArgv = nexusKeyHelperArgv(userSettings);
  if (helperArgv) {
    const homeAt = helperArgv.indexOf("--home");
    const helperHome = homeAt > 0 && helperArgv[homeAt + 1] ? helperArgv[homeAt + 1] : home;
    if (!helperHome || isWindowsUncPath(helperHome)) return "";
    const helperStored = await resolveStoredRateKeyOutcome(helperHome, {
      timeoutMs: 1_000,
      allowMissingConfigRef: true,
    });
    return helperStored.ok ? helperStored.apiKey : "";
  }
  const stored = await resolveStoredRateKeyOutcome(home, { timeoutMs: 1_000 });
  return stored.ok ? stored.apiKey : "";
}

async function accountPolicyForCommand(home, env) {
  const key = await resolveFeedbackAccountKey(home, env);
  const mock = mockOrigin(env.NEXUS_ULTRAFAST_MOCK_URL);
  if (mock) {
    if (key && await loadFeedbackMode(home, key, FIREWORKS_GATEWAY_URL) === "FORCE_OFF") {
      return "FORCE_OFF";
    }
    return loadAccountFeedback(home, MOCK_API_KEY, { env, gatewayUrl: mock, ttlMs: 0 });
  }
  return key ? loadAccountFeedback(home, key, { env }) : "UNSPECIFIED";
}

export async function runFeedbackCommand(ctx, subcommand = "", { env = process.env, now = Date.now() } = {}) {
  const home = ctx.home || (env.HOME ?? "");
  if (!home) {
    throw new Error("HOME is not set; pass --home or set HOME");
  }
  const ratingsDisabledByEnv = env?.NEXUS_RATINGS === "0";

  const wantsCooldown = Boolean(ctx.cooldownFromFlag);
  if (wantsCooldown && subcommand && subcommand !== "on") {
    throw new Error(
      `--cooldown cannot be used with \`nexus feedback ${subcommand}\`. Run: nexus feedback --help`,
    );
  }

  const config = await readGlobalConfig(home);
  const patch = {};
  if (subcommand === "on") patch.enabled = true;
  if (subcommand === "off") patch.enabled = false;
  if (subcommand === "reset") patch.enabled = null;
  if (wantsCooldown) patch.cooldownMinutes = ctx.cooldownMinutes;
  const settings = Object.keys(patch).length
    ? normalizeFeedbackSettings((await writeGlobalConfig(home, { feedback: patch })).feedback)
    : config.feedback;
  // Opting out and tuning the clock never need a key or the network.
  const localOnly = !ctx.json && (subcommand === "off" || (wantsCooldown && !subcommand));
  const accountPolicy = localOnly ? "UNSPECIFIED" : await accountPolicyForCommand(home, env);
  const activity = summarizeFeedbackActivity(await readFeedbackState(home), {
    settings: { ...settings, enabled: resolveFeedbackEnabled(settings.enabled, accountPolicy) },
    now,
    env,
  });
  activity.localEnabled = settings.enabled;
  activity.accountPolicy = accountPolicy;
  if (ctx.json) {
    console.log(JSON.stringify(buildFeedbackPayload(activity), null, 2));
    return;
  }

  if (subcommand === "on") {
    if (!activity.enabled || activity.silencedByEnv) {
      printSuccess(`Saved your local opt-in. Prompts are ${statusLabel(activity)}.`);
      return;
    }
    const nextCooldown = settings.cooldownMinutes;
    if (config.feedback.enabled && nextCooldown === config.feedback.cooldownMinutes) {
      printSuccess(`Feedback mode is already on (cooldown window: ${formatCooldownLabel(nextCooldown)}).`);
    } else {
      printSuccess(`Feedback mode enabled (cooldown window: ${formatCooldownLabel(nextCooldown)}).`);
    }
    console.log(`  Claude Code will prompt every ${DEFAULT_FEEDBACK_MIN_TURNS}-${DEFAULT_FEEDBACK_MAX_TURNS} random turns on Nexus Auto sessions (${FEEDBACK_CHOICES_SUMMARY}).`);
    console.log(`  Anti-fatigue: at least ${formatMinGapLabel(activity.minGapMs)} between prompts, up to ${DEFAULT_FEEDBACK_ANSWERS_PER_WINDOW} answered per ${formatCooldownLabel(activity.effectiveCooldownMinutes)}; pauses after ${DEFAULT_FEEDBACK_IGNORE_BACKOFF_STREAK} ignored.`);
    console.log(`  Tune anytime: ${accent("nexus feedback --cooldown <minutes>")} | Turn off: ${accent("nexus feedback off")}`);
    printNote("Saved to ~/.nexus/config.json");
    return;
  }

  if (subcommand === "off") {
    printSuccess(config.feedback.enabled === false ? "Feedback mode is already off." : "Feedback mode disabled.");
    console.log(
      ratingsDisabledByEnv
        ? "  Rating surveys are off. Manual /rate is disabled while NEXUS_RATINGS=0."
        : "  Rating surveys are off. Manual /rate still works anytime.",
    );
    printNote("Saved to ~/.nexus/config.json");
    return;
  }

  if (subcommand === "reset") {
    printSuccess(`Following your account default. Prompts are ${statusLabel(activity)}.`);
    return;
  }

  if (wantsCooldown) {
    printSuccess(`Feedback mode cooldown set to ${formatCooldownLabel(ctx.cooldownMinutes)}.`);
    if (activity.cooldownEnvOverride !== null) {
      console.log(`  Note: NEXUS_FEEDBACK_COOLDOWN_MIN=${activity.cooldownEnvOverride} overrides this in the current shell.`);
    }
    printNote("Saved to ~/.nexus/config.json");
    return;
  }

  printFeedbackStatus(activity, { ratingsDisabledByEnv });
}
