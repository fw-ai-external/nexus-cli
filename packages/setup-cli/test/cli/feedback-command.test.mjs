import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { runFeedbackCommand } from "../../lib/cli/commands/feedback.mjs";
import { parseCli } from "../../lib/cli/parse-args.mjs";
import {
  readGlobalConfig,
  setHarnessState,
  withGlobalConfigLock,
  writeGlobalConfig,
} from "../../lib/config/global-config.mjs";
import { loadAccountFeedback } from "../../lib/fireworks/account-policy.mjs";
import {
  DEFAULT_FEEDBACK_COOLDOWN_MINUTES,
  FEEDBACK_CHOICES_SUMMARY,
  FEEDBACK_MODE_SUMMARY,
} from "../../lib/ratings/feedback-mode.mjs";
import { feedbackStatePath, recordClaudeSessionRated } from "../../lib/ratings/feedback-store.mjs";
import { MOCK_API_KEY } from "../../mods/ultrafast-fireworks/hooks/rewards.mjs";
import { runFireconnect, withTempHome } from "../helpers.mjs";

async function captureFeedbackCommand(home, subcommand, { now, env = { HOME: home }, json = false } = {}) {
  const lines = [];
  const origLog = console.log;
  console.log = (...args) => lines.push(args.join(" "));
  try {
    await runFeedbackCommand({ home, json }, subcommand, { env, now });
  } finally {
    console.log = origLog;
  }
  return lines.join("\n");
}

function captureFeedbackStatus(home, options = {}) {
  return captureFeedbackCommand(home, "status", options);
}

describe("nexus feedback argument parsing", () => {
  it("parses feedback subcommands and --cooldown forms", () => {
    assert.equal(parseCli(["feedback"]).command, "feedback");
    assert.equal(parseCli(["feedback"]).feedbackSubcommand, "");
    assert.equal(parseCli(["feedback", "on"]).feedbackSubcommand, "on");
    assert.equal(parseCli(["feedback", "off"]).feedbackSubcommand, "off");
    assert.equal(parseCli(["feedback", "reset"]).feedbackSubcommand, "reset");
    assert.equal(parseCli(["feedback", "status"]).feedbackSubcommand, "status");

    const withCooldown = parseCli(["feedback", "on", "--cooldown", "30"]);
    assert.equal(withCooldown.command, "feedback");
    assert.equal(withCooldown.feedbackSubcommand, "on");
    assert.equal(withCooldown.ctx.cooldownMinutes, 30);
    assert.equal(withCooldown.ctx.cooldownFromFlag, true);

    const withEquals = parseCli(["feedback", "--cooldown=90"]);
    assert.equal(withEquals.command, "feedback");
    assert.equal(withEquals.feedbackSubcommand, "");
    assert.equal(withEquals.ctx.cooldownMinutes, 90);
    assert.equal(withEquals.ctx.cooldownFromFlag, true);
  });

  it("rejects invalid cooldowns, unknown subcommands, and --cooldown on unrelated commands", () => {
    assert.throws(() => parseCli(["feedback", "on", "--cooldown", "0"]), /whole number of minutes between 1 and 1440/);
    assert.throws(() => parseCli(["feedback", "on", "--cooldown", "1441"]), /whole number of minutes between 1 and 1440/);
    assert.throws(() => parseCli(["feedback", "on", "--cooldown", "-5"]), /whole number of minutes between 1 and 1440/);
    assert.throws(() => parseCli(["feedback", "on", "--cooldown", "abc"]), /whole number of minutes between 1 and 1440/);
    assert.throws(() => parseCli(["feedback", "on", "--cooldown"]), /--cooldown requires a value/);
    assert.throws(() => parseCli(["feedback", "bogus"]), /Unknown feedback command: bogus/);
    assert.throws(() => parseCli(["claude", "on", "--cooldown", "30"]), /--cooldown applies only to `nexus feedback`/);
    assert.throws(() => parseCli(["status", "--cooldown", "30"]), /--cooldown applies only to `nexus feedback`/);
    assert.throws(() => parseCli(["claude", "demo", "--cooldown", "30"]), /--cooldown applies only to `nexus feedback`/);
    assert.throws(() => parseCli(["claude", "demo", "--cooldown=30"]), /--cooldown applies only to `nexus feedback`/);
    assert.throws(() => parseCli(["demo", "--cooldown", "30"]), /--cooldown applies only to `nexus feedback`/);
  });
});

describe("nexus feedback (CLI)", () => {
  it("shows default off state when nothing is configured", async () => {
    await withTempHome("feedback-default", async (home) => {
      const res = await runFireconnect(["feedback"], { HOME: home });
      assert.equal(res.code, 0, res.stderr);
      assert.ok(res.stdout.includes(FEEDBACK_MODE_SUMMARY));
      assert.match(res.stdout, /Status:\s+off/);
      assert.match(res.stdout, /Cooldown window:\s+60 minutes/);
      assert.match(res.stdout, /Cadence:.*at least 20 minutes between prompts/);
      assert.doesNotMatch(res.stdout, /Daily \/rate tip|rate tip/i);
      assert.match(res.stdout, /nexus feedback on/);
      assert.doesNotMatch(res.stdout, /—/);

      const jsonRes = await runFireconnect(["feedback", "status", "--json"], { HOME: home });
      assert.equal(jsonRes.code, 0, jsonRes.stderr);
      const parsed = JSON.parse(jsonRes.stdout);
      assert.equal(parsed.enabled, false);
      assert.equal(parsed.localEnabled, null);
      assert.equal(parsed.accountPolicy, "UNSPECIFIED");
      assert.equal(parsed.cooldownMinutes, DEFAULT_FEEDBACK_COOLDOWN_MINUTES);
      assert.equal(parsed.effectiveCooldownMinutes, DEFAULT_FEEDBACK_COOLDOWN_MINUTES);
      assert.equal(parsed.harness, "claude");
      assert.equal(parsed.cadence.minTurns, 2);
      assert.equal(parsed.cadence.maxTurns, 5);
      assert.equal(parsed.cadence.answersPerWindow, 3);
      assert.equal(parsed.cadence.minGapMs, 20 * 60_000);
      assert.equal(parsed.cadence.ignoreBackoffStreak, 3);
      assert.equal("rateTipWindowStartHour" in parsed.cadence, false);
      assert.equal("rateTipWindowEndHour" in parsed.cadence, false);
      assert.equal("rateTipIntervalMinutes" in parsed.cadence, false);
      assert.equal(parsed.window.lastNudgedAt, null);
      assert.equal(parsed.window.minGapRemainingMs, 0);
      assert.equal("rateTipShownToday" in parsed.window, false);
      assert.equal("rateTipWindowHour" in parsed.window, false);
      assert.equal("rateTipRemainingMs" in parsed.window, false);
    });
  });

  it("reports the effective policy without turning it into a local preference", async () => {
    await withTempHome("feedback-inherit", async (home) => {
      const gatewayUrl = "http://127.0.0.1:8799";
      const env = { NEXUS_TEST: "1", NEXUS_ULTRAFAST_MOCK_URL: gatewayUrl };
      const json = async (cmd, extra = {}) => JSON.parse(await captureFeedbackCommand(home, cmd, {
        json: true, env: { ...env, ...extra },
      }));
      const policy = { nexusFeedbackMode: "DEFAULT_ON" };
      await loadAccountFeedback(home, MOCK_API_KEY, { gatewayUrl, policy, env: {} });
      assert.match(await captureFeedbackStatus(home, { env }), /on \(account default\)/);
      assert.equal((await json("off")).effectiveEnabled, false);
      assert.equal((await json("reset")).effectiveEnabled, true);
      assert.equal((await json("status", { NEXUS_RATE_REMINDER: "0" })).effectiveEnabled, false);
      assert.equal((await readGlobalConfig(home)).feedback.enabled, null);
      policy.nexusFeedbackMode = "FORCE_OFF";
      await loadAccountFeedback(home, MOCK_API_KEY, { gatewayUrl, policy, env: {} });
      const on = await json("on");
      assert.equal(on.localEnabled, true);
      assert.equal(on.accountPolicy, "FORCE_OFF");
      assert.equal(on.effectiveEnabled, false);
      assert.match(await captureFeedbackStatus(home, { env }), /off \(disabled by account policy\)/);
    });
  });

  it("enables, tunes cooldown while on, preserves cooldown across off/on, and keeps unrelated config intact", async () => {
    await withTempHome("feedback-lifecycle", async (home) => {
      await writeGlobalConfig(home, { auto: { providers: ["fireworks"] } });

      const tuneWhileOff = await runFireconnect(["feedback", "--cooldown", "30"], { HOME: home });
      assert.equal(tuneWhileOff.code, 0, tuneWhileOff.stderr);
      assert.deepEqual((await readGlobalConfig(home)).feedback, { enabled: null, cooldownMinutes: 30 });

      const onRes = await runFireconnect(["feedback", "on", "--cooldown", "30"], { HOME: home });
      assert.equal(onRes.code, 0, onRes.stderr);
      assert.match(onRes.stdout, /Feedback mode enabled \(cooldown window: 30 minutes\)/);
      assert.ok(onRes.stdout.includes(FEEDBACK_CHOICES_SUMMARY), onRes.stdout);
      assert.doesNotMatch(onRes.stdout, /—/);
      let cfg = await readGlobalConfig(home);
      assert.deepEqual(cfg.feedback, { enabled: true, cooldownMinutes: 30 });
      assert.deepEqual(cfg.auto.providers, ["fireworks"]);

      const tuneRes = await runFireconnect(["feedback", "--cooldown", "90"], { HOME: home });
      assert.equal(tuneRes.code, 0, tuneRes.stderr);
      assert.match(tuneRes.stdout, /Feedback mode cooldown set to 90 minutes/);
      cfg = await readGlobalConfig(home);
      assert.deepEqual(cfg.feedback, { enabled: true, cooldownMinutes: 90 });

      assert.notEqual((await runFireconnect(["feedback", "off", "--cooldown", "30"], { HOME: home })).code, 0);
      assert.notEqual((await runFireconnect(["feedback", "reset", "--cooldown", "30"], { HOME: home })).code, 0);
      assert.notEqual((await runFireconnect(["feedback", "status", "--cooldown", "30"], { HOME: home })).code, 0);

      const offRes = await runFireconnect(["feedback", "off"], { HOME: home });
      assert.equal(offRes.code, 0, offRes.stderr);
      assert.match(offRes.stdout, /Feedback mode disabled/);
      assert.match(offRes.stdout, /Rating surveys are off/);
      cfg = await readGlobalConfig(home);
      assert.deepEqual(cfg.feedback, { enabled: false, cooldownMinutes: 90 });

      const reOnRes = await runFireconnect(["feedback", "on"], { HOME: home });
      assert.equal(reOnRes.code, 0, reOnRes.stderr);
      assert.match(reOnRes.stdout, /Feedback mode enabled \(cooldown window: 90 minutes\)/);
      cfg = await readGlobalConfig(home);
      assert.deepEqual(cfg.feedback, { enabled: true, cooldownMinutes: 90 });
      const reset = await runFireconnect(["feedback", "reset", "--json"], { HOME: home });
      assert.equal(reset.code, 0, reset.stderr);
      assert.equal(JSON.parse(reset.stdout).localEnabled, null);
      await setHarnessState(home, "claude", { enabled: true });
      const raw = JSON.parse(await readFile(path.join(home, ".nexus", "config.json"), "utf8"));
      assert.deepEqual(raw.feedback, { cooldownMinutes: 90 });
    });
  });

  it("reports rolling window activity and env overrides in status and --json", async () => {
    await withTempHome("feedback-status-activity", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      await recordClaudeSessionRated(home, { sessionId: "sess-1", grade: "good" });
      await recordClaudeSessionRated(home, { sessionId: "sess-1", grade: "bad" });
      await recordClaudeSessionRated(home, { sessionId: "sess-1", grade: "good" });
      await recordClaudeSessionRated(home, { sessionId: "sess-1", grade: "good" });

      const res = await runFireconnect(["feedback", "status", "--json"], {
        HOME: home,
        NEXUS_FEEDBACK_COOLDOWN_MIN: "45",
        NEXUS_RATE_REMINDER: "0",
      });
      assert.equal(res.code, 0, res.stderr);
      const payload = JSON.parse(res.stdout);
      assert.equal(payload.enabled, true);
      assert.equal(payload.effectiveEnabled, false);
      assert.equal(payload.cooldownMinutes, 60);
      assert.equal(payload.cooldownEnvOverride, 45);
      assert.equal(payload.effectiveCooldownMinutes, 45);
      assert.equal(payload.cadence.minGapMs, 15 * 60_000);
      assert.equal(payload.silencedByEnv, true);
      assert.equal(payload.window.answered, 4);
      assert.ok(payload.window.cooldownRemainingMs > 0);
      assert.ok(payload.window.minGapRemainingMs > 0);
    });
  });

  it("renders Pacing line in status output while inside the min-gap window", async () => {
    await withTempHome("feedback-status-pacing", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const fixedNow = new Date(2026, 5, 15, 12, 0, 0, 0).getTime();
      const stateFile = feedbackStatePath(home);
      await mkdir(path.dirname(stateFile), { recursive: true });
      await writeFile(
        stateFile,
        `${JSON.stringify({
          ratedTimestamps: [],
          consecutiveIgnored: 1,
          backoffUntil: 0,
          lastNudgedAt: fixedNow - 5 * 60_000,
          sessions: {},
        }, null, 2)}\n`,
        "utf8",
      );
      const out = await captureFeedbackStatus(home, { now: fixedNow });
      assert.match(out, /Pacing:\s+15 minutes remaining \(20 minutes gap between prompts\)/);
      assert.doesNotMatch(out, /rate tip/i);
      const json = JSON.parse(await captureFeedbackStatus(home, { now: fixedNow, json: true }));
      assert.equal(json.cadence.minGapMs, 20 * 60_000);
      assert.equal(json.window.lastNudgedAt, fixedNow - 5 * 60_000);
      assert.equal(json.window.minGapRemainingMs, 15 * 60_000);
    });
  });

  it("prints clean help text for `nexus feedback --help` and `nexus help feedback`", async () => {
    await withTempHome("feedback-help", async (home) => {
      const h1 = await runFireconnect(["feedback", "--help"], { HOME: home });
      const h2 = await runFireconnect(["help", "feedback"], { HOME: home });
      assert.equal(h1.code, 0, h1.stderr);
      assert.equal(h2.code, 0, h2.stderr);
      assert.equal(h1.stdout, h2.stdout);
      assert.ok(h1.stdout.includes(FEEDBACK_MODE_SUMMARY));
      assert.ok(h1.stdout.includes(FEEDBACK_CHOICES_SUMMARY), h1.stdout);
      assert.match(h1.stdout, /press 1\/2\/0 on empty prompt or click/);
      assert.match(h1.stdout, /nexus feedback reset/);
      assert.match(h1.stdout, /--cooldown <minutes>/);
      assert.match(h1.stdout, /--cooldown \/ 3 prompt spacing.*default 60, 20 minutes between prompts/);
      assert.match(h1.stdout, /At least --cooldown \/ 3 between prompts \(default 20 minutes at --cooldown 60\)/);
      assert.doesNotMatch(h1.stdout, /cooldown\/3 min/);
      assert.match(h1.stdout, /NEXUS_FEEDBACK_COOLDOWN_MIN/);
      assert.match(h1.stdout, /NEXUS_RATE_REMINDER=0/);
      assert.match(h1.stdout, /shared across surveys, dismissals, and ratings/);
      assert.doesNotMatch(h1.stdout, /Daily \/rate tip|rate tip/i);
      assert.doesNotMatch(h1.stdout, /\n\n\n/);
      assert.doesNotMatch(h1.stdout, /—/);
    });
  });

  it("does not clobber concurrent cooldown or unrelated config updates when running feedback off", async () => {
    await withTempHome("feedback-concurrent-off", async (home) => {
      await writeGlobalConfig(home, {
        feedback: { enabled: true, cooldownMinutes: 60 },
      });

      // Hold the config lock after feedback off has read the initial 60m cooldown,
      // then update cooldown to 45m before releasing so feedback off writes next.
      let releaseLock;
      const lockGate = new Promise((resolve) => {
        releaseLock = resolve;
      });
      let lockHeld;
      const lockAcquired = new Promise((resolve) => {
        lockHeld = resolve;
      });
      const holder = withGlobalConfigLock(home, async () => {
        lockHeld();
        await lockGate;
      });
      await lockAcquired;

      const origLog = console.log;
      console.log = () => {};
      let offPromise;
      try {
        offPromise = runFeedbackCommand({ home, cooldownFromFlag: false }, "off");
        // Give runFeedbackCommand time to finish readGlobalConfig(home) and block on the lock.
        await new Promise((resolve) => setTimeout(resolve, 40));
        // Write cooldownMinutes: 45 directly while holding the lock, then release.
        const cfgPath = path.join(home, ".nexus", "config.json");
        const raw = JSON.parse(await readFile(cfgPath, "utf8"));
        raw.feedback = { enabled: true, cooldownMinutes: 45 };
        await writeFile(cfgPath, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
        releaseLock();
        await Promise.all([holder, offPromise]);
      } finally {
        console.log = origLog;
      }

      let cfg = await readGlobalConfig(home);
      assert.deepEqual(cfg.feedback, { enabled: false, cooldownMinutes: 45 });

      // Cross-process overlapping CLI writes with unrelated config fields stay intact.
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 45 } });
      const [cliRes] = await Promise.all([
        runFireconnect(["feedback", "off"], { HOME: home }),
        writeGlobalConfig(home, { auto: { providers: ["fireworks"] }, ssoAccountId: "acme" }),
        setHarnessState(home, "claude", { enabled: true, provider: "fireworks" }),
      ]);
      assert.equal(cliRes.code, 0, cliRes.stderr);
      cfg = await readGlobalConfig(home);
      assert.deepEqual(cfg.feedback, { enabled: false, cooldownMinutes: 45 });
      assert.deepEqual(cfg.auto.providers, ["fireworks"]);
      assert.equal(cfg.ssoAccountId, "acme");
      assert.equal(cfg.harnesses.claude?.enabled, true);
    });
  });

  it("reports disabled manual /rate in off and status output when NEXUS_RATINGS=0 and preserves default copy otherwise", async () => {
    await withTempHome("feedback-off-ratings-env", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });

      const offDisabled = await runFireconnect(["feedback", "off"], {
        HOME: home,
        NEXUS_RATINGS: "0",
      });
      assert.equal(offDisabled.code, 0, offDisabled.stderr);
      assert.match(offDisabled.stdout, /Feedback mode disabled/);
      assert.match(
        offDisabled.stdout,
        /Rating surveys are off\. Manual \/rate is disabled while NEXUS_RATINGS=0\./,
      );
      assert.doesNotMatch(offDisabled.stdout, /Manual \/rate still works/);

      const statusDisabled = await runFireconnect(["feedback", "status"], {
        HOME: home,
        NEXUS_RATINGS: "0",
      });
      assert.equal(statusDisabled.code, 0, statusDisabled.stderr);
      assert.match(statusDisabled.stdout, /Manual \/rate is disabled while NEXUS_RATINGS=0\./);
      assert.doesNotMatch(statusDisabled.stdout, /Manual \/rate always works/);

      const offUnset = await captureFeedbackCommand(home, "off", { env: { HOME: home } });
      assert.match(offUnset, /Feedback mode is already off/);
      assert.match(
        offUnset,
        /Rating surveys are off\. Manual \/rate still works anytime\./,
      );
      assert.doesNotMatch(offUnset, /Manual \/rate is disabled/);

      const statusUnset = await captureFeedbackStatus(home, { env: { HOME: home } });
      assert.match(statusUnset, /Manual \/rate always works even while feedback mode is off\./);
      assert.doesNotMatch(statusUnset, /Manual \/rate is disabled/);

      const offReminderSilenced = await captureFeedbackCommand(home, "off", {
        env: { HOME: home, NEXUS_RATE_REMINDER: "0" },
      });
      assert.match(
        offReminderSilenced,
        /Rating surveys are off\. Manual \/rate still works anytime\./,
      );
      const statusReminderSilenced = await captureFeedbackStatus(home, {
        env: { HOME: home, NEXUS_RATE_REMINDER: "0" },
      });
      assert.match(statusReminderSilenced, /Manual \/rate always works even while feedback mode is off\./);
    });
  });

  it("prefers the Claude Code settings env key over a different stored credential across status, on, and reset", async () => {
    await withTempHome("feedback-claude-key-precedence", async (home) => {
      const storedKey = "fw_stored_key_111111111111111111";
      const claudeKey = "fw_claude_key_222222222222222222";
      await writeGlobalConfig(home, { apiKey: storedKey });
      await mkdir(path.join(home, ".claude"), { recursive: true });
      await writeFile(
        path.join(home, ".claude", "settings.json"),
        `${JSON.stringify({
          env: { ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${claudeKey}` },
        }, null, 2)}\n`,
        "utf8",
      );

      await loadAccountFeedback(home, storedKey, { policy: { nexusFeedbackMode: "DEFAULT_ON" }, env: {} });
      await loadAccountFeedback(home, claudeKey, { policy: { nexusFeedbackMode: "FORCE_OFF" }, env: {} });

      const env = { HOME: home, NEXUS_TEST: "1" };
      const statusJson = JSON.parse(await captureFeedbackCommand(home, "status", { env, json: true }));
      assert.equal(statusJson.accountPolicy, "FORCE_OFF");
      assert.equal(statusJson.effectiveEnabled, false);
      assert.match(await captureFeedbackStatus(home, { env }), /off \(disabled by account policy\)/);

      const onText = await captureFeedbackCommand(home, "on", { env });
      assert.match(onText, /off \(disabled by account policy\)/);
      const onJson = JSON.parse(await captureFeedbackCommand(home, "on", { env, json: true }));
      assert.equal(onJson.accountPolicy, "FORCE_OFF");
      assert.equal(onJson.effectiveEnabled, false);

      const resetText = await captureFeedbackCommand(home, "reset", { env });
      assert.match(resetText, /off \(disabled by account policy\)/);
      const resetJson = JSON.parse(await captureFeedbackCommand(home, "reset", { env, json: true }));
      assert.equal(resetJson.accountPolicy, "FORCE_OFF");
      assert.equal(resetJson.effectiveEnabled, false);
    });

    await withTempHome("feedback-claude-key-precedence-default-on", async (home) => {
      const storedKey = "fw_stored_key_555555555555555555";
      const claudeKey = "fw_claude_key_666666666666666666";
      await writeGlobalConfig(home, { apiKey: storedKey });
      await mkdir(path.join(home, ".claude"), { recursive: true });
      await writeFile(
        path.join(home, ".claude", "settings.json"),
        `${JSON.stringify({
          env: { ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${claudeKey}` },
        }, null, 2)}\n`,
        "utf8",
      );

      await loadAccountFeedback(home, storedKey, { policy: { nexusFeedbackMode: "FORCE_OFF" }, env: {} });
      await loadAccountFeedback(home, claudeKey, { policy: { nexusFeedbackMode: "DEFAULT_ON" }, env: {} });

      const env = { HOME: home, NEXUS_TEST: "1" };
      const flippedStatus = JSON.parse(await captureFeedbackCommand(home, "status", { env, json: true }));
      assert.equal(flippedStatus.accountPolicy, "DEFAULT_ON");
      assert.equal(flippedStatus.effectiveEnabled, true);
      assert.match(await captureFeedbackStatus(home, { env }), /on \(account default\)/);
      assert.match(await captureFeedbackCommand(home, "reset", { env }), /on \(account default\)/);
    });
  });

  it("reads account policy when the key exists only in Claude Code settings env or Nexus apiKeyHelper", async () => {
    await withTempHome("feedback-claude-env-only", async (home) => {
      const claudeOnlyKey = "fw_claude_only_key_3333333333333";
      await mkdir(path.join(home, ".claude"), { recursive: true });
      await writeFile(
        path.join(home, ".claude", "settings.json"),
        `${JSON.stringify({
          env: { ANTHROPIC_API_KEY: claudeOnlyKey },
        }, null, 2)}\n`,
        "utf8",
      );
      await loadAccountFeedback(home, claudeOnlyKey, { policy: { nexusFeedbackMode: "DEFAULT_ON" }, env: {} });

      const env = { HOME: home, NEXUS_TEST: "1" };
      assert.match(await captureFeedbackStatus(home, { env }), /on \(account default\)/);
      const statusJson = JSON.parse(await captureFeedbackCommand(home, "status", { env, json: true }));
      assert.equal(statusJson.accountPolicy, "DEFAULT_ON");
      assert.equal(statusJson.localEnabled, null);
      assert.equal(statusJson.enabled, true);
      assert.equal(statusJson.effectiveEnabled, true);

      const helperHome = path.join(home, "helper-home");
      const helperKey = "fw_helper_only_key_4444444444444";
      await writeGlobalConfig(helperHome, { apiKey: helperKey });
      await writeFile(
        path.join(home, ".claude", "settings.json"),
        `${JSON.stringify({
          apiKeyHelper: `/example/node /example/nexus-key-export.mjs --home ${helperHome} key export --stored-only`,
        }, null, 2)}\n`,
        "utf8",
      );
      await loadAccountFeedback(home, helperKey, { policy: { nexusFeedbackMode: "DEFAULT_ON" }, env: {} });

      const helperJson = JSON.parse(await captureFeedbackCommand(home, "status", { env, json: true }));
      assert.equal(helperJson.accountPolicy, "DEFAULT_ON");
      assert.equal(helperJson.effectiveEnabled, true);
      assert.match(await captureFeedbackStatus(home, { env }), /on \(account default\)/);
    });
  });
});
