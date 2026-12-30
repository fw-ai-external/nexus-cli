import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { isModelEnabledOnAccount } from "../../lib/fireworks/model-access.mjs";
import { loadServerlessCatalog, selectCodingPickerModels } from "../../lib/fireworks/models.mjs";
import { lookupFireworksPricing } from "../../lib/fireworks/pricing.mjs";
import { setServerlessCatalogSnapshot } from "../../lib/fireworks/serverless-catalog-cache.mjs";

import { mockServerlessModel, withTempHomeEnv } from "../helpers.mjs";

const HIDDEN = ["deepseek-v4p1-flash", "deepseek-v4p1-flash-1017", "ember-1", "glm-5p3", "kimi-k3", "minimax-m3", "minimax-m3p1-flash"];
const HIDDEN_FAST = ["glm-5p3", "kimi-k3"];

function row(slug, mode = "standard", overrides = {}) {
  return mockServerlessModel({
    id: `accounts/fireworks/models/${slug}`,
    display_name: slug,
    serverless_mode: mode,
    ...(mode === "standard" ? {} : { usage_identifier: `accounts/fireworks/routers/${slug}-${mode}` }),
    use_cases: ["coding"],
    ...overrides,
  });
}

function selectedModes(rows, options) {
  return selectCodingPickerModels(rows, options).map((model) => `${model.id.split("/").at(-1)}:${model.serverless_mode}`);
}

describe("models left out of the default picker", () => {
  for (const slug of HIDDEN) {
    test(`${slug} is left out, tagged or not`, () => {
      assert.deepEqual(selectedModes([row(slug), row(slug, "spot"), row("example-model")]), ["example-model:standard"]);
      assert.deepEqual(
        selectedModes([row(slug, "standard", { use_cases: undefined }), row("example-model", "standard", { use_cases: undefined })]),
        ["example-model:standard"],
      );
    });
  }

  test("a longer slug that starts with a hidden one stays", () => {
    assert.deepEqual(selectedModes([row("glm-5p3"), row("glm-5p3-flash")]), ["glm-5p3-flash:standard"]);
  });

  for (const slug of HIDDEN) {
    const fastHidden = HIDDEN_FAST.includes(slug);
    test(`${slug} keeps its Ultra-fast, Flex and US router rows and ${fastHidden ? "loses" : "keeps"} its Fast row`, () => {
      const us = `accounts/fireworks/routers/${slug}-us`;
      const rows = [
        row(slug),
        row(slug, "standard", { usage_identifier: us }),
        row(slug, "fast"),
        row(slug, "ultrafast", { use_cases: undefined }),
        row(slug, "flex", { use_cases: undefined }),
      ];
      const kept = [`${slug}:standard`, ...(fastHidden ? [] : [`${slug}:fast`]), `${slug}:ultrafast`];
      assert.deepEqual(selectedModes(rows), kept);
      assert.equal(selectCodingPickerModels(rows)[0].usage_identifier, us);
      assert.deepEqual(selectedModes(rows, { allowFlex: true }), [...kept, `${slug}:flex`]);
    });
  }

  test("a hidden model's alias leaves the list with it, and both stay pinnable and priced", async () => {
    const data = [
      row("glm-5p3", "standard", { aliases: ["accounts/fireworks/routers/glm-latest"] }),
      row("glm-5p3", "fast", { aliases: ["accounts/fireworks/routers/glm-fast-latest"] }),
    ];
    const previousFetch = globalThis.fetch;
    const previousTier = process.env.NEXUS_TEST_PLAN_TIER;
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ object: "list", data }) });
    process.env.NEXUS_TEST_PLAN_TIER = "ENTERPRISE";
    try {
      await withTempHomeEnv("hidden-picker-models-", async () => {
        setServerlessCatalogSnapshot(null);
        const { catalog, accountModelIds } = await loadServerlessCatalog({ apiKey: "fw_test_key", refresh: true });
        const listed = catalog.map((entry) => entry.shortId);
        for (const id of ["glm-5p3", "glm-latest", "glm-5p3-fast", "glm-fast-latest"]) {
          assert.ok(!listed.includes(id), `${id} is not listed`);
          assert.equal(isModelEnabledOnAccount(id, catalog, accountModelIds), true, `${id} stays pinnable`);
        }
        assert.equal(lookupFireworksPricing("accounts/fireworks/models/glm-5p3")?.input, 1.4);
      });
    } finally {
      globalThis.fetch = previousFetch;
      if (previousTier === undefined) delete process.env.NEXUS_TEST_PLAN_TIER;
      else process.env.NEXUS_TEST_PLAN_TIER = previousTier;
      setServerlessCatalogSnapshot(null);
    }
  });
});
