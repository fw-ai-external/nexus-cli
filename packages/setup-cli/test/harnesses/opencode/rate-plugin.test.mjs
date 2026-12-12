import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import * as nodeModule from "node:module";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import {
  disableOpencodeFireworks,
  enableOpencodeFireworks,
  opencodeConfigPath,
  opencodeConfiguredFireworksProviderId,
  opencodeDataDir,
  shouldSnapshotOpencodeConfig,
} from "../../../lib/harnesses/opencode/core.mjs";
import { opencodePluginDir } from "../../../lib/harnesses/opencode/nexus-plugin.mjs";
import {
  activeSessionProviderId,
  opencodeRetryCommand,
  resolveOpencodeRateApiKey,
  resolveOpencodeRateAuth,
  runtimeProviderBaseURLs,
  submitOpencodeRating,
} from "../../../lib/harnesses/opencode/nexus-plugin/rate.mjs";
import {
  opencodeProviderSendsToFireworks,
  opencodeRuntimeProviderEndpoints,
  remapRetiredFireworksProviderId,
} from "../../../lib/harnesses/opencode/nexus-plugin/ultrafast.mjs";
import * as rateCore from "../../../lib/ratings/rate-core.mjs";
import { withTempHomeEnv } from "../../helpers.mjs";

let savedNexusTest;
before(() => {
  savedNexusTest = process.env.NEXUS_TEST;
  process.env.NEXUS_TEST = "1";
});
after(() => {
  if (savedNexusTest === undefined) delete process.env.NEXUS_TEST;
  else process.env.NEXUS_TEST = savedNexusTest;
});

describe("OpenCode native /rate plugin support inside fireworks-nexus", () => {
  it("installs rate.mjs + rate-core.mjs alongside tui.tsx on `opencode on`, wires slash commands, and removes on `off`", async () => {
    await withTempHomeEnv("opencode-rate-install", async (home) => {
      const configPath = opencodeConfigPath(home);
      const dataDir = opencodeDataDir(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, `${JSON.stringify({ theme: "system" }, null, 2)}\n`);

      await enableOpencodeFireworks({
        configPath,
        dataDir,
        apiKey: "fw_opencode_test_key_123",
        modelId: "auto",
        catalogModelIds: ["auto"],
      });
      const dir = opencodePluginDir(configPath);
      assert.equal(existsSync(path.join(dir, "rate-core.mjs")), true);
      assert.equal(existsSync(path.join(dir, "rate.mjs")), true);
      const tuiSource = await readFile(path.join(dir, "tui.tsx"), "utf8");
      assert.match(tuiSource, /slash:\s*\{\s*name:\s*"rate",\s*arguments:\s*true\s*\}/);
      assert.doesNotMatch(tuiSource, /please try \/rate again/, "retry copy directs users to an actionable /rate command");
      assert.match(tuiSource, /please try \/rate good \[reason\] or \/rate bad \[reason\] again/);
      assert.match(tuiSource, /Open a session first, then run \/rate good \[reason\] or \/rate bad \[reason\]\./);
      assert.match(tuiSource, /const providerId = activeSessionProviderId\(/, "tui resolves non-reverted session providerId");
      assert.match(tuiSource, /runtimeBaseURLs:\s*runtimeProviderBaseURLs\(context,\s*providerId\)/, "tui forwards all runtime provider baseURLs to submitOpencodeRating");
      assert.match(tuiSource, /const showRateFeedback = \(message: string, variant: "success" \| "warning" \| "info"\)/, "showRateFeedback accepts explicit toast variant including info");
      assert.match(tuiSource, /context\.ui\.toast\.show\(\{\s*message,\s*variant\s*\}\)/, "showRateFeedback forwards variant to toast.show");

      // RateCommands registers unconditionally outside `<Show when={modules()}>`,
      // while DemoCommand stays behind `modules()` for `/ultrafast-demo`.
      const appSlotMatch = tuiSource.match(/append:\s*"app",[\s\S]*?<ErrorBoundary[^>]*>([\s\S]*?)<\/ErrorBoundary>/);
      assert.ok(appSlotMatch, "app slot exists");
      const appSlotBody = appSlotMatch[1];
      const rateIdx = appSlotBody.indexOf("<RateCommands />");
      const showModulesIdx = appSlotBody.indexOf("<Show when={modules()}>");
      const demoIdx = appSlotBody.indexOf("<DemoCommand />");
      assert.ok(rateIdx >= 0 && showModulesIdx > rateIdx && demoIdx > showModulesIdx, "RateCommands renders outside Show when={modules()}");
      const demoFn = tuiSource.match(/function DemoCommand\(\)\s*\{[\s\S]*?\n  \}/);
      assert.ok(demoFn && !demoFn[0].includes("fireworks.nexus.rate"), "DemoCommand only registers ultrafast-demo");
      const rateFn = tuiSource.match(/function RateCommands\(\)\s*\{[\s\S]*?\n  \}/);
      assert.ok(rateFn && rateFn[0].includes('mode: "global"') && rateFn[0].includes("fireworks.nexus.rate"), "RateCommands registers global rating layer");
      assert.doesNotMatch(rateFn[0], /if\s*\(\s*env\?\.NEXUS_RATINGS\s*===\s*"0"\s*\)\s*return\s+null/, "RateCommands keeps slash interception registered when NEXUS_RATINGS=0");
      assert.match(rateFn[0], /showRateFeedback\("Usage: \/rate good \[reason\] or \/rate bad \[reason\] \(handled locally, \$0 tokens\)\.",\s*"info"\)/, "bare /rate usage hint emits info toast instead of success");
      assert.doesNotMatch(rateFn[0], /showRateFeedback\("Usage: \/rate good \[reason\] or \/rate bad \[reason\] \(handled locally, \$0 tokens\)\.",\s*(?:true|"success")\)/, "bare /rate usage hint must not emit a success toast");
      assert.match(
        rateFn[0],
        /context\?\.keymap\?\.mode\?\.current\?\.\(\)\s*!==\s*"autocomplete"[\s\S]*?mode:\s*"global",\s*enabled:\s*retiredEnabled,[\s\S]*?\["rate-good",\s*"rate-bad"\][\s\S]*?palette:\s*undefined/,
        "retired /rate-good and /rate-bad stay in a global layer disabled only in autocomplete mode and hidden from the command palette",
      );
      assert.match(tuiSource, /if\s*\(\s*env\?\.NEXUS_RATINGS\s*===\s*"0"\s*\)\s*\{\s*showRateFeedback\(/);

      // Import the installed rate.mjs standalone and verify it reads opencode.json via nexus-config.json,
      // even if banner modules (frames.mjs / rewards.mjs) are missing.
      await rm(path.join(dir, "frames.mjs"));
      await rm(path.join(dir, "rewards.mjs"));
      const installed = await import(`${pathToFileURL(path.join(dir, "rate.mjs")).href}?t=${Date.now()}`);
      const calls = [];
      const fetchFn = async (url, init) => {
        calls.push({ url, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
        if (url.endsWith("/verifyApiKey")) {
          return {
            ok: true,
            status: 200,
            headers: { get: (k) => (k.toLowerCase() === "x-fireworks-account-id" ? "example-account" : null) },
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ signals: [{ signal_name: "user_rating" }] }),
        };
      };

      const res = await installed.submitOpencodeRating({
        grade: "good",
        reason: "clean diffs and fast tool calls",
        sessionId: "oc-sess-77",
        pluginDir: dir,
        env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
        fetchFn,
      });
      assert.equal(res.ok, true);
      assert.match(res.message, /Rating recorded/);
      assert.equal(calls.length, 2);
      assert.equal(calls[1].url, "http://127.0.0.1:9999/v1/accounts/example-account/signals:batch");
      assert.equal(calls[1].headers["X-Api-Key"], "fw_opencode_test_key_123");
      assert.equal(calls[1].body.signals[0].session_id, "oc-sess-77");
      assert.equal(calls[1].body.signals[0].grade, "good");
      assert.equal(calls[1].body.signals[0].reason, "clean diffs and fast tool calls");

      const badRes = await installed.submitOpencodeRating({
        grade: "bad",
        reason: "  missed failing check \n",
        sessionId: "oc-sess-77b",
        pluginDir: dir,
        env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
        fetchFn,
      });
      assert.equal(badRes.ok, true);
      assert.equal(calls[3].body.signals[0].grade, "bad");
      assert.equal(calls[3].body.signals[0].reason, "missed failing check");

      await disableOpencodeFireworks({ configPath, dataDir, wasEnabled: true });
      assert.equal(existsSync(dir), false);
    });
  });

  it("prefers the configured OpenCode Fireworks key over a stale FIREWORKS_API_KEY env var", async () => {
    await withTempHomeEnv("opencode-rate-key-precedence", async (home) => {
      const configPath = opencodeConfigPath(home);
      const dataDir = opencodeDataDir(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, `${JSON.stringify({ theme: "system" }, null, 2)}\n`);

      await enableOpencodeFireworks({
        configPath,
        dataDir,
        apiKey: "fw_opencode_configured_key_456",
        modelId: "auto",
        catalogModelIds: ["auto"],
      });
      const dir = opencodePluginDir(configPath);
      const staleEnv = { FIREWORKS_API_KEY: "fw_stale_revoked_env_key_999" };

      assert.equal(
        await resolveOpencodeRateApiKey({ pluginDir: dir, env: staleEnv }),
        "fw_opencode_configured_key_456",
      );
      // Falls back to env only when no configured key is available.
      assert.equal(
        await resolveOpencodeRateApiKey({ pluginDir: "", env: staleEnv }),
        "fw_stale_revoked_env_key_999",
      );

      const authHeaders = [];
      const fetchFn = async (url, init) => {
        authHeaders.push({ url, auth: init.headers.Authorization ?? init.headers["X-Api-Key"] });
        if (url.endsWith("/verifyApiKey")) {
          return {
            ok: true,
            status: 200,
            headers: { get: (k) => (k.toLowerCase() === "x-fireworks-account-id" ? "example-account" : null) },
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ signals: [{ signal_name: "user_rating" }] }),
        };
      };

      const res = await submitOpencodeRating({
        grade: "good",
        sessionId: "oc-sess-precedence",
        pluginDir: dir,
        env: { ...staleEnv, NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
        fetchFn,
        loadRateCore: async () => rateCore,
      });
      assert.equal(res.ok, true);
      assert.deepEqual(authHeaders, [
        { url: "http://127.0.0.1:9999/verifyApiKey", auth: "Bearer fw_opencode_configured_key_456" },
        { url: "http://127.0.0.1:9999/v1/accounts/example-account/signals:batch", auth: "fw_opencode_configured_key_456" },
      ]);
    });
  });

  it("handles reason fallback on 403, missing session id, and NEXUS_RATINGS=0", async () => {
    const calls = [];
    const fetchFn = async (url, init) => {
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ url, body });
      if (url.endsWith("/verifyApiKey")) {
        return {
          ok: true,
          status: 200,
          headers: { get: (k) => (k.toLowerCase() === "x-fireworks-account-id" ? "example-account" : null) },
        };
      }
      if (body?.signals?.[0]?.reason) {
        return { ok: false, status: 403, body: { cancel: async () => {} } };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ signals: [{ signal_name: "user_rating" }] }),
      };
    };

    const res = await submitOpencodeRating({
      args: "bad hallucinated file path",
      sessionId: "oc-sess-88",
      env: { FIREWORKS_API_KEY: "fw_opencode_env_key_123", NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
      fetchFn,
      loadRateCore: async () => rateCore,
    });
    assert.equal(res.ok, true);
    assert.match(res.message, /feedback text is not enabled/);
    assert.equal(calls.length, 3, "verify + initial with reason (403) + grade-only fallback");
    assert.equal(calls[1].body.signals[0].grade, "bad");
    assert.equal(calls[1].body.signals[0].reason, "hallucinated file path");
    assert.equal(calls[2].body.signals[0].grade, "bad");
    assert.equal(calls[2].body.signals[0].reason, undefined);
    assert.equal(Object.hasOwn(calls[2].body.signals[0], "reason"), false);
    assert.equal(calls[2].body.signals[0].session_id, "oc-sess-88");

    const callsBeforeMissing = calls.length;
    const missingSession = await submitOpencodeRating({
      grade: "good",
      sessionId: "",
      env: { FIREWORKS_API_KEY: "fw_opencode_env_key_123", NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
      fetchFn,
      loadRateCore: async () => rateCore,
    });
    assert.equal(missingSession.ok, false);
    assert.match(missingSession.message, /missing session id/i);
    assert.equal(calls.length, callsBeforeMissing, "missing session id makes zero network calls");

    const callsBeforeDisabled = calls.length;
    const disabled = await submitOpencodeRating({
      grade: "good",
      sessionId: "oc-sess-88",
      env: { FIREWORKS_API_KEY: "fw_opencode_env_key_123", NEXUS_RATINGS: "0" },
      fetchFn,
      loadRateCore: async () => rateCore,
    });
    assert.equal(disabled.ok, false);
    assert.match(disabled.message, /disabled/i);
    assert.equal(calls.length, callsBeforeDisabled, "NEXUS_RATINGS=0 makes zero network calls");
  });

  it("handles cold-cache offline /verifyApiKey failures without calling signals:batch and suggests /rate good or /rate bad", async () => {
    for (const mode of ["network-error", "http-500"]) {
      const calls = [];
      const cache = {};
      const fetchFn = async (url) => {
        calls.push(url);
        if (mode === "network-error") {
          throw new TypeError("fetch failed");
        }
        return { ok: false, status: 500, body: { cancel: async () => {} } };
      };

      const res = await submitOpencodeRating({
        grade: "good",
        sessionId: "oc-sess-offline",
        env: { FIREWORKS_API_KEY: "fw_opencode_env_key_123", NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
        fetchFn,
        cache,
        loadRateCore: async () => rateCore,
      });
      assert.equal(res.ok, false, mode);
      assert.equal(
        res.message,
        "Could not verify your Fireworks account right now — please try /rate good or /rate bad again.",
        mode,
      );
      assert.deepEqual(calls, ["http://127.0.0.1:9999/verifyApiKey"], `${mode}: signals:batch not called`);
      assert.equal(cache.accountId, undefined, `${mode}: cache stays cold`);
    }

    // Missing or broken rate-core.mjs advises re-running `nexus opencode on`,
    // while runtime send errors and 429/500 retries direct users to an actionable /rate command.
    const loadFailed = await submitOpencodeRating({
      grade: "bad",
      sessionId: "oc-sess-loader",
      env: { FIREWORKS_API_KEY: "fw_opencode_env_key_123" },
      loadRateCore: async () => { throw new Error("missing rate-core"); },
    });
    assert.equal(loadFailed.ok, false);
    assert.equal(
      loadFailed.message,
      "Could not load the rating module — re-run `nexus opencode on`.",
    );

    const brokenExport = await submitOpencodeRating({
      grade: "bad",
      sessionId: "oc-sess-broken-export",
      env: { FIREWORKS_API_KEY: "fw_opencode_env_key_123" },
      loadRateCore: async () => ({}),
    });
    assert.equal(brokenExport.ok, false);
    assert.equal(
      brokenExport.message,
      "Could not load the rating module — re-run `nexus opencode on`.",
    );

    const runtimeThrow = await submitOpencodeRating({
      grade: "bad",
      sessionId: "oc-sess-runtime-throw",
      env: { FIREWORKS_API_KEY: "fw_opencode_env_key_123" },
      loadRateCore: async () => ({ rateSession: async () => { throw new Error("transient failure"); } }),
    });
    assert.equal(runtimeThrow.ok, false);
    assert.equal(
      runtimeThrow.message,
      "Could not send rating right now — please try /rate good or /rate bad again.",
    );

    const rateLimited = await submitOpencodeRating({
      grade: "good",
      sessionId: "oc-sess-429",
      env: { FIREWORKS_API_KEY: "fw_opencode_env_key_123", NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
      fetchFn: async (url) => {
        if (url.endsWith("/verifyApiKey")) {
          return {
            ok: true,
            status: 200,
            headers: { get: (k) => (k.toLowerCase() === "x-fireworks-account-id" ? "example-account" : null) },
          };
        }
        return { ok: false, status: 429, body: { cancel: async () => {} } };
      },
      loadRateCore: async () => rateCore,
    });
    assert.equal(rateLimited.ok, false);
    assert.equal(
      rateLimited.message,
      "Rate limited while sending rating — please try /rate good or /rate bad again shortly.",
    );
  });

  it("bounds streaming rating responses at MAX_SIGNALS_RESPONSE_BYTES and cancels oversized streams early", async () => {
    // 1. Streaming response exceeding MAX_SIGNALS_RESPONSE_BYTES cancels reader before draining.
    let reads = 0;
    let streamCancelled = false;
    const chunk = new Uint8Array(32 * 1024).fill(0x20);
    const fetchStreamingHuge = async (url) => {
      if (url.endsWith("/verifyApiKey")) {
        return {
          ok: true,
          status: 200,
          headers: { get: (k) => (k.toLowerCase() === "x-fireworks-account-id" ? "example-account" : null) },
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: async () => {
              reads += 1;
              if (reads <= 10) return { done: false, value: chunk };
              return { done: true, value: undefined };
            },
            cancel: async () => {
              streamCancelled = true;
            },
          }),
        },
        text: async () => {
          throw new Error("should not call response.text() when body.getReader is available");
        },
      };
    };

    const streamed = await submitOpencodeRating({
      grade: "bad",
      reason: "slow response",
      sessionId: "oc-sess-huge-stream",
      env: { FIREWORKS_API_KEY: "fw_opencode_env_key_123", NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
      fetchFn: fetchStreamingHuge,
      loadRateCore: async () => rateCore,
    });
    assert.equal(streamed.ok, true);
    assert.equal(streamed.message, "✓ Rating recorded ($0 tokens).");
    assert.equal(streamCancelled, true, "oversized stream cancelled");
    assert.equal(reads, 3, "stopped at 3rd 32 KiB chunk (>64 KiB) without reading all 10 chunks");

    // 2. Oversized Content-Length header cancels body immediately without reading any chunk.
    let headerReads = 0;
    let headerCancelled = false;
    const fetchOversizedHeader = async (url) => {
      if (url.endsWith("/verifyApiKey")) {
        return {
          ok: true,
          status: 200,
          headers: { get: (k) => (k.toLowerCase() === "x-fireworks-account-id" ? "example-account" : null) },
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === "content-length" ? String(rateCore.MAX_SIGNALS_RESPONSE_BYTES + 1) : null) },
        body: {
          cancel: async () => { headerCancelled = true; },
          getReader: () => ({
            read: async () => {
              headerReads += 1;
              return { done: true, value: undefined };
            },
            cancel: async () => { headerCancelled = true; },
          }),
        },
      };
    };

    const byHeader = await submitOpencodeRating({
      grade: "good",
      sessionId: "oc-sess-huge-cl",
      env: { FIREWORKS_API_KEY: "fw_opencode_env_key_123", NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
      fetchFn: fetchOversizedHeader,
      loadRateCore: async () => rateCore,
    });
    assert.equal(byHeader.ok, true);
    assert.equal(headerCancelled, true, "body cancelled on oversized Content-Length");
    assert.equal(headerReads, 0, "no chunk read when Content-Length exceeds limit");
  });

  it("rejects non-API Fireworks subdomains without sending credentials", async () => {
    for (const badUrl of [
      "https://docs.fireworks.ai",
      "https://fireworks.ai",
      "https://app.fireworks.ai",
      "https://evil-api.fireworks.ai",
    ]) {
      assert.equal(rateCore.normalizeSignalsGatewayUrl(badUrl), "", badUrl);
      let fetchCalls = 0;
      const res = await submitOpencodeRating({
        grade: "good",
        sessionId: "oc-sess-host-check",
        env: { FIREWORKS_API_KEY: "fw_opencode_secret_key", NEXUS_GATEWAY_URL: badUrl },
        fetchFn: async () => {
          fetchCalls += 1;
          throw new Error("must not send credentials to non-gateway host");
        },
        loadRateCore: async () => rateCore,
      });
      assert.equal(res.ok, false, badUrl);
      assert.match(res.message, /invalid Fireworks gateway URL/i, badUrl);
      assert.equal(fetchCalls, 0, `${badUrl}: zero network calls`);
    }

    assert.equal(rateCore.normalizeSignalsGatewayUrl("https://api.fireworks.ai"), "https://api.fireworks.ai");
    assert.equal(rateCore.normalizeSignalsGatewayUrl("https://us.api.fireworks.ai"), "https://us.api.fireworks.ai");
  });

  it("tailors retry guidance to preserve feedback text when a reason was supplied", async () => {
    assert.equal(opencodeRetryCommand({ grade: "good" }), "/rate good or /rate bad");
    assert.equal(opencodeRetryCommand({ grade: "bad" }), "/rate good or /rate bad");
    assert.equal(opencodeRetryCommand({ args: "bad" }), "/rate good or /rate bad");
    assert.equal(opencodeRetryCommand({ args: "bad   " }), "/rate good or /rate bad");
    assert.equal(opencodeRetryCommand({ args: "good concise fix" }), "/rate good <reason> or /rate bad <reason>");
    assert.equal(opencodeRetryCommand({ args: "bad ignored my instructions" }), "/rate good <reason> or /rate bad <reason>");
    assert.equal(opencodeRetryCommand({ grade: "bad", reason: "slow response" }), "/rate good <reason> or /rate bad <reason>");
    assert.equal(opencodeRetryCommand({ grade: "bad", reason: "   " }), "/rate good or /rate bad");
    assert.equal(
      opencodeRetryCommand({ grade: "bad", reason: "\x00\x07\x1f", sanitize: rateCore.sanitizeRateText }),
      "/rate good or /rate bad",
    );
    assert.equal(
      opencodeRetryCommand({ args: "bad \x00\x07\x1f", sanitize: rateCore.sanitizeRateText }),
      "/rate good or /rate bad",
    );
    assert.equal(
      opencodeRetryCommand({ args: "bad \x00slow", sanitize: rateCore.sanitizeRateText }),
      "/rate good <reason> or /rate bad <reason>",
    );
    assert.equal(opencodeRetryCommand({}), "/rate good or /rate bad");
    assert.equal(opencodeRetryCommand({ args: "unknown" }), "/rate good or /rate bad");
    assert.equal(opencodeRetryCommand({ grade: "invalid", args: "good fallback" }), "/rate good or /rate bad");

    const fetch429 = async (url) => {
      if (url.endsWith("/verifyApiKey")) {
        return {
          ok: true,
          status: 200,
          headers: { get: (k) => (k.toLowerCase() === "x-fireworks-account-id" ? "example-account" : null) },
        };
      }
      return { ok: false, status: 429, body: { cancel: async () => {} } };
    };

    const controlOnlyReason = await submitOpencodeRating({
      grade: "bad",
      reason: "\x00\x07\x1f",
      sessionId: "oc-sess-429-control-only",
      env: { FIREWORKS_API_KEY: "fw_opencode_env_key_123", NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
      fetchFn: fetch429,
      loadRateCore: async () => rateCore,
    });
    assert.equal(controlOnlyReason.ok, false);
    assert.equal(
      controlOnlyReason.message,
      "Rate limited while sending rating — please try /rate good or /rate bad again shortly.",
    );

    const rateLimitedWithArgs = await submitOpencodeRating({
      args: "bad ignored my instructions",
      sessionId: "oc-sess-429-reason",
      env: { FIREWORKS_API_KEY: "fw_opencode_env_key_123", NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
      fetchFn: fetch429,
      loadRateCore: async () => rateCore,
    });
    assert.equal(rateLimitedWithArgs.ok, false);
    assert.equal(
      rateLimitedWithArgs.message,
      "Rate limited while sending rating — please try /rate good <reason> or /rate bad <reason> again shortly.",
    );

    const verifyFailedWithReason = await submitOpencodeRating({
      grade: "bad",
      reason: "hallucinated path",
      sessionId: "oc-sess-verify-reason",
      env: { FIREWORKS_API_KEY: "fw_opencode_env_key_123", NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
      fetchFn: async () => { throw new TypeError("fetch failed"); },
      loadRateCore: async () => rateCore,
    });
    assert.equal(verifyFailedWithReason.ok, false);
    assert.equal(
      verifyFailedWithReason.message,
      "Could not verify your Fireworks account right now — please try /rate good <reason> or /rate bad <reason> again.",
    );

    const runtimeFailedWithArgs = await submitOpencodeRating({
      args: "good concise fix",
      sessionId: "oc-sess-runtime-reason",
      env: { FIREWORKS_API_KEY: "fw_opencode_env_key_123" },
      loadRateCore: async () => ({
        rateSession: async () => { throw new Error("unexpected runtime error"); },
      }),
    });
    assert.equal(runtimeFailedWithArgs.ok, false);
    assert.equal(
      runtimeFailedWithArgs.message,
      "Could not send rating right now — please try /rate good <reason> or /rate bad <reason> again.",
    );

    const runtimeFailedUnknownGrade = await submitOpencodeRating({
      args: "invalid",
      sessionId: "oc-sess-runtime-fallback",
      env: { FIREWORKS_API_KEY: "fw_opencode_env_key_123" },
      loadRateCore: async () => ({
        rateSession: async () => { throw new Error("unexpected runtime error"); },
      }),
    });
    assert.equal(runtimeFailedUnknownGrade.ok, false);
    assert.equal(
      runtimeFailedUnknownGrade.message,
      "Could not send rating right now — please try /rate good or /rate bad again.",
    );
  });

  it("refuses cross-account routing for native Fireworks or non-Nexus sessions and honors selected owned provider", async () => {
    const pluginDir = "/example/opencode/plugins/fireworks-nexus";
    const configReader = (configObj) => async (file) => (
      path.basename(file) === "nexus-config.json"
        ? JSON.stringify({ configFile: "opencode.json" })
        : JSON.stringify(configObj)
    );

    // 1. Native unattributed fireworks-ai selected in opencode.json alongside nexus-fireworks:
    // must NOT route session ID / feedback to the Nexus account key or env key.
    const nativeSelectedConfig = {
      model: "fireworks-ai/auto",
      providers: {
        "fireworks-ai": { settings: { apiKey: "fw_native_account_b" } },
        "nexus-fireworks": { settings: { apiKey: "fw_nexus_account_a" } },
      },
    };
    const nativeAuth = await resolveOpencodeRateAuth({
      pluginDir,
      env: { FIREWORKS_API_KEY: "fw_env_fallback_key" },
      read: configReader(nativeSelectedConfig),
    });
    assert.deepEqual(nativeAuth, {
      apiKey: "",
      providerMismatch: true,
      unsupportedEndpoint: false,
      invalidConfig: false,
      gatewayUrl: "",
    });

    let networkCalls = 0;
    const nativeRes = await submitOpencodeRating({
      args: "bad wrong account test",
      sessionId: "oc-sess-native-b",
      pluginDir,
      env: { FIREWORKS_API_KEY: "fw_env_fallback_key", NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
      read: configReader(nativeSelectedConfig),
      fetchFn: async () => {
        networkCalls += 1;
        throw new Error("must not send native Fireworks session rating to Nexus account");
      },
      loadRateCore: async () => rateCore,
    });
    assert.equal(nativeRes.ok, false);
    assert.match(nativeRes.message, /not using Fireworks Nexus/i);
    assert.equal(networkCalls, 0);

    // 2. Runtime TUI session on native fireworks-ai or anthropic while opencode.json defaults to nexus-fireworks:
    const nexusDefaultConfig = {
      model: "nexus-fireworks/auto",
      providers: {
        "fireworks-ai": { settings: { apiKey: "fw_native_account_b" } },
        "nexus-fireworks": { settings: { apiKey: "fw_nexus_account_a" } },
      },
    };
    for (const nonNexusProvider of ["fireworks-ai", "anthropic"]) {
      const res = await submitOpencodeRating({
        grade: "bad",
        reason: "do not leak to nexus account",
        sessionId: "oc-sess-tui-override",
        providerId: nonNexusProvider,
        pluginDir,
        env: { FIREWORKS_API_KEY: "fw_env_fallback_key", NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
        read: configReader(nexusDefaultConfig),
        fetchFn: async () => {
          networkCalls += 1;
          throw new Error("must not send non-Nexus session rating");
        },
        loadRateCore: async () => rateCore,
      });
      assert.equal(res.ok, false, nonNexusProvider);
      assert.match(res.message, /not using Fireworks Nexus/i, nonNexusProvider);
    }
    assert.equal(networkCalls, 0);

    // 3. No config dir + explicit non-Nexus providerId fails closed instead of using FIREWORKS_API_KEY.
    const noConfigMismatch = await submitOpencodeRating({
      grade: "bad",
      sessionId: "oc-sess-no-config-native",
      providerId: "fireworks-ai",
      pluginDir: "",
      env: { FIREWORKS_API_KEY: "fw_env_fallback_key", NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
      fetchFn: async () => {
        networkCalls += 1;
        throw new Error("must not send with unverified provider");
      },
      loadRateCore: async () => rateCore,
    });
    assert.equal(noConfigMismatch.ok, false);
    assert.match(noConfigMismatch.message, /not using Fireworks Nexus/i);
    assert.equal(networkCalls, 0);

    // 4. Selected Nexus-attributed legacy fireworks-ai provider uses its own key instead of nexus-fireworks.
    const attributedLegacyConfig = {
      model: "fireworks-ai/auto",
      providers: {
        "fireworks-ai": {
          headers: { "HTTP-Referer": "nexus/v1.0.0" },
          settings: { apiKey: "fw_owned_legacy_account_b" },
        },
        "nexus-fireworks": { settings: { apiKey: "fw_nexus_account_a" } },
      },
    };
    assert.equal(
      await resolveOpencodeRateApiKey({ pluginDir, env: {}, read: configReader(attributedLegacyConfig) }),
      "fw_owned_legacy_account_b",
    );

    const sentKeys = [];
    const attributedRes = await submitOpencodeRating({
      grade: "good",
      sessionId: "oc-sess-owned-legacy",
      pluginDir,
      env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
      read: configReader(attributedLegacyConfig),
      fetchFn: async (url, init) => {
        sentKeys.push(init.headers.Authorization ?? init.headers["X-Api-Key"]);
        if (url.endsWith("/verifyApiKey")) {
          return {
            ok: true,
            status: 200,
            headers: { get: (k) => (k.toLowerCase() === "x-fireworks-account-id" ? "example-account-b" : null) },
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ signals: [{ signal_name: "user_rating" }] }),
        };
      },
      loadRateCore: async () => rateCore,
    });
    assert.equal(attributedRes.ok, true);
    assert.deepEqual(sentKeys, ["Bearer fw_owned_legacy_account_b", "fw_owned_legacy_account_b"]);

    // 5. Explicit TUI providerId "nexus-fireworks" succeeds even if opencode.json defaults to native fireworks-ai.
    assert.equal(
      await resolveOpencodeRateApiKey({
        pluginDir,
        providerId: "nexus-fireworks",
        env: {},
        read: configReader(nativeSelectedConfig),
      }),
      "fw_nexus_account_a",
    );

    // 6. Proxy-only routes and conflicting legacy URLs without runtime context report unsupportedEndpoint (not missing key) with zero network calls.
    const conflictingLegacyApiProxy = {
      model: "fireworks-ai/auto",
      provider: {
        "fireworks-ai": {
          api: "https://example-proxy.example.com/v1",
          options: {
            apiKey: "fw_owned_legacy_account_b",
            baseURL: "https://api.fireworks.ai/inference/v1",
            headers: { "HTTP-Referer": "nexus/v1.0.0" },
          },
        },
      },
    };
    const conflictingLegacyBaseUrlProxy = {
      model: "fireworks-ai/auto",
      provider: {
        "fireworks-ai": {
          api: "https://api.fireworks.ai/inference/v1",
          options: {
            apiKey: "fw_owned_legacy_account_b",
            baseURL: "https://example-proxy.example.com/v1",
            headers: { "HTTP-Referer": "nexus/v1.0.0" },
          },
        },
      },
    };
    for (const proxiedConfig of [
      {
        model: "nexus-fireworks/auto",
        providers: {
          "nexus-fireworks": {
            settings: {
              apiKey: "fw_nexus_account_a",
              baseURL: "https://example-proxy.example.com",
            },
          },
        },
      },
      {
        model: "fireworks-ai/auto",
        provider: {
          "fireworks-ai": {
            api: "https://example-proxy.example.com/v1",
            options: {
              apiKey: "fw_owned_legacy_account_b",
              headers: { "HTTP-Referer": "nexus/v1.0.0" },
            },
          },
        },
      },
      conflictingLegacyApiProxy,
      conflictingLegacyBaseUrlProxy,
    ]) {
      const auth = await resolveOpencodeRateAuth({
        pluginDir,
        env: {},
        read: configReader(proxiedConfig),
      });
      assert.deepEqual(auth, {
        apiKey: "",
        providerMismatch: false,
        unsupportedEndpoint: true,
        invalidConfig: false,
        gatewayUrl: "",
      });
      const res = await submitOpencodeRating({
        grade: "good",
        sessionId: "oc-sess-proxied",
        pluginDir,
        env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
        read: configReader(proxiedConfig),
        fetchFn: async () => {
          networkCalls += 1;
          throw new Error("must not send credentials when provider endpoint is non-Fireworks");
        },
        loadRateCore: async () => rateCore,
      });
      assert.equal(res.ok, false);
      assert.match(res.message, /not the Fireworks gateway/i);
      assert.doesNotMatch(res.message, /nexus login/i);
    }
    assert.equal(networkCalls, 0);

    // 6b. When OpenCode reports a single resolved runtime endpoint, conflicting legacy URLs follow it;
    // when a runtime provider object exposes multiple non-empty endpoint fields (e.g. v1 both `api` and
    // `options.baseURL`, or `settings.baseURL` + `api`) and any endpoint is non-Fireworks or they disagree,
    // runtime extraction and opencodeProviderSendsToFireworks fail closed (`unsupportedEndpoint: true`).
    for (const cfg of [conflictingLegacyApiProxy, conflictingLegacyBaseUrlProxy]) {
      const fireworksRuntime = await resolveOpencodeRateAuth({
        pluginDir,
        runtimeBaseURL: "https://api.fireworks.ai/inference/v1",
        env: {},
        read: configReader(cfg),
      });
      assert.deepEqual(fireworksRuntime, {
        apiKey: "fw_owned_legacy_account_b",
        providerMismatch: false,
        unsupportedEndpoint: false,
        invalidConfig: false,
        gatewayUrl: "https://api.fireworks.ai",
      });
      const proxyRuntime = await resolveOpencodeRateAuth({
        pluginDir,
        runtimeBaseURL: "https://example-proxy.example.com/v1",
        env: {},
        read: configReader(cfg),
      });
      assert.deepEqual(proxyRuntime, {
        apiKey: "",
        providerMismatch: false,
        unsupportedEndpoint: true,
        invalidConfig: false,
        gatewayUrl: "",
      });
    }

    // 6c. Runtime extraction from OpenCode TUI context collects every exposed endpoint field and fails closed
    // whenever a v1/hybrid provider exposes both `options.baseURL` and `api` (or `settings.baseURL`) that are
    // non-Fireworks or disagree.
    const runtimeConflictProviders = [
      {
        label: "v1 options.baseURL=fireworks + api=proxy",
        provider: {
          id: "fireworks-ai",
          api: "https://example-proxy.example.com/v1",
          options: { baseURL: "https://api.fireworks.ai/inference/v1" },
        },
        expectedUrls: ["https://api.fireworks.ai/inference/v1", "https://example-proxy.example.com/v1"],
      },
      {
        label: "v1 options.baseURL=proxy + api=fireworks",
        provider: {
          id: "fireworks-ai",
          api: "https://api.fireworks.ai/inference/v1",
          options: { baseURL: "https://example-proxy.example.com/v1" },
        },
        expectedUrls: ["https://example-proxy.example.com/v1", "https://api.fireworks.ai/inference/v1"],
      },
      {
        label: "v1 disagreeing Fireworks endpoints (api=us + options.baseURL=global)",
        provider: {
          id: "fireworks-ai",
          api: "https://us.api.fireworks.ai/inference/v1",
          options: { baseURL: "https://api.fireworks.ai/inference/v1" },
        },
        expectedUrls: ["https://api.fireworks.ai/inference/v1", "https://us.api.fireworks.ai/inference/v1"],
      },
      {
        label: "v2 settings.baseURL=fireworks + api=proxy",
        provider: {
          id: "fireworks-ai",
          settings: { baseURL: "https://api.fireworks.ai/inference/v1" },
          api: "https://example-proxy.example.com/v1",
        },
        expectedUrls: ["https://api.fireworks.ai/inference/v1", "https://example-proxy.example.com/v1"],
      },
      {
        label: "whitespace options.baseURL + proxy api",
        provider: {
          id: "fireworks-ai",
          options: { baseURL: "   " },
          api: "https://example-proxy.example.com/v1",
        },
        expectedUrls: ["https://example-proxy.example.com/v1"],
      },
    ];
    for (const { label, provider, expectedUrls } of runtimeConflictProviders) {
      assert.deepEqual(opencodeRuntimeProviderEndpoints(provider), expectedUrls, label);
      const ctxFromGet = { data: { provider: { get: (id) => (id === "fireworks-ai" ? provider : undefined) } } };
      const urls = runtimeProviderBaseURLs(ctxFromGet, "fireworks-ai");
      assert.deepEqual(urls, expectedUrls, `${label}: context.data.provider.get`);
      assert.equal(opencodeProviderSendsToFireworks(conflictingLegacyApiProxy, "fireworks-ai", { runtimeBaseURLs: urls }), false, label);

      const auth = await resolveOpencodeRateAuth({
        pluginDir,
        providerId: "fireworks-ai",
        runtimeBaseURLs: urls,
        env: {},
        read: configReader(conflictingLegacyApiProxy),
      });
      assert.deepEqual(auth, {
        apiKey: "",
        providerMismatch: false,
        unsupportedEndpoint: true,
        invalidConfig: false,
        gatewayUrl: "",
      }, label);

      const res = await submitOpencodeRating({
        grade: "good",
        sessionId: "oc-sess-runtime-conflict",
        providerId: "fireworks-ai",
        runtimeBaseURLs: urls,
        pluginDir,
        env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
        read: configReader(conflictingLegacyApiProxy),
        fetchFn: async () => {
          networkCalls += 1;
          throw new Error("must not send credentials when runtime provider endpoints conflict or are non-Fireworks");
        },
        loadRateCore: async () => rateCore,
      });
      assert.equal(res.ok, false, label);
      assert.match(res.message, /not the Fireworks gateway/i, label);
    }
    assert.equal(networkCalls, 0);

    // Matching Fireworks endpoints across `api` and `options.baseURL` (ignoring trailing slash / host case) succeed.
    const matchingRuntimeCtx = {
      data: {
        provider: {
          get: () => { throw new Error("get unsupported"); },
          list: () => [{
            id: "fireworks-ai",
            api: "https://API.FIREWORKS.AI/inference/v1/",
            options: { baseURL: "https://api.fireworks.ai/inference/v1" },
          }],
        },
      },
    };
    const matchingUrls = runtimeProviderBaseURLs(matchingRuntimeCtx, "fireworks-ai");
    assert.deepEqual(matchingUrls, [
      "https://api.fireworks.ai/inference/v1",
      "https://API.FIREWORKS.AI/inference/v1/",
    ]);
    assert.deepEqual(
      await resolveOpencodeRateAuth({
        pluginDir,
        providerId: "fireworks-ai",
        runtimeBaseURLs: matchingUrls,
        env: {},
        read: configReader(conflictingLegacyApiProxy),
      }),
      {
        apiKey: "fw_owned_legacy_account_b",
        providerMismatch: false,
        unsupportedEndpoint: false,
        invalidConfig: false,
        gatewayUrl: "https://api.fireworks.ai",
      },
    );

    // Config fallback in runtimeProviderBaseURLs respects v2 `providers` precedence over v1 `provider`.
    const v2OverridesV1Ctx = {
      data: {
        config: {
          get: () => ({
            providers: { "nexus-fireworks": { settings: { apiKey: "fw_v2" } } },
            provider: { "nexus-fireworks": { api: "https://example-proxy.example.com/v1" } },
          }),
        },
      },
    };
    assert.deepEqual(runtimeProviderBaseURLs(v2OverridesV1Ctx, "nexus-fireworks"), []);
    const v1OnlyConfigCtx = {
      data: {
        config: {
          get: () => ({
            provider: {
              "fireworks-ai": {
                api: "https://example-proxy.example.com/v1",
                options: { baseURL: "https://api.fireworks.ai/inference/v1" },
              },
            },
          }),
        },
      },
    };
    assert.deepEqual(runtimeProviderBaseURLs(v1OnlyConfigCtx, "fireworks-ai"), [
      "https://api.fireworks.ai/inference/v1",
      "https://example-proxy.example.com/v1",
    ]);

    // 7. Retired `fireworks/auto` model ID maps to attributed `fireworks-ai` in both v1 `provider` and v2 `providers`,
    // consistently between rate.mjs and core.mjs.
    const remappedV1Config = {
      model: "fireworks/auto",
      provider: {
        "fireworks-ai": {
          options: {
            apiKey: "fw_remapped_legacy_key",
            headers: { "HTTP-Referer": "nexus/v1.0.0" },
          },
        },
      },
    };
    assert.equal(opencodeConfiguredFireworksProviderId(remappedV1Config), "fireworks-ai");
    assert.equal(
      await resolveOpencodeRateApiKey({ pluginDir, env: {}, read: configReader(remappedV1Config) }),
      "fw_remapped_legacy_key",
    );

    const remappedV2Config = {
      model: "fireworks/auto",
      providers: {
        "fireworks-ai": {
          headers: { "HTTP-Referer": "nexus/v1.0.0" },
          settings: { apiKey: "fw_test_v2_key" },
        },
      },
    };
    assert.equal(opencodeConfiguredFireworksProviderId(remappedV2Config), "fireworks-ai");
    assert.equal(
      await resolveOpencodeRateApiKey({ pluginDir, env: {}, read: configReader(remappedV2Config) }),
      "fw_test_v2_key",
    );

    // When a v2 `providers.fireworks` entry exists beside an attributed v1 `provider["fireworks-ai"]`,
    // `fireworks/auto` must NOT remap to `fireworks-ai`: snapshot sees user's `fireworks` and auth reports mismatch.
    const mixedRetiredV2Config = {
      model: "fireworks/auto",
      provider: {
        "fireworks-ai": {
          options: {
            apiKey: "fw_test_key_000000000010",
            headers: { "HTTP-Referer": "nexus/v1.0.0" },
          },
        },
      },
      providers: {
        fireworks: {
          settings: { apiKey: "fw_test_key_000000000011" },
        },
      },
    };
    assert.equal(remapRetiredFireworksProviderId(mixedRetiredV2Config, "fireworks"), "fireworks");
    assert.equal(opencodeConfiguredFireworksProviderId(mixedRetiredV2Config), "fireworks");
    assert.equal(
      shouldSnapshotOpencodeConfig({ config: mixedRetiredV2Config, hasBackup: false, wasGloballyEnabled: false }),
      true,
      "config with user v2 providers.fireworks beside attributed v1 fireworks-ai must be snapshotted",
    );
    assert.deepEqual(
      await resolveOpencodeRateAuth({ pluginDir, env: {}, read: configReader(mixedRetiredV2Config) }),
      {
        apiKey: "",
        providerMismatch: true,
        unsupportedEndpoint: false,
        invalidConfig: false,
        gatewayUrl: "",
      },
    );

    // 8. Revert boundary excludes undone turns from active session provider resolution.
    assert.equal(
      activeSessionProviderId({
        messages: [
          { id: "m1", type: "assistant", model: { providerID: "nexus-fireworks", modelID: "auto" } },
          { id: "m2", type: "user" },
          { id: "m3", type: "assistant", model: { providerID: "fireworks-ai", modelID: "llama-3" } },
        ],
        revertMessageId: "m2",
        currentProviderId: "nexus-fireworks",
      }),
      "nexus-fireworks",
    );
    assert.equal(
      activeSessionProviderId({
        messages: [
          { id: "m1", type: "user" },
          { id: "m2", type: "assistant", model: { providerID: "fireworks-ai", modelID: "llama-3" } },
        ],
        revertMessageId: "m1",
        currentProviderId: "nexus-fireworks",
      }),
      "nexus-fireworks",
    );
    assert.equal(
      activeSessionProviderId({
        messages: [
          { id: "m3", type: "assistant", model: { providerID: "nexus-fireworks", modelID: "auto" } },
        ],
        revertMessageId: "missing-boundary",
        currentProviderId: "fireworks-ai",
      }),
      "fireworks-ai",
    );
    assert.equal(
      activeSessionProviderId({
        messages: [
          { id: "m3", type: "assistant", model: { providerID: "nexus-fireworks", modelID: "auto" } },
        ],
        revertMessageId: "missing-boundary",
        currentProviderId: "",
      }),
      "",
    );

    // 9. Role-based assistant turns and model-switched events respect revert boundaries and assistant precedence.
    assert.equal(
      activeSessionProviderId({
        messages: [
          { id: "m1", role: "assistant", model: { providerID: "nexus-fireworks", modelID: "auto" } },
          { id: "m2", role: "user" },
          { id: "m3", role: "assistant", providerID: "anthropic" },
        ],
        revertMessageId: "m2",
        currentProviderId: "openai",
      }),
      "nexus-fireworks",
    );
    assert.equal(
      activeSessionProviderId({
        messages: [
          { id: "m1", role: "assistant", providerID: "fireworks-ai" },
        ],
        currentProviderId: "openai",
      }),
      "fireworks-ai",
    );
    assert.equal(
      activeSessionProviderId({
        messages: [
          { id: "m1", type: "model-switched", model: { providerID: "nexus-fireworks" } },
          { id: "m2", type: "user" },
          { id: "m3", type: "model-switched", providerID: "anthropic" },
        ],
        revertMessageId: "m2",
        currentProviderId: "openai",
      }),
      "nexus-fireworks",
      "uses active model-switched event above revert boundary when no assistant turn exists",
    );
    assert.equal(
      activeSessionProviderId({
        messages: [
          { id: "m1", type: "user" },
          { id: "m2", type: "model-switched", model: { providerID: "nexus-fireworks" } },
        ],
        revertMessageId: "m1",
        currentProviderId: "openai",
      }),
      "openai",
      "ignores model-switched event at or after revert boundary and falls back to currentProviderId",
    );
    assert.equal(
      activeSessionProviderId({
        messages: [
          { id: "m1", role: "assistant", model: { providerID: "nexus-fireworks" } },
          { id: "m2", type: "model-switched", model: { providerID: "anthropic" } },
        ],
        currentProviderId: "openai",
      }),
      "nexus-fireworks",
      "active assistant turn takes precedence over a later model-switched event",
    );
  });

  it("routes regional OpenCode accounts to their regional Fireworks gateway and supports explicit gatewayUrl overrides", async () => {
    const pluginDir = "/example/opencode/plugins/fireworks-nexus";
    const regionalConfig = {
      model: "nexus-fireworks/auto",
      provider: {
        "nexus-fireworks": {
          options: {
            apiKey: "fw_us_residency_key_123",
            baseURL: "https://us.api.fireworks.ai/inference/v1",
          },
        },
      },
    };
    const read = async (file) => (
      path.basename(file) === "nexus-config.json"
        ? JSON.stringify({ configFile: "opencode.json" })
        : JSON.stringify(regionalConfig)
    );

    const urls = [];
    const fetchFn = async (url) => {
      urls.push(url);
      if (url.endsWith("/verifyApiKey")) {
        return {
          ok: true,
          status: 200,
          headers: { get: (k) => (k.toLowerCase() === "x-fireworks-account-id" ? "us-account" : null) },
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ signals: [{ signal_name: "user_rating" }] }),
      };
    };

    const res = await submitOpencodeRating({
      grade: "good",
      sessionId: "oc-sess-us-region",
      pluginDir,
      env: {},
      read,
      fetchFn,
      loadRateCore: async () => rateCore,
    });
    assert.equal(res.ok, true);
    assert.deepEqual(urls, [
      "https://us.api.fireworks.ai/verifyApiKey",
      "https://us.api.fireworks.ai/v1/accounts/us-account/signals:batch",
    ]);

    // Runtime regional endpoint overrides global config endpoint too.
    urls.length = 0;
    const runtimeRes = await submitOpencodeRating({
      grade: "bad",
      sessionId: "oc-sess-runtime-us",
      providerId: "nexus-fireworks",
      runtimeBaseURLs: ["https://us.api.fireworks.ai/inference/v1"],
      pluginDir: "",
      env: { FIREWORKS_API_KEY: "fw_us_runtime_key_456" },
      fetchFn,
      loadRateCore: async () => rateCore,
    });
    assert.equal(runtimeRes.ok, true);
    assert.deepEqual(urls, [
      "https://us.api.fireworks.ai/verifyApiKey",
      "https://us.api.fireworks.ai/v1/accounts/us-account/signals:batch",
    ]);

    // Explicit `gatewayUrl` option overrides derived regional gateway for tests/overrides.
    urls.length = 0;
    const overrideRes = await submitOpencodeRating({
      grade: "good",
      sessionId: "oc-sess-override",
      gatewayUrl: "http://127.0.0.1:9988",
      pluginDir,
      env: {},
      read,
      fetchFn,
      loadRateCore: async () => rateCore,
    });
    assert.equal(overrideRes.ok, true);
    assert.deepEqual(urls, [
      "http://127.0.0.1:9988/verifyApiKey",
      "http://127.0.0.1:9988/v1/accounts/us-account/signals:batch",
    ]);
  });

  it("reports unreadable or invalid OpenCode configuration without falling back to FIREWORKS_API_KEY or making network calls", async () => {
    const pluginDir = "/example/opencode/plugins/fireworks-nexus";
    const cases = [
      {
        label: "malformed opencode.json",
        read: async (file) => (
          path.basename(file) === "nexus-config.json"
            ? JSON.stringify({ configFile: "opencode.json" })
            : "{ not valid json"
        ),
      },
      {
        label: "non-object opencode.json",
        read: async (file) => (
          path.basename(file) === "nexus-config.json"
            ? JSON.stringify({ configFile: "opencode.json" })
            : "[]"
        ),
      },
      {
        label: "throwing read on opencode.json",
        read: async (file) => {
          if (path.basename(file) === "nexus-config.json") {
            return JSON.stringify({ configFile: "opencode.json" });
          }
          throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
        },
      },
      {
        label: "throwing read on nexus-config.json",
        read: async () => {
          throw Object.assign(new Error("EACCES: cannot read config hint"), { code: "EACCES" });
        },
      },
    ];

    for (const { label, read } of cases) {
      const auth = await resolveOpencodeRateAuth({
        pluginDir,
        env: { FIREWORKS_API_KEY: "fw_env_must_not_be_used" },
        read,
      });
      assert.deepEqual(auth, {
        apiKey: "",
        providerMismatch: false,
        unsupportedEndpoint: false,
        invalidConfig: true,
        gatewayUrl: "",
      }, label);

      let fetchCalls = 0;
      const res = await submitOpencodeRating({
        grade: "good",
        sessionId: "oc-sess-invalid-cfg",
        pluginDir,
        env: { FIREWORKS_API_KEY: "fw_env_must_not_be_used", NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
        read,
        fetchFn: async () => {
          fetchCalls += 1;
          throw new Error("must not send requests when OpenCode configuration is unreadable");
        },
        loadRateCore: async () => rateCore,
      });
      assert.equal(res.ok, false, label);
      assert.match(res.message, /OpenCode configuration is unreadable or invalid/i, label);
      assert.equal(fetchCalls, 0, `${label}: zero network requests`);
    }
  });

  it("logs a NEXUS_DEBUG=1 diagnostic when RateCommands registration or rating-module loading fails", async () => {
    const tuiSource = await readFile(
      new URL("../../../lib/harnesses/opencode/nexus-plugin/tui.tsx", import.meta.url),
      "utf8",
    );
    const debugMatch = tuiSource.match(/function debugPlugin\([\s\S]*?\n\}/);
    const rateCommandsMatch = tuiSource.match(/function RateCommands\(\)\s*\{[\s\S]*?\n  \}/);
    const runRateMatch = tuiSource.match(/const runRate = \(opts:[\s\S]*?\n  \}/);
    assert.ok(debugMatch, "debugPlugin helper exists in tui.tsx");
    assert.ok(rateCommandsMatch, "RateCommands exists in tui.tsx");
    assert.ok(runRateMatch, "runRate exists in tui.tsx");

    const stripTs = typeof nodeModule.stripTypeScriptTypes === "function"
      ? nodeModule.stripTypeScriptTypes
      : (src) => src
          .replace(/\(\s*globalThis\s+as\s+any\s*\)/g, "globalThis")
          .replace(/\(\s*error\s+as\s+any\s*\)/g, "error")
          .replace(/function debugPlugin\([^)]*\)/, "function debugPlugin(message, error, env)")
          .replace(/const runRate = \(opts:[^)]*\)/, "const runRate = (opts)")
          .replace(/\(args\?: unknown\)/g, "(args)");
    const debugJs = stripTs(debugMatch[0]);
    const rateCommandsJs = stripTs(rateCommandsMatch[0]);
    const runRateJs = stripTs(
      runRateMatch[0]
        .replace('fileURLToPath(new URL(".", import.meta.url))', "testPluginDir")
        .replace('import("./rate.mjs")', "loadRateModule()"),
    );
    await new Promise((resolve) => setImmediate(resolve));

    const makeRateCommands = new Function(
      "context",
      "env",
      "runRate",
      "showRateFeedback",
      `${debugJs}\n${rateCommandsJs}\nreturn RateCommands;`,
    );
    const makeRunRate = new Function(
      "context",
      "env",
      "showRateFeedback",
      "testPluginDir",
      "rateAccountCache",
      "loadRateModule",
      `${debugJs}\n${runRateJs}\nreturn runRate;`,
    );

    const writes = [];
    const originalWrite = process.stderr.write;
    const previousDebug = process.env.NEXUS_DEBUG;
    process.stderr.write = (chunk) => {
      writes.push(String(chunk));
      return true;
    };
    try {
      delete process.env.NEXUS_DEBUG;
      const brokenContext = {
        keymap: {
          layer: () => {
            throw new Error("keymap layer API changed");
          },
        },
      };

      // Silent when NEXUS_DEBUG is unset.
      const rateCommandsSilent = makeRateCommands(brokenContext, {}, () => {}, () => {});
      assert.equal(rateCommandsSilent(), null);
      assert.equal(writes.length, 0, "silent without NEXUS_DEBUG=1");

      // Emits diagnostic when env.NEXUS_DEBUG === "1".
      const rateCommandsDebug = makeRateCommands(brokenContext, { NEXUS_DEBUG: "1" }, () => {}, () => {});
      assert.equal(rateCommandsDebug(), null);
      assert.match(writes.join(""), /\[nexus\] could not register OpenCode rating commands: keymap layer API changed\n/);

      // Also honors process.env.NEXUS_DEBUG === "1" when env does not override it.
      writes.length = 0;
      process.env.NEXUS_DEBUG = "1";
      const rateCommandsProcDebug = makeRateCommands(brokenContext, {}, () => {}, () => {});
      assert.equal(rateCommandsProcDebug(), null);
      assert.match(writes.join(""), /\[nexus\] could not register OpenCode rating commands: keymap layer API changed\n/);

      // OpenCode 2.x's TUI runtime is not a dependency of packages/setup-cli, so
      // this harness mirrors OpenCode's Keymap mode stack, layer/command enabled
      // filtering, Autocomplete slash listing, CommandPaletteDialog filter, and
      // Prompt.submitInner (`autoVisible` + `parseSlashHead` + `argumentSlash`)
      // dispatch contract.
      const createOpencodeKeymapHarness = () => {
        const layers = [];
        const modeStack = [];
        const sentToModel = [];
        let autocompleteVisible = false;
        const currentMode = () => modeStack.at(-1)?.mode ?? "base";
        const pushMode = (mode) => {
          const entry = { mode };
          modeStack.push(entry);
          return () => {
            const idx = modeStack.lastIndexOf(entry);
            if (idx >= 0) modeStack.splice(idx, 1);
          };
        };
        const isEnabled = (value) => (typeof value === "function" ? Boolean(value()) : value !== false);
        const reachableCommands = () =>
          layers
            .filter((layer) => (layer.mode === "global" || (layer.mode ?? "base") === currentMode()) && isEnabled(layer.enabled))
            .flatMap((layer) => (layer.commands ?? []).filter((cmd) => isEnabled(cmd.enabled)));
        const parseSlashHead = (text) => {
          if (!text.startsWith("/")) return undefined;
          const end = text.slice(1).search(/\s/);
          if (end === -1) return { name: text.slice(1), arguments: "" };
          const split = end + 1;
          return { name: text.slice(1, split), arguments: text.slice(split + 1) };
        };
        const argumentSlash = (inputText) => {
          const head = parseSlashHead(inputText);
          if (!head) return undefined;
          const command = reachableCommands().find(
            (cmd) =>
              cmd.slash?.arguments &&
              (cmd.slash.name === head.name || cmd.slash.aliases?.includes(head.name) === true),
          );
          return command ? { command, input: head.arguments } : undefined;
        };
        return {
          context: {
            keymap: {
              layer: (factory) => {
                layers.push(factory());
              },
              mode: {
                current: currentMode,
                push: pushMode,
              },
            },
          },
          layers,
          sentToModel,
          pushMode,
          setAutocompleteVisible: (visible) => {
            autocompleteVisible = visible;
          },
          autocompleteSlashNames: () => {
            const pop = pushMode("autocomplete");
            try {
              return reachableCommands()
                .filter((cmd) => cmd.slash)
                .map((cmd) => `/${cmd.slash.name}`);
            } finally {
              pop();
            }
          },
          paletteCommandIds: () => {
            const pop = pushMode("modal");
            try {
              return reachableCommands()
                .filter((cmd) => cmd.id && cmd.palette)
                .map((cmd) => cmd.id);
            } finally {
              pop();
            }
          },
          submitPrompt: (inputText) => {
            if (autocompleteVisible) return { handled: false, intercepted: false };
            const slash = argumentSlash(inputText);
            if (slash) {
              slash.command.run(slash.input);
              return { handled: true, intercepted: true };
            }
            sentToModel.push(inputText);
            return { handled: true, intercepted: false };
          },
        };
      };

      const healthy = createOpencodeKeymapHarness();
      const dispatched = [];
      const commandToasts = [];
      const rateCommandsHealthy = makeRateCommands(
        healthy.context,
        {},
        (opts) => dispatched.push(opts),
        (message, variant) => commandToasts.push({ message, variant }),
      );
      assert.equal(rateCommandsHealthy(), null);
      assert.equal(healthy.layers.length, 2);
      assert.deepEqual(
        healthy.layers.map((layer) => ({
          mode: layer.mode,
          hasEnabledFn: typeof layer.enabled === "function",
          commands: layer.commands.map((cmd) => ({ id: cmd.id, slash: cmd.slash, palette: cmd.palette })),
        })),
        [
          {
            mode: "global",
            hasEnabledFn: false,
            commands: [
              { id: "fireworks.nexus.rate", slash: { name: "rate", arguments: true }, palette: true },
            ],
          },
          {
            mode: "global",
            hasEnabledFn: true,
            commands: [
              { id: "fireworks.nexus.rate-good", slash: { name: "rate-good", arguments: true }, palette: undefined },
              { id: "fireworks.nexus.rate-bad", slash: { name: "rate-bad", arguments: true }, palette: undefined },
            ],
          },
        ],
      );
      assert.deepEqual(
        healthy.autocompleteSlashNames(),
        ["/rate"],
        "OpenCode autocomplete mode only suggests /rate, not retired /rate-good or /rate-bad",
      );
      assert.deepEqual(
        healthy.paletteCommandIds(),
        ["fireworks.nexus.rate"],
        "OpenCode command palette only lists /rate",
      );

      // Base-mode submissions route /rate to runRate and intercept retired commands locally.
      assert.deepEqual(healthy.submitPrompt("/rate good concise fix"), { handled: true, intercepted: true });
      assert.deepEqual(dispatched, [{ args: "good concise fix" }]);
      assert.deepEqual(healthy.submitPrompt("/rate"), { handled: true, intercepted: true });
      assert.deepEqual(healthy.submitPrompt("/rate-good private positive feedback"), { handled: true, intercepted: true });
      assert.deepEqual(healthy.submitPrompt("/rate-bad private negative feedback"), { handled: true, intercepted: true });
      assert.deepEqual(healthy.submitPrompt("/rate-good"), { handled: true, intercepted: true });
      assert.deepEqual(healthy.submitPrompt("/rate-bad"), { handled: true, intercepted: true });
      assert.deepEqual(dispatched, [{ args: "good concise fix" }], "retired /rate-good and /rate-bad do not invoke runRate");
      assert.deepEqual(commandToasts, [
        { message: "Usage: /rate good [reason] or /rate bad [reason] (handled locally, $0 tokens).", variant: "info" },
        { message: "/rate-good was removed — use /rate good [reason] or /rate bad [reason] (handled locally, $0 tokens).", variant: "warning" },
        { message: "/rate-bad was removed — use /rate good [reason] or /rate bad [reason] (handled locally, $0 tokens).", variant: "warning" },
        { message: "/rate-good was removed — use /rate good [reason] or /rate bad [reason] (handled locally, $0 tokens).", variant: "warning" },
        { message: "/rate-bad was removed — use /rate good [reason] or /rate bad [reason] (handled locally, $0 tokens).", variant: "warning" },
      ]);
      assert.deepEqual(healthy.sentToModel, [], "no rating or retired slash submission leaks to the model in base mode");

      // While OpenCode's tab context menu is open (`mode: "menu"`), the prompt
      // retains focus and TextareaBindings still submits on Enter; retired
      // `/rate-good` and `/rate-bad` must still be intercepted locally while
      // staying hidden when autocomplete opens on top of menu mode.
      commandToasts.length = 0;
      const popMenu = healthy.pushMode("menu");
      try {
        assert.deepEqual(
          healthy.autocompleteSlashNames(),
          ["/rate"],
          "autocomplete opened over menu mode still excludes retired /rate-good and /rate-bad",
        );
        assert.deepEqual(healthy.submitPrompt("/rate-good private menu feedback"), { handled: true, intercepted: true });
        assert.deepEqual(healthy.submitPrompt("/rate-bad private menu feedback"), { handled: true, intercepted: true });
        assert.deepEqual(healthy.submitPrompt("/rate good menu rating"), { handled: true, intercepted: true });
      } finally {
        popMenu();
      }
      assert.deepEqual(dispatched, [{ args: "good concise fix" }, { args: "good menu rating" }]);
      assert.deepEqual(commandToasts, [
        { message: "/rate-good was removed — use /rate good [reason] or /rate bad [reason] (handled locally, $0 tokens).", variant: "warning" },
        { message: "/rate-bad was removed — use /rate good [reason] or /rate bad [reason] (handled locally, $0 tokens).", variant: "warning" },
      ]);
      assert.deepEqual(healthy.sentToModel, [], "retired commands never leak to the model while tab menu is open");

      // Other non-autocomplete modes (e.g., composer) also keep intercepting locally,
      // while submitInner blocks submission altogether if autocomplete is still visible.
      commandToasts.length = 0;
      const popComposer = healthy.pushMode("composer");
      try {
        assert.deepEqual(healthy.submitPrompt("/rate-good private composer feedback"), { handled: true, intercepted: true });
      } finally {
        popComposer();
      }
      assert.deepEqual(commandToasts, [
        { message: "/rate-good was removed — use /rate good [reason] or /rate bad [reason] (handled locally, $0 tokens).", variant: "warning" },
      ]);
      const popAuto = healthy.pushMode("autocomplete");
      healthy.setAutocompleteVisible(true);
      try {
        assert.deepEqual(healthy.submitPrompt("/rate-good while popup open"), { handled: false, intercepted: false });
      } finally {
        healthy.setAutocompleteVisible(false);
        popAuto();
      }
      assert.deepEqual(healthy.sentToModel, []);
      assert.deepEqual(healthy.submitPrompt("ordinary chat prompt"), { handled: true, intercepted: false });
      assert.deepEqual(healthy.sentToModel, ["ordinary chat prompt"]);

      // Missing or throwing `keymap.mode.current` fails safe (returns true) so
      // retired commands remain intercepted rather than leaking to the model.
      for (const buildFallbackContext of [
        (fallbackLayers) => ({ keymap: { layer: (factory) => fallbackLayers.push(factory()) } }),
        (fallbackLayers) => ({
          keymap: {
            layer: (factory) => fallbackLayers.push(factory()),
            mode: {
              current: () => {
                throw new Error("mode API unavailable");
              },
            },
          },
        }),
      ]) {
        const fallbackLayers = [];
        const fn = makeRateCommands(buildFallbackContext(fallbackLayers), {}, () => {}, () => {});
        assert.equal(fn(), null);
        assert.equal(fallbackLayers.length, 2);
        assert.equal(fallbackLayers[1].enabled(), true);
      }

      // When NEXUS_RATINGS=0, all three slash interceptors remain registered but
      // hidden from the palette, and report ratings disabled locally across base
      // and menu modes without forwarding feedback to the model.
      const disabled = createOpencodeKeymapHarness();
      dispatched.length = 0;
      commandToasts.length = 0;
      const rateCommandsDisabled = makeRateCommands(
        disabled.context,
        { NEXUS_RATINGS: "0" },
        (opts) => dispatched.push(opts),
        (message, variant) => commandToasts.push({ message, variant }),
      );
      assert.equal(rateCommandsDisabled(), null);
      assert.equal(disabled.layers.length, 2);
      assert.deepEqual(
        disabled.layers.map((layer) => ({
          mode: layer.mode,
          hasEnabledFn: typeof layer.enabled === "function",
          commands: layer.commands.map((cmd) => ({ id: cmd.id, palette: cmd.palette })),
        })),
        [
          {
            mode: "global",
            hasEnabledFn: false,
            commands: [{ id: "fireworks.nexus.rate", palette: undefined }],
          },
          {
            mode: "global",
            hasEnabledFn: true,
            commands: [
              { id: "fireworks.nexus.rate-good", palette: undefined },
              { id: "fireworks.nexus.rate-bad", palette: undefined },
            ],
          },
        ],
      );
      assert.deepEqual(disabled.paletteCommandIds(), []);
      assert.deepEqual(disabled.autocompleteSlashNames(), ["/rate"]);
      assert.deepEqual(disabled.submitPrompt("/rate good sensitive feedback"), { handled: true, intercepted: true });
      assert.deepEqual(disabled.submitPrompt("/rate-good sensitive feedback"), { handled: true, intercepted: true });
      assert.deepEqual(disabled.submitPrompt("/rate-bad sensitive feedback"), { handled: true, intercepted: true });
      const popDisabledMenu = disabled.pushMode("menu");
      try {
        assert.deepEqual(disabled.submitPrompt("/rate-good sensitive menu feedback"), { handled: true, intercepted: true });
        assert.deepEqual(disabled.submitPrompt("/rate-bad sensitive menu feedback"), { handled: true, intercepted: true });
      } finally {
        popDisabledMenu();
      }
      assert.deepEqual(dispatched, []);
      assert.deepEqual(disabled.sentToModel, []);
      assert.deepEqual(commandToasts, [
        { message: "Session ratings are disabled (NEXUS_RATINGS=0).", variant: "warning" },
        { message: "Session ratings are disabled (NEXUS_RATINGS=0).", variant: "warning" },
        { message: "Session ratings are disabled (NEXUS_RATINGS=0).", variant: "warning" },
        { message: "Session ratings are disabled (NEXUS_RATINGS=0).", variant: "warning" },
        { message: "Session ratings are disabled (NEXUS_RATINGS=0).", variant: "warning" },
      ]);

      // runRate splits import("./rate.mjs") load failures from runtime send failures.
      writes.length = 0;
      const toasts = [];
      const sessionContext = {
        ui: {
          router: { current: () => ({ type: "session", sessionID: "oc-sess-debug-1" }) },
          model: { current: () => ({ providerID: "nexus-fireworks" }) },
        },
        data: { session: { message: { list: () => [] }, get: () => ({}) } },
      };
      const runRateLoadFail = makeRunRate(
        sessionContext,
        { NEXUS_DEBUG: "1", FIREWORKS_API_KEY: "fw_secret_must_not_log" },
        (message, variant) => toasts.push({ message, variant }),
        "/example/plugin",
        {},
        () => Promise.reject(new Error("cannot find rate.mjs")),
      );
      runRateLoadFail({ grade: "good", reason: "private session text" });
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(toasts, [
        { message: "Could not load the rating module — re-run `nexus opencode on`.", variant: "warning" },
      ]);
      const debugOutput = writes.join("");
      assert.equal(debugOutput, "[nexus] could not load OpenCode rating module: cannot find rate.mjs\n");
      assert.doesNotMatch(debugOutput, /fw_secret_must_not_log|private session text|oc-sess-debug-1/);

      // A rejection after loading rate.mjs still shows the generic send-failure toast.
      toasts.length = 0;
      const runRateSendFail = makeRunRate(
        sessionContext,
        { NEXUS_DEBUG: "1" },
        (message, variant) => toasts.push({ message, variant }),
        "/example/plugin",
        {},
        () => Promise.resolve({
          activeSessionProviderId: () => "nexus-fireworks",
          runtimeProviderBaseURLs: () => [],
          submitOpencodeRating: () => Promise.reject(new Error("transient send failure")),
        }),
      );
      runRateSendFail({ grade: "bad" });
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(toasts, [
        { message: "Could not send rating right now — please try /rate good [reason] or /rate bad [reason] again.", variant: "warning" },
      ]);
    } finally {
      process.stderr.write = originalWrite;
      if (previousDebug === undefined) delete process.env.NEXUS_DEBUG;
      else process.env.NEXUS_DEBUG = previousDebug;
    }
  });
});
