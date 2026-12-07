import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import { identityLabel, verifyFireworksApiKey } from "../../lib/keys/verify-api-key.mjs";
import { assertFireworksKeyUsable, assertResolvedKeyNotRejected } from "../../lib/keys/api-key.mjs";
import { FIREWORKS_GATEWAY_URL } from "../../lib/fireworks/models.mjs";

/**
 * Test-isolation specs for key verification.
 *
 * A saved placeholder key must never trigger a live gateway round trip while
 * `NEXUS_TEST=1`: the host may be offline, and a real request makes the suite
 * slow or flaky. `verifyFireworksApiKey` short-circuits that call and reports
 * the key as locally present. These specs stub `globalThis.fetch` to throw so a
 * leaked request fails loudly instead of silently reaching the network.
 */

const FAKE_KEY = "fw_test_isolation_fake_key_00";

describe("key verification under NEXUS_TEST=1", () => {
  let saved;

  beforeEach(() => {
    saved = {
      nexusTest: process.env.NEXUS_TEST,
      gatewayUrl: process.env.NEXUS_GATEWAY_URL,
    };
    process.env.NEXUS_TEST = "1";
    // No override: this is the shape that would reach the production gateway.
    delete process.env.NEXUS_GATEWAY_URL;
  });

  afterEach(() => {
    for (const [name, value] of [["NEXUS_TEST", saved.nexusTest], ["NEXUS_GATEWAY_URL", saved.gatewayUrl]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  /** Install a fetch double that records every call and then fails the call. */
  function trapFetch(t) {
    const calls = [];
    t.mock.method(globalThis, "fetch", async (url) => {
      calls.push(String(url));
      throw new Error(`key verification escaped to the network: ${url}`);
    });
    return calls;
  }

  it("skips the gateway call and reports the key as locally present", async (t) => {
    const calls = trapFetch(t);
    const result = await verifyFireworksApiKey(FAKE_KEY);
    assert.deepEqual(calls, [], "NEXUS_TEST=1 must not fetch the gateway");
    assert.equal(result.ok, true);
    assert.equal(result.reason, "");
    assert.equal(result.status, 200);
    assert.equal(identityLabel(result), "");
  });

  it("leaves `on` alone for a saved key it cannot check (claudeApiKeyForOn)", async (t) => {
    const calls = trapFetch(t);
    // claude/index.mjs calls this before it bakes the key into settings.json.
    await assert.doesNotReject(
      assertResolvedKeyNotRejected(FAKE_KEY, { harnessId: "claude" }),
      "an unchecked saved key must not block `on` under NEXUS_TEST=1",
    );
    assert.deepEqual(calls, [], "the saved-key check must not fetch the gateway");
  });

  it("accepts a --api-key login without contacting the gateway", async (t) => {
    const calls = trapFetch(t);
    const result = await assertFireworksKeyUsable(FAKE_KEY);
    assert.equal(result.ok, true);
    assert.deepEqual(calls, [], "login strict-verify must not fetch the gateway");
  });

  it("still verifies against an explicit gateway override", async (t) => {
    const calls = trapFetch(t);
    // Specs point this at a local double (test/global-setup.mjs does it for
    // every test process), so the isolation guard must not swallow those calls.
    process.env.NEXUS_GATEWAY_URL = "http://127.0.0.1:1";
    const result = await verifyFireworksApiKey(FAKE_KEY);
    assert.deepEqual(calls, ["http://127.0.0.1:1/verifyApiKey"]);
    assert.equal(result.reason, "network");
  });

  it("still verifies a gatewayUrl option against the production default when NEXUS_TEST is off", async (t) => {
    const calls = trapFetch(t);
    delete process.env.NEXUS_TEST;
    const result = await verifyFireworksApiKey(FAKE_KEY);
    assert.deepEqual(calls, [`${FIREWORKS_GATEWAY_URL}/verifyApiKey`]);
    assert.equal(result.reason, "network");
  });
});