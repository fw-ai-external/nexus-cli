import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  formatSubmitMessage,
  formatUsageMessage,
  normalizeRateReason,
  normalizeSignalsGatewayUrl,
  rateSession,
  sanitizeRateText,
  verifyAccountIdViaGateway,
} from "../../lib/ratings/rate-core.mjs";

describe("rate-core verifyAccountIdViaGateway and rateSession", () => {
  it("parses x-fireworks-account-id headers (Headers.get and plain objects), reuses cache for matching gateway+key, and misses on different gateway or key", async () => {
    const cache = {};
    let calls = 0;
    const fetchFn = async (url, init) => {
      calls += 1;
      const auth = init?.headers?.Authorization ?? "";
      if (url.startsWith("http://127.0.0.1:9101")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "x-fireworks-account-id": auth.includes("key-a") ? "accounts/acct-a" : "acct-b" }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { "x-fireworks-account-id": "accounts/acct-other-gw" },
      };
    };

    const first = await verifyAccountIdViaGateway("fw_key-a", {
      gatewayUrl: "http://127.0.0.1:9101",
      fetchFn,
      cache,
    });
    assert.deepEqual(first, { ok: true, accountId: "acct-a", status: 200 });
    assert.equal(calls, 1);

    // Same gateway + same key hits memory cache without another network call.
    const cached = await verifyAccountIdViaGateway("fw_key-a", {
      gatewayUrl: "http://127.0.0.1:9101",
      fetchFn,
      cache,
    });
    assert.deepEqual(cached, { ok: true, accountId: "acct-a", status: 200 });
    assert.equal(calls, 1);

    // Different key misses cache and re-verifies.
    const diffKey = await verifyAccountIdViaGateway("fw_key-b", {
      gatewayUrl: "http://127.0.0.1:9101",
      fetchFn,
      cache,
    });
    assert.deepEqual(diffKey, { ok: true, accountId: "acct-b", status: 200 });
    assert.equal(calls, 2);

    // Different gateway misses cache and parses plain-object header.
    const diffGateway = await verifyAccountIdViaGateway("fw_key-b", {
      gatewayUrl: "http://127.0.0.1:9102",
      fetchFn,
      cache,
    });
    assert.deepEqual(diffGateway, { ok: true, accountId: "acct-other-gw", status: 200 });
    assert.equal(calls, 3);
  });

  it("clears cache on 401/403 verification rejection and handles network/timeout failures", async () => {
    const cache = { fingerprint: "stale", accountId: "acct-old" };
    const rejected = await verifyAccountIdViaGateway("fw_bad_key", {
      gatewayUrl: "http://127.0.0.1:9101",
      fetchFn: async () => ({ ok: false, status: 401, headers: new Headers() }),
      cache,
    });
    assert.deepEqual(rejected, { ok: false, reason: "rejected", status: 401, accountId: "" });
    assert.equal(cache.fingerprint, undefined);
    assert.equal(cache.accountId, undefined);

    const netErr = await verifyAccountIdViaGateway("fw_any_key", {
      gatewayUrl: "http://127.0.0.1:9101",
      fetchFn: async () => {
        throw new Error("ECONNREFUSED");
      },
      cache,
    });
    assert.deepEqual(netErr, { ok: false, reason: "network", status: 0, accountId: "" });

    const timedOut = await verifyAccountIdViaGateway("fw_any_key", {
      gatewayUrl: "http://127.0.0.1:9101",
      timeoutMs: 25,
      fetchFn: (_url, init) => new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      }),
      cache,
    });
    assert.deepEqual(timedOut, { ok: false, reason: "timeout", status: 0, accountId: "" });
  });

  it("rateSession reuses verified account cache, clears cache on 401/403 submission, and bounds offline/timeout outcomes", async () => {
    const cache = {};
    let verifyCalls = 0;
    let submitStatus = 200;
    const fetchFn = async (url, init) => {
      if (url.endsWith("/verifyApiKey")) {
        verifyCalls += 1;
        return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "acct-live" }) };
      }
      const body = JSON.parse(init.body);
      if (submitStatus !== 200) {
        return { ok: false, status: submitStatus, text: async () => "{}" };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          signals: body.signals[0].reason
            ? [{ signal_name: "user_rating" }, { signal_name: "user_rating_reason" }]
            : [{ signal_name: "user_rating" }],
        }),
      };
    };

    const ok1 = await rateSession({
      args: "good crisp answer",
      sessionId: "sess-1",
      apiKey: "fw_rate_session_key_1",
      gatewayUrl: "http://127.0.0.1:9101",
      fetchFn,
      env: {},
      cache,
    });
    assert.equal(ok1.ok, true);
    assert.match(ok1.message, /Rating and feedback recorded/);
    assert.equal(verifyCalls, 1);
    assert.equal(cache.accountId, "acct-live");

    // Second call reuses cached accountId without re-verifying.
    const ok2 = await rateSession({
      grade: "bad",
      sessionId: "sess-2",
      apiKey: "fw_rate_session_key_1",
      gatewayUrl: "http://127.0.0.1:9101",
      fetchFn,
      env: {},
      cache,
    });
    assert.equal(ok2.ok, true);
    assert.equal(verifyCalls, 1);

    // 401 on submission clears the cached accountId.
    submitStatus = 401;
    const unauthorized = await rateSession({
      grade: "good",
      sessionId: "sess-3",
      apiKey: "fw_rate_session_key_1",
      gatewayUrl: "http://127.0.0.1:9101",
      fetchFn,
      env: {},
      cache,
    });
    assert.equal(unauthorized.ok, false);
    assert.equal(unauthorized.status, 401);
    assert.equal(cache.accountId, undefined);
    assert.equal(cache.fingerprint, undefined);

    // 403 on submission also clears the cached accountId.
    submitStatus = 200;
    await rateSession({
      grade: "good",
      sessionId: "sess-4",
      apiKey: "fw_rate_session_key_1",
      gatewayUrl: "http://127.0.0.1:9101",
      fetchFn,
      env: {},
      cache,
    });
    assert.equal(cache.accountId, "acct-live");
    submitStatus = 403;
    const forbidden = await rateSession({
      grade: "good",
      sessionId: "sess-5",
      apiKey: "fw_rate_session_key_1",
      gatewayUrl: "http://127.0.0.1:9101",
      fetchFn,
      env: {},
      cache,
    });
    assert.equal(forbidden.ok, false);
    assert.equal(forbidden.status, 403);
    assert.equal(cache.accountId, undefined);
    assert.equal(cache.fingerprint, undefined);

    // Offline / network failure returns bounded error without throwing.
    const offline = await rateSession({
      grade: "good",
      sessionId: "sess-6",
      apiKey: "fw_rate_session_key_1",
      gatewayUrl: "http://127.0.0.1:9101",
      fetchFn: async () => {
        throw new Error("ENETUNREACH");
      },
      env: {},
      cache: {},
    });
    assert.equal(offline.ok, false);
    assert.match(offline.message, /Could not verify your Fireworks account right now/);

    // Timeout returns bounded error without throwing.
    const timedOut = await rateSession({
      grade: "good",
      sessionId: "sess-7",
      apiKey: "fw_rate_session_key_1",
      gatewayUrl: "http://127.0.0.1:9101",
      timeoutMs: 30,
      fetchFn: (_url, init) => new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      }),
      env: {},
      cache: {},
    });
    assert.equal(timedOut.ok, false);
    assert.match(timedOut.message, /Could not verify your Fireworks account right now/);

    // NEXUS_RATINGS=0 and invalid usage.
    const disabled = await rateSession({
      grade: "good",
      sessionId: "sess-8",
      apiKey: "fw_rate_session_key_1",
      env: { NEXUS_RATINGS: "0" },
    });
    assert.equal(disabled.ok, false);
    assert.match(disabled.message, /NEXUS_RATINGS=0/);

    const badUsage = await rateSession({
      args: "maybe",
      sessionId: "sess-8",
      apiKey: "fw_rate_session_key_1",
      env: {},
    });
    assert.equal(badUsage.ok, false);
    assert.match(badUsage.message, /Usage: \/rate good/);
  });

  it("uses SHA-256 cache fingerprints so equal-length rotated keys always re-verify and never cross accounts", async () => {
    const cache = {};
    const verified = [];
    const fetchFn = async (_url, init) => {
      const auth = init?.headers?.Authorization ?? "";
      verified.push(auth);
      const acct = auth.endsWith("fw_acct_alpha_0001") ? "acct-alpha" : "acct-beta";
      return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": acct }) };
    };

    const first = await verifyAccountIdViaGateway("fw_acct_alpha_0001", {
      gatewayUrl: "http://127.0.0.1:9101",
      fetchFn,
      cache,
    });
    assert.deepEqual(first, { ok: true, accountId: "acct-alpha", status: 200 });
    assert.match(cache.fingerprint, /^[0-9a-f]{64}$/, "fingerprint must be a 64-hex SHA-256 digest");
    const firstFp = cache.fingerprint;

    // Equal-length key for a different account must produce a distinct SHA-256 digest and re-verify.
    assert.equal("fw_acct_alpha_0001".length, "fw_acct_bravo_0002".length);
    const second = await verifyAccountIdViaGateway("fw_acct_bravo_0002", {
      gatewayUrl: "http://127.0.0.1:9101",
      fetchFn,
      cache,
    });
    assert.deepEqual(second, { ok: true, accountId: "acct-beta", status: 200 });
    assert.notEqual(cache.fingerprint, firstFp);
    assert.match(cache.fingerprint, /^[0-9a-f]{64}$/);
    assert.equal(verified.length, 2);
  });

  it("formats usage and retry messages with a suffixed commandName on command collisions", async () => {
    assert.equal(
      formatUsageMessage("/rate:2"),
      "Usage: /rate:2 good [reason] or /rate:2 bad [reason] (handled locally, $0 tokens).",
    );
    assert.equal(
      formatSubmitMessage({ ok: false, status: 429 }, { commandName: "rate:2" }),
      "Rate limited while sending rating — please try /rate:2 again shortly.",
    );
    assert.equal(
      formatSubmitMessage({ ok: false, status: 500 }, { commandName: "/rate:2" }),
      "Could not send rating right now — please try /rate:2 again.",
    );
    assert.equal(
      formatSubmitMessage({ ok: false, status: 500 }, { retryCommand: "rate-good" }),
      "Could not send rating right now — please try /rate-good again.",
    );
    assert.equal(
      formatSubmitMessage({ ok: false, status: 429 }, { retryCommand: "rate-good" }),
      "Rate limited while sending rating — please try /rate-good again shortly.",
    );

    const usageRes = await rateSession({
      args: "maybe",
      sessionId: "sess-collision",
      apiKey: "fw_key_1",
      commandName: "/rate:2",
      env: {},
    });
    assert.equal(usageRes.ok, false);
    assert.match(usageRes.message, /Usage: \/rate:2 good/);

    const retryRes = await rateSession({
      grade: "good",
      sessionId: "sess-collision",
      apiKey: "fw_key_1",
      gatewayUrl: "http://127.0.0.1:9101",
      fetchFn: async () => { throw new Error("ECONNREFUSED"); },
      commandName: "/rate:2",
      env: {},
    });
    assert.equal(retryRes.ok, false);
    assert.match(retryRes.message, /please try \/rate:2 again\./);
  });

  it("restricts normalizeSignalsGatewayUrl to Fireworks API gateway hosts and rejects non-gateway subdomains before sending keys", async () => {
    for (const [input, expected] of [
      ["https://api.fireworks.ai", "https://api.fireworks.ai"],
      ["https://api.fireworks.ai/", "https://api.fireworks.ai"],
      ["https://us.api.fireworks.ai", "https://us.api.fireworks.ai"],
      ["https://eu.api.fireworks.ai/", "https://eu.api.fireworks.ai"],
      ["https://api.fireworks.ai:443", "https://api.fireworks.ai"],
    ]) {
      assert.equal(normalizeSignalsGatewayUrl(input), expected, input);
    }

    for (const rejected of [
      "https://docs.fireworks.ai",
      "https://fireworks.ai",
      "https://app.fireworks.ai",
      "https://nexus.fireworks.ai",
      "https://device-auth.fireworks.ai",
      "https://evil-api.fireworks.ai",
      "https://api.fireworks.ai.evil.com",
      "https://api.fireworks.ai:8443",
      "http://api.fireworks.ai",
      "https://api.fireworks.ai?x=1",
      "https://user:pass@api.fireworks.ai",
    ]) {
      assert.equal(normalizeSignalsGatewayUrl(rejected), "", `must reject ${rejected}`);
    }

    let fetchCalled = false;
    const fetchFn = async () => {
      fetchCalled = true;
      throw new Error("must not call fetch for non-gateway host");
    };
    const verifyRes = await verifyAccountIdViaGateway("fw_key_1", {
      gatewayUrl: "https://docs.fireworks.ai",
      fetchFn,
      cache: {},
    });
    assert.deepEqual(verifyRes, { ok: false, reason: "invalid-gateway", status: 0, accountId: "" });

    const sessionRes = await rateSession({
      grade: "good",
      sessionId: "sess-non-gateway",
      apiKey: "fw_key_1",
      env: { NEXUS_GATEWAY_URL: "https://docs.fireworks.ai" },
      fetchFn,
      cache: {},
    });
    assert.equal(sessionRes.ok, false);
    assert.match(sessionRes.message, /invalid Fireworks gateway URL.*HTTPS.*\*\.api\.fireworks\.ai.*default port 443/);
    assert.equal(fetchCalled, false, "must never transmit API key to non-gateway Fireworks subdomain");

    const nonDefaultPortRes = await rateSession({
      grade: "good",
      sessionId: "sess-non-default-port",
      apiKey: "fw_key_1",
      env: { NEXUS_GATEWAY_URL: "https://api.fireworks.ai:8443" },
      fetchFn,
      cache: {},
    });
    assert.equal(nonDefaultPortRes.ok, false);
    assert.match(nonDefaultPortRes.message, /invalid Fireworks gateway URL.*HTTPS.*\*\.api\.fireworks\.ai.*default port 443/);
    assert.equal(fetchCalled, false, "must never transmit API key to non-default Fireworks port");
  });

  it("exports sanitizeRateText matching normalizeRateReason control-character stripping", () => {
    assert.equal(sanitizeRateText("  \x00\x07\x1f  "), "");
    assert.equal(sanitizeRateText("\x00bad\x07reason\x7f"), "bad reason");
    assert.equal(sanitizeRateText("line1\n\tline2"), "line1\n\tline2");
    assert.equal(sanitizeRateText(null), "");
    assert.equal(normalizeRateReason("\x00\x07"), sanitizeRateText("\x00\x07"));
    assert.equal(normalizeRateReason("\x00slow\x1fresponse"), sanitizeRateText("\x00slow\x1fresponse"));
  });
});
