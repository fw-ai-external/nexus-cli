import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import { isModelEnabledOnAccount } from "../../lib/fireworks/model-access.mjs";
import { findLoraAddonEntry, shortFireworksModelName, shortFireworksModelRef } from "../../lib/fireworks/model-id.mjs";
import { assertRequestedModelsServable } from "../../lib/fireworks/model-servability.mjs";
import { loadServerlessCatalog, preferLatestAliases, registerableModelIds } from "../../lib/fireworks/models.mjs";
import { lookupFireworksPricing } from "../../lib/fireworks/pricing.mjs";
import {
  getServerlessCatalogSnapshot,
  lookupCachedContextLength,
  lookupCachedSupportsTools,
  setServerlessCatalogSnapshot,
} from "../../lib/fireworks/serverless-catalog-cache.mjs";
import { buildCodexCatalogFromSnapshot } from "../../lib/harnesses/codex/catalog.mjs";

import { mockServerlessModel, withTempHomeEnv } from "../helpers.mjs";

const SLUG = "ultramarine-1p5-flash";
const FULL = `accounts/fireworks/models/${SLUG}`;
const BASE = "accounts/fireworks/models/inkling-2-small";
const KEY = "fw_test_key";

function row(id, overrides = {}) {
  return mockServerlessModel({ id, display_name: id.split("/").at(-1), use_cases: ["coding"], ...overrides });
}

async function withCatalog(data, run, { planTier = "ENTERPRISE" } = {}) {
  const previousFetch = globalThis.fetch;
  const previousTier = process.env.NEXUS_TEST_PLAN_TIER;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ object: "list", data }) });
  process.env.NEXUS_TEST_PLAN_TIER = planTier;
  try {
    await withTempHomeEnv("lora-addon-picker-", async () => {
      setServerlessCatalogSnapshot(null);
      await run(await loadServerlessCatalog({ apiKey: KEY, refresh: true }));
    });
  } finally {
    globalThis.fetch = previousFetch;
    if (previousTier === undefined) delete process.env.NEXUS_TEST_PLAN_TIER;
    else process.env.NEXUS_TEST_PLAN_TIER = previousTier;
  }
}

describe("LoRA add-on in the default picker", () => {
  afterEach(() => setServerlessCatalogSnapshot(null));

  test("is listed under its full name with its own rates and its base model's limits", async () => {
    await withCatalog([row(BASE, { context_length: 262_144 }), row("accounts/fireworks/models/example-model")], ({ catalog, accountModelIds }) => {
      const entry = catalog.find((candidate) => candidate.id === FULL);
      assert.deepEqual(
        { shortId: entry?.shortId, displayName: entry?.displayName },
        { shortId: FULL, displayName: "Ultramarine 1.5 Flash" },
      );
      assert.ok(accountModelIds.includes(FULL));
      const pricing = lookupFireworksPricing(FULL);
      assert.deepEqual(
        { input: pricing?.input, cachedInput: pricing?.cachedInput, output: pricing?.output },
        { input: 0.3, cachedInput: 0.03, output: 1 },
      );
      assert.equal(lookupCachedContextLength(FULL), 262_144);
      assert.equal(lookupCachedSupportsTools(FULL), true);
    });
  });

  test("registers and is written by its full name, and still shortens for display", async () => {
    await withCatalog([row(BASE)], ({ catalog }) => {
      assert.ok(registerableModelIds(catalog).includes(FULL));
      assert.ok(preferLatestAliases(catalog).some((entry) => entry.id === FULL));
      assert.equal(shortFireworksModelRef(FULL), FULL);
      assert.equal(shortFireworksModelRef(`${FULL}[1m]`), `${FULL}[1m]`);
      assert.equal(shortFireworksModelRef(BASE), "inkling-2-small");
      assert.equal(shortFireworksModelName(FULL), SLUG);
    });
  });

  test("a typed slug or full name resolves to the full name once the add-on lookup admits it", async () => {
    await withCatalog([row(BASE)], async ({ catalog, accountModelIds }) => {
      assert.equal(isModelEnabledOnAccount(SLUG, catalog, accountModelIds), true);
      const lookups = [];
      globalThis.fetch = async (url) => {
        lookups.push(new URL(String(url)).pathname);
        return Response.json({ name: FULL, kind: "HF_PEFT_ADDON", public: true, state: "READY" });
      };
      assert.deepEqual(
        await assertRequestedModelsServable(
          [SLUG, FULL, `${SLUG}[1m]`, `accounts/fireworks/Models/${SLUG}`, "inkling-2-small", ""],
          { apiKey: KEY },
        ),
        [FULL, FULL, `${FULL}[1m]`, FULL, "inkling-2-small", ""],
      );
      assert.ok(lookups.length > 0 && lookups.every((pathname) => pathname === `/v1/accounts/fireworks/models/${SLUG}`));
    });
  });

  test("an explicit choice is refused when the gateway refuses the add-on", async () => {
    await withCatalog([row(BASE)], async () => {
      globalThis.fetch = async () => Response.json({}, { status: 403 });
      await assert.rejects(
        assertRequestedModelsServable([SLUG], { apiKey: KEY }),
        /Model "ultramarine-1p5-flash" is in the model list, but this account can't use it\. /,
      );
    });
  });

  test("a refused add-on keeps the failed-refresh note", async () => {
    await withCatalog([row(BASE)], async () => {
      globalThis.fetch = async (url) => {
        if (new URL(String(url)).pathname.endsWith(`/models/${SLUG}`)) return Response.json({}, { status: 403 });
        throw new Error("offline");
      };
      await assert.rejects(
        assertRequestedModelsServable([SLUG, "example-absent-model"], { apiKey: KEY }),
        /Model "ultramarine-1p5-flash" is in the model list, but this account can't use it\. .*Nexus couldn't refresh the model list: /s,
      );
    });
  });

  test("the row matches a typed slug, a full name and a [1m] variant", () => {
    const entries = [{ id: BASE }, { id: FULL, loraAddon: true }];
    for (const typed of [SLUG, FULL, `${SLUG}[1m]`, `${FULL}[1m]`, `accounts/fireworks/Models/${SLUG}`]) {
      assert.equal(findLoraAddonEntry(entries, typed)?.id, FULL, typed);
    }
    assert.equal(findLoraAddonEntry(entries, "inkling-2-small"), undefined);
    assert.equal(findLoraAddonEntry(entries, `accounts/fireworks/routers/${SLUG}`), undefined);
  });

  test("Codex gets a catalog row whose slug is the full name", async () => {
    await withCatalog([row(BASE)], () => {
      const { models } = buildCodexCatalogFromSnapshot(getServerlessCatalogSnapshot(), []);
      const codexRow = models.find((model) => model.display_name === "Ultramarine 1.5 Flash");
      assert.equal(codexRow?.slug, FULL);
      assert.equal(codexRow?.auto_review_model_override, FULL);
      assert.ok(models.some((model) => model.slug === "inkling-2-small"));
    });
  });

  test("is left out on a plan limited to auto", async () => {
    await withCatalog([row(BASE)], ({ catalog, accountModelIds }) => {
      assert.ok(!catalog.some((entry) => entry.id === FULL));
      assert.ok(!accountModelIds.includes(FULL));
    }, { planTier: "PRO" });
  });

  test("is left out when the account lacks the base model", async () => {
    await withCatalog([row("accounts/fireworks/models/example-model")], ({ catalog, accountModelIds }) => {
      assert.ok(!catalog.some((entry) => entry.id === FULL));
      assert.ok(!accountModelIds.includes(FULL));
    });
  });
});
