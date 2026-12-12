import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { fetchNexusPlan, planTierLimitsCatalogToAuto } from "../../lib/fireworks/account-plan.mjs";

/** Run `fn` with the real lookup (NEXUS_TEST off) against a stubbed gateway. */
async function withGateway({ plans, plansStatus = 200, verifyStatus = 200, onRequest }, fn) {
  const previous = { fetch: globalThis.fetch, test: process.env.NEXUS_TEST, gateway: process.env.NEXUS_GATEWAY_URL };
  const requests = [];
  process.env.NEXUS_TEST = "0";
  process.env.NEXUS_GATEWAY_URL = "https://gateway.example";
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), authorization: init?.headers?.Authorization });
    onRequest?.(String(url), init);
    if (String(url).endsWith("/verifyApiKey")) {
      return new Response("", { status: verifyStatus, headers: { "x-fireworks-account-id": "example-account" } });
    }
    return new Response(JSON.stringify({ nexusPlans: plans }), { status: plansStatus });
  };
  try {
    return await fn(requests);
  } finally {
    globalThis.fetch = previous.fetch;
    for (const [key, value] of [["NEXUS_TEST", previous.test], ["NEXUS_GATEWAY_URL", previous.gateway]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe("fetchNexusPlan and planTierLimitsCatalogToAuto", () => {
  const cases = [
    ["an active Pro plan", [{ tier: "PRO", state: "ACTIVE" }], true],
    ["an active Pro plan with model choice enabled", [{ tier: "PRO", state: "ACTIVE", allowModelChoice: true }], false],
    ["a canceling Pro plan with model choice enabled", [{ tier: "PRO", state: "CANCELING", allowModelChoice: true }], false],
    ["an active Pro plan with string false model choice", [{ tier: "PRO", state: "ACTIVE", allowModelChoice: "false" }], true],
    ["a Teams plan with model choice enabled", [{ tier: "TEAMS", state: "ACTIVE", allowModelChoice: true }], false],
    ["a Pro plan waiting for payment even with model choice set", [{ tier: "PRO", state: "PENDING_PAYMENT", allowModelChoice: true }], true],
    ["an ended Pro plan even with model choice set", [{ tier: "PRO", state: "ENDED", allowModelChoice: true }], true],
    ["a Teams plan waiting for payment", [{ tier: "TEAMS", state: "PENDING_PAYMENT" }], true],
    ["an ended Pro plan with nothing newer", [{ tier: "PRO", state: "ENDED" }], true],
    ["an Enterprise plan", [{ tier: "ENTERPRISE", state: "ACTIVE" }], false],
    ["no plan", [], false],
    ["a current Enterprise plan over an ended Pro plan", [{ tier: "PRO", state: "ENDED" }, { tier: "ENTERPRISE", state: "ACTIVE" }], false],
    ["a current Pro plan over an ended Enterprise plan", [{ tier: "ENTERPRISE", state: "ENDED" }, { tier: "PRO", state: "CANCELING" }], true],
  ];
  for (const [name, plans, limited] of cases) {
    test(`${limited ? "limits" : "does not limit"} ${name}`, async () => {
      await withGateway({ plans }, async (requests) => {
        const plan = await fetchNexusPlan("fw_test_key");
        assert.equal(
          planTierLimitsCatalogToAuto(plan ? plan.catalogTier : null, { allowModelChoice: Boolean(plan?.allowModelChoice) }),
          limited,
        );
        assert.equal(requests.at(-1).url, "https://gateway.example/v1/accounts/example-account/nexusPlans");
        assert.equal(requests.at(-1).authorization, "Bearer fw_test_key");
      });
    });
  }

  test("does not limit when the gateway rejects the key or the plan request", async () => {
    await withGateway({ plans: [{ tier: "PRO", state: "ACTIVE" }], verifyStatus: 401 }, async () => {
      const plan = await fetchNexusPlan("fw_test_key");
      assert.equal(planTierLimitsCatalogToAuto(plan ? plan.catalogTier : null), false);
    });
    await withGateway({ plans: [{ tier: "PRO", state: "ACTIVE" }], plansStatus: 403 }, async () => {
      const plan = await fetchNexusPlan("fw_test_key");
      assert.equal(planTierLimitsCatalogToAuto(plan ? plan.catalogTier : null), false);
    });
  });

  test("answers null when the lookup gets no answer", async () => {
    for (const statuses of [
      { verifyStatus: 503 },
      { verifyStatus: 408 },
      { plansStatus: 503 },
      { plansStatus: 408 },
      { plansStatus: 429 },
    ]) {
      await withGateway({ plans: [{ tier: "PRO", state: "ACTIVE" }], ...statuses }, async () => {
        const plan = await fetchNexusPlan("fw_test_key");
        assert.equal(planTierLimitsCatalogToAuto(plan ? plan.catalogTier : null), null, JSON.stringify(statuses));
      });
    }
  });

  test("shares one timeout budget between key verification and the plan request", async () => {
    const previousNow = Date.now;
    const previousTimeout = AbortSignal.timeout;
    let now = 1_000;
    const timeouts = [];
    Date.now = () => now;
    AbortSignal.timeout = (milliseconds) => {
      timeouts.push(milliseconds);
      return new AbortController().signal;
    };
    try {
      await withGateway({
        plans: [{ tier: "PRO", state: "ACTIVE" }],
        onRequest: (url) => {
          if (url.endsWith("/verifyApiKey")) {
            now += 40;
          }
        },
      }, async () => {
        const plan = await fetchNexusPlan("fw_test_key", { timeoutMs: 100 });
        assert.equal(planTierLimitsCatalogToAuto(plan ? plan.catalogTier : null), true);
        assert.deepEqual(timeouts, [100, 60]);
      });
    } finally {
      Date.now = previousNow;
      AbortSignal.timeout = previousTimeout;
    }
  });

  test("fetchNexusPlan answers the catalog's plan tier and the plan in force", async () => {
    for (const [plans, plan] of [
      [[{ tier: "PRO", state: "ACTIVE" }], { catalogTier: "PRO", tier: "PRO", state: "ACTIVE", allowModelChoice: false }],
      [[{ tier: "PRO", state: "ACTIVE", allowModelChoice: true }], { catalogTier: "PRO", tier: "PRO", state: "ACTIVE", allowModelChoice: true }],
      [[{ tier: "TEAMS", state: "PENDING_PAYMENT" }], { catalogTier: "TEAMS", tier: "TEAMS", state: "PENDING_PAYMENT", allowModelChoice: false }],
      [[{ tier: "PRO", state: "ENDED" }], { catalogTier: "PRO", tier: "PRO", state: "ENDED", allowModelChoice: false }],
      [[{ tier: "PRO", state: "ENDED" }, { tier: "ENTERPRISE", state: "ACTIVE" }], { catalogTier: "ENTERPRISE", tier: "ENTERPRISE", state: "ACTIVE", allowModelChoice: false }],
      // A newer replacement waiting for payment: the catalog follows it, as
      // the gateway does; billing follows the active plan.
      [[{ tier: "TEAMS", state: "PENDING_PAYMENT" }, { tier: "PRO", state: "ACTIVE" }], { catalogTier: "TEAMS", tier: "PRO", state: "ACTIVE", allowModelChoice: false }],
      [[{ tier: "TEAMS", state: "PENDING_PAYMENT" }, { tier: "PRO", state: "ACTIVE", allowModelChoice: true }], { catalogTier: "TEAMS", tier: "PRO", state: "ACTIVE", allowModelChoice: false }],
      [[{ tier: "PRO", state: "PENDING_PAYMENT" }, { tier: "ENTERPRISE", state: "ACTIVE" }], { catalogTier: "PRO", tier: "ENTERPRISE", state: "ACTIVE", allowModelChoice: false }],
      [[], { catalogTier: "", tier: "", state: "", allowModelChoice: false }],
    ]) {
      await withGateway({ plans }, async () => {
        assert.deepEqual(await fetchNexusPlan("fw_test_key"), plan, JSON.stringify(plans));
      });
    }
    await withGateway({ plans: [{ tier: "PRO", state: "PENDING_PAYMENT" }, { tier: "ENTERPRISE", state: "ACTIVE" }] }, async () => {
      const plan = await fetchNexusPlan("fw_test_key");
      assert.equal(planTierLimitsCatalogToAuto(plan ? plan.catalogTier : null), true, "the catalog still follows the newest plan");
    });
    await withGateway({ plans: [{ tier: "PRO", state: "ACTIVE" }], plansStatus: 403 }, async () => {
      assert.deepEqual(await fetchNexusPlan("fw_test_key"), { catalogTier: "", tier: "", state: "", allowModelChoice: false });
    });
    await withGateway({ plans: [{ tier: "PRO", state: "ACTIVE" }], plansStatus: 503 }, async () => {
      assert.equal(await fetchNexusPlan("fw_test_key"), null);
    });
  });

  test("NEXUS_PLAN_CATALOG_FILTER=0 turns the check off", () => {
    process.env.NEXUS_PLAN_CATALOG_FILTER = "0";
    try {
      assert.equal(planTierLimitsCatalogToAuto("PRO"), false);
      assert.equal(planTierLimitsCatalogToAuto(null), false);
    } finally {
      delete process.env.NEXUS_PLAN_CATALOG_FILTER;
    }
  });
});
