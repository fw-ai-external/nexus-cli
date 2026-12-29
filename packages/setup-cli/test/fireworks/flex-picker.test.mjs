import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  buildServerlessCatalogSnapshot,
  loadServerlessCatalog,
  preferLatestAliases,
  registerableModelIds,
  selectCodingPickerModels,
} from "../../lib/fireworks/models.mjs";
import { lookupFireworksPricing } from "../../lib/fireworks/pricing.mjs";
import {
  SERVING_TIER_LABELS,
  isFlexEntry,
  isModeRouterOf,
  isRouterShortId,
  pricingMatchesModelRefTier,
  resolveRouterEntryDisplayName,
} from "../../lib/fireworks/model-specs.mjs";
import { catalogWithAutoEntry, organizeCatalogForDisplay } from "../../lib/fireworks/model-list.mjs";
import { fireworksModelPickerDescription } from "../../lib/harnesses/claude/picker-labels.mjs";
import { expireCatalogCache, setServerlessCatalogSnapshot } from "../../lib/fireworks/serverless-catalog-cache.mjs";
import { Dashboard, ModelIndex } from "../../lib/harnesses/claude/usage/meter.mjs";
import { parseClaudeUsageLog } from "../../lib/harnesses/claude/usage/report.mjs";

import { isSameModel } from "../../lib/harnesses/pi/nexus-extension/index.js";

import { mockServerlessModel, withTempHomeEnv } from "../helpers.mjs";

const MODEL = "accounts/fireworks/models/example-coding-model";
const OLDER_MODEL = "accounts/fireworks/models/example-coding-model-0101";
const CHAT_MODEL = "accounts/fireworks/models/example-chat-model";
const FLEX_ROUTER = "accounts/fireworks/routers/example-coding-model-flex";
const OLDER_FLEX_ROUTER = "accounts/fireworks/routers/example-coding-model-0101-flex";
const FLEX_SPOT_ROUTER = "accounts/fireworks/routers/example-coding-model-flex-spot";

const FLEX_PRICING = [
  { sku: "LLM input tokens (uncached)", amount: "0.7", unit: "1M tokens" },
  { sku: "LLM input tokens (cached)", amount: "0.07", unit: "1M tokens" },
  { sku: "LLM output tokens", amount: "2.2", unit: "1M tokens" },
];

function flexRow(model, router, overrides = {}) {
  return mockServerlessModel({
    id: model,
    display_name: "Example Coding Model",
    serverless_mode: "flex",
    usage_identifier: router,
    pricing: FLEX_PRICING,
    ...overrides,
  });
}

function catalogRows() {
  return [
    mockServerlessModel({ id: MODEL, display_name: "Example Coding Model", use_cases: ["coding"] }),
    flexRow(MODEL, FLEX_ROUTER),
    flexRow(MODEL, FLEX_SPOT_ROUTER, { serverless_mode: "flex-spot" }),
    mockServerlessModel({ id: OLDER_MODEL, display_name: "Example Coding Model 0101", use_cases: ["coding"] }),
    flexRow(OLDER_MODEL, OLDER_FLEX_ROUTER, { display_name: "Example Coding Model 0101" }),
    mockServerlessModel({ id: CHAT_MODEL, display_name: "Example Chat Model", use_cases: ["chat"] }),
    flexRow(CHAT_MODEL, "accounts/fireworks/routers/example-chat-model-flex", { display_name: "Example Chat Model" }),
  ];
}

const usageIds = (rows) => rows.map((row) => row.usage_identifier).filter(Boolean);

async function withEnv(overrides, fn) {
  const previous = Object.fromEntries(Object.keys(overrides).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** Load the catalog from `rows` under a temp HOME with the given test plan. */
async function loadWithPlan(plan, rows, fn) {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ object: "list", data: rows }) });
  setServerlessCatalogSnapshot(null);
  try {
    await withTempHomeEnv("nexus-flex-picker-", () => withEnv({
      NEXUS_TEST_PLAN_TIER: plan.tier,
      NEXUS_TEST_PLAN_STATE: plan.state,
      NEXUS_TEST_PLAN_ALLOW_MODEL_CHOICE: plan.allowModelChoice ? "1" : undefined,
      NEXUS_PLAN_CATALOG_FILTER: plan.catalogFilter,
    }, async () => fn(await loadServerlessCatalog({ apiKey: "fw_test_key", refresh: true }))));
  } finally {
    globalThis.fetch = previousFetch;
    setServerlessCatalogSnapshot(null);
  }
}

describe("Flex routers in the coding picker", () => {
  test("selectCodingPickerModels lists a Flex row only with allowFlex, and only for a coding base model", () => {
    const rows = catalogRows();
    assert.deepEqual(usageIds(selectCodingPickerModels(rows, { allowFlex: true })), [FLEX_ROUTER, OLDER_FLEX_ROUTER]);
    for (const options of [undefined, {}, { allowFlex: false }, { allowFlex: "1" }, { allowFlex: 1 }]) {
      assert.deepEqual(usageIds(selectCodingPickerModels(rows, options)), [], JSON.stringify(options));
    }
  });

  test("selectCodingPickerModels never lists Flex Spot, tagged coding or not", () => {
    const rows = [
      ...catalogRows(),
      flexRow(OLDER_MODEL, "accounts/fireworks/routers/example-coding-model-0101-flex-spot", {
        serverless_mode: "flex-spot",
        use_cases: ["coding"],
      }),
    ];
    const selected = selectCodingPickerModels(rows, { allowFlex: true });
    assert.equal(selected.some((row) => row.serverless_mode === "flex-spot"), false);
  });

  test("selectCodingPickerModels gates Flex in a catalog without use_cases tags too", () => {
    const rows = [
      mockServerlessModel({ id: MODEL }),
      flexRow(MODEL, FLEX_ROUTER),
      flexRow(MODEL, FLEX_SPOT_ROUTER, { serverless_mode: "flex-spot" }),
    ];
    assert.deepEqual(usageIds(selectCodingPickerModels(rows)), []);
    assert.deepEqual(usageIds(selectCodingPickerModels(rows, { allowFlex: true })), [FLEX_ROUTER]);
  });

  test("the catalog offers Flex routers, at Flex rates, on a plan that allows model choice", async () => {
    await loadWithPlan({ tier: "PRO", allowModelChoice: true }, catalogRows(), async (loaded) => {
      const ids = loaded.catalog.map((entry) => entry.id);
      assert.ok(ids.includes(FLEX_ROUTER));
      assert.ok(ids.includes(OLDER_FLEX_ROUTER));
      assert.equal(ids.includes(FLEX_SPOT_ROUTER), false);
      const flex = loaded.catalog.find((entry) => entry.id === FLEX_ROUTER);
      assert.equal(flex.displayName, "Example Coding Model Flex");
      const pricing = lookupFireworksPricing(FLEX_ROUTER);
      assert.deepEqual([pricing.input, pricing.cachedInput, pricing.output, pricing.tier], [0.7, 0.07, 2.2, "flex"]);
      assert.equal(lookupFireworksPricing(MODEL).input, 1.4, "the bare model keeps its standard rate");
      assert.match(fireworksModelPickerDescription(FLEX_ROUTER), /Flex tier/);

      const registered = registerableModelIds(loaded.catalog);
      assert.ok(registered.includes(FLEX_ROUTER));
      assert.ok(registered.includes(OLDER_FLEX_ROUTER), "an older model's Flex router is not collapsed away");
      assert.equal(registered.includes(FLEX_SPOT_ROUTER), false);

      const section = organizeCatalogForDisplay(catalogWithAutoEntry(loaded.catalog))
        .find((entry) => entry.title === "FLEX ROUTERS");
      assert.deepEqual(section.entries.map((entry) => entry.shortId), [
        "example-coding-model-0101-flex",
        "example-coding-model-flex",
      ]);
    });
  });

  test("the catalog leaves Flex out unless the plan allows model choice", async () => {
    const plans = [
      { tier: "ENTERPRISE" },
      { tier: "" },
      { tier: "PRO", allowModelChoice: true, state: "EXPIRED", expectPricing: false },
      { tier: "PRO", allowModelChoice: true, catalogFilter: "0", state: "EXPIRED" },
      { tier: "UNAVAILABLE", allowModelChoice: true },
    ];
    for (const plan of plans) {
      await loadWithPlan(plan, catalogRows(), async (loaded) => {
        const flex = loaded.catalog.filter((entry) => /-flex(-spot)?$/.test(entry.shortId));
        assert.deepEqual(flex, [], JSON.stringify(plan));
        assert.equal(
          organizeCatalogForDisplay(catalogWithAutoEntry(loaded.catalog)).some((entry) => entry.title === "FLEX ROUTERS"),
          false,
          JSON.stringify(plan),
        );
        if (plan.expectPricing !== false) {
          assert.equal(lookupFireworksPricing(FLEX_ROUTER)?.tier, "flex", `a typed Flex id keeps its own rate: ${JSON.stringify(plan)}`);
        }
      });
    }
  });

  test("a catalog without use_cases tags still prices a typed Flex id the picker left out", async () => {
    const untagged = [
      mockServerlessModel({ id: MODEL, display_name: "Example Coding Model" }),
      flexRow(MODEL, FLEX_ROUTER),
    ];
    await loadWithPlan({ tier: "" }, untagged, async (loaded) => {
      assert.deepEqual(loaded.catalog.filter(isFlexEntry), []);
      assert.equal(lookupFireworksPricing(FLEX_ROUTER)?.tier, "flex");
    });
  });

  test("a row without a serving mode is gated by its router slug", () => {
    const rows = [
      mockServerlessModel({ id: MODEL, display_name: "Example Coding Model", use_cases: ["coding"] }),
      flexRow(MODEL, FLEX_ROUTER, { serverless_mode: undefined, use_cases: ["coding"] }),
      flexRow(MODEL, FLEX_SPOT_ROUTER, { serverless_mode: undefined, use_cases: ["coding"] }),
    ];
    const usageIds = (selected) => selected.map((row) => row.usage_identifier ?? "");
    assert.deepEqual(usageIds(selectCodingPickerModels(rows)).filter(Boolean), []);
    assert.deepEqual(usageIds(selectCodingPickerModels(rows, { allowFlex: true })).filter(Boolean), [FLEX_ROUTER]);
  });

  test("tags carried only by gated Flex rows still filter the picker to coding models", () => {
    const rows = [
      mockServerlessModel({ id: CHAT_MODEL, display_name: "Example Chat Model" }),
      flexRow(MODEL, FLEX_ROUTER, { use_cases: ["coding"] }),
    ];
    assert.deepEqual(selectCodingPickerModels(rows), []);
  });

  test("a Flex router with no Flex rate shows no rate instead of its base model's", () => withTempHomeEnv("nexus-flex-picker-", () => {
    const base = "accounts/fireworks/models/deepseek-v4-pro";
    const router = "accounts/fireworks/routers/deepseek-v4-pro-flex";
    setServerlessCatalogSnapshot(buildServerlessCatalogSnapshot([
      mockServerlessModel({ id: base, display_name: "DeepSeek V4 Pro", use_cases: ["coding"] }),
      flexRow(base, router, { display_name: "DeepSeek V4 Pro", pricing: [] }),
      flexRow(base, `${router}-spot`, {
        display_name: "DeepSeek V4 Pro",
        serverless_mode: "flex-spot",
        pricing: [],
      }),
    ]));
    try {
      assert.ok(lookupFireworksPricing(base), "the base model is priced");
      assert.equal(lookupFireworksPricing(router), null);
      assert.equal(lookupFireworksPricing(`${router}-spot`), null);
    } finally {
      setServerlessCatalogSnapshot(null);
    }
  }));

  test("an untagged Ultra-fast router stays listed when its model's coding tag sits on a gated Flex row", () => {
    const ultrafastRouter = "accounts/fireworks/routers/example-coding-model-ultrafast";
    const rows = [
      mockServerlessModel({ id: MODEL, display_name: "Example Coding Model", use_cases: [] }),
      flexRow(MODEL, ultrafastRouter, { serverless_mode: "ultrafast" }),
      flexRow(MODEL, FLEX_ROUTER, { use_cases: ["coding"] }),
    ];
    assert.deepEqual(
      selectCodingPickerModels(rows).map((row) => row.usage_identifier ?? "").filter(Boolean),
      [ultrafastRouter],
    );
  });

  test("a plan lookup that fails after an eligible one stops offering the cached Flex routers", async () => {
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ object: "list", data: catalogRows() }) });
    setServerlessCatalogSnapshot(null);
    const load = (plan) => withEnv({
      NEXUS_TEST_PLAN_TIER: plan.tier,
      NEXUS_TEST_PLAN_STATE: undefined,
      NEXUS_TEST_PLAN_ALLOW_MODEL_CHOICE: plan.allowModelChoice ? "1" : undefined,
      NEXUS_PLAN_CATALOG_FILTER: undefined,
    }, () => loadServerlessCatalog({ apiKey: "fw_test_key", refresh: true }));
    const flexIds = (catalog) => catalog.filter((entry) => /-flex(-spot)?$/.test(entry.shortId)).map((entry) => entry.id).sort();
    try {
      await withTempHomeEnv("nexus-flex-picker-", async (home) => {
        const eligible = await load({ tier: "PRO", allowModelChoice: true });
        assert.deepEqual(flexIds(eligible.catalog), [OLDER_FLEX_ROUTER, FLEX_ROUTER]);

        expireCatalogCache(home);
        const stale = await load({ tier: "UNAVAILABLE" });
        assert.equal(stale.source, "stale");
        assert.deepEqual(flexIds(stale.catalog), []);
        assert.deepEqual(registerableModelIds(stale.catalog).filter((id) => id.includes("-flex")), []);
        assert.ok(stale.catalog.some((entry) => entry.id === MODEL), "the rest of the cached catalog stays");
        assert.equal(lookupFireworksPricing(FLEX_ROUTER)?.tier, "flex", "a typed Flex id keeps its cached rate");
        assert.ok(stale.accountModelIds.includes(FLEX_ROUTER), "a typed Flex id stays accepted");
      });
    } finally {
      globalThis.fetch = previousFetch;
      setServerlessCatalogSnapshot(null);
    }
  });

  test("a Flex or Flex Spot alias on a standard row is not listed unless that mode is", () => withTempHomeEnv("nexus-flex-picker-", () => {
    const latest = "accounts/fireworks/routers/example-latest";
    const rows = [
      mockServerlessModel({
        id: MODEL,
        display_name: "Example Coding Model",
        use_cases: ["coding"],
        aliases: [latest, FLEX_ROUTER, FLEX_SPOT_ROUTER],
      }),
      flexRow(MODEL, FLEX_ROUTER),
      flexRow(MODEL, FLEX_SPOT_ROUTER, { serverless_mode: "flex-spot" }),
    ];
    const ids = (options) => buildServerlessCatalogSnapshot(selectCodingPickerModels(rows, options)).entries.map((entry) => entry.id);
    assert.deepEqual(ids(), [MODEL, latest]);
    assert.deepEqual(ids({ allowFlex: true }), [MODEL, FLEX_ROUTER, latest]);
    const typed = buildServerlessCatalogSnapshot(rows);
    assert.equal(typed.pricingById.get(FLEX_ROUTER)?.tier, "flex");
    assert.equal(typed.pricingById.get(FLEX_SPOT_ROUTER)?.tier, "flex-spot");
  }));

  test("a Flex router without the -flex slug is priced at its own Flex rate, or not at all", () => withTempHomeEnv("nexus-flex-picker-", () => {
    const renamed = "accounts/fireworks/routers/example-renamed";
    const standard = mockServerlessModel({ id: MODEL, display_name: "Example Coding Model", use_cases: ["coding"] });
    try {
      setServerlessCatalogSnapshot(buildServerlessCatalogSnapshot([standard, flexRow(MODEL, renamed)]));
      for (const ref of [renamed, "example-renamed"]) {
        assert.equal(lookupFireworksPricing(ref)?.input, 0.7, ref);
        assert.equal(lookupFireworksPricing(ref)?.tier, "flex", ref);
      }
      assert.equal(lookupFireworksPricing(MODEL)?.input, 1.4);

      setServerlessCatalogSnapshot(buildServerlessCatalogSnapshot([standard, flexRow(MODEL, renamed, { pricing: [] })]));
      assert.equal(lookupFireworksPricing(renamed), null);
      assert.equal(lookupFireworksPricing(MODEL)?.input, 1.4);
    } finally {
      setServerlessCatalogSnapshot(null);
    }
  }));

  test("a -flex row without a serving mode neither prices nor offers the bare model", () => withTempHomeEnv("nexus-flex-picker-", () => {
    const latest = "accounts/fireworks/routers/example-latest";
    const standard = mockServerlessModel({
      id: MODEL,
      display_name: "Example Coding Model",
      use_cases: ["coding"],
      aliases: [latest],
    });
    const modeless = flexRow(MODEL, FLEX_ROUTER, { serverless_mode: undefined, use_cases: ["coding"] });
    for (const rows of [[standard, modeless], [modeless, standard]]) {
      const snapshot = buildServerlessCatalogSnapshot(rows);
      assert.equal(snapshot.pricingById.get(MODEL)?.input, 1.4);
      assert.equal(snapshot.pricingById.get(latest)?.input, 1.4);
      assert.equal(snapshot.pricingById.get(FLEX_ROUTER)?.input, 0.7);
      assert.equal(snapshot.pricingById.get(FLEX_ROUTER)?.tier, "flex");
    }
    const flexOnly = buildServerlessCatalogSnapshot([modeless]);
    assert.deepEqual(flexOnly.entries.map((entry) => entry.id), [FLEX_ROUTER]);
    assert.equal(flexOnly.pricingById.has(MODEL), false);
  }));

  test("a row that names the standard mode is standard whatever its router slug", () => {
    const row = flexRow(MODEL, FLEX_ROUTER, { serverless_mode: "standard", use_cases: ["coding"] });
    assert.deepEqual(selectCodingPickerModels([row]), [row]);
  });

  test("a Flex call split across transcript records is priced at the Flex rate in either order", () => withTempHomeEnv("nexus-flex-picker-", () => withEnv({
    NEXUS_TEST_PLAN_TIER: undefined,
    NEXUS_ULTRAFAST_STANDARD_PRICING: undefined,
  }, () => {
    const usage = { input_tokens: 1_000_000, output_tokens: 0 };
    const request = { type: "assistant", requestedModel: FLEX_ROUTER, message: { id: "m1", model: MODEL } };
    const answer = { type: "assistant", message: { id: "m1", model: MODEL, usage } };
    const prompt = { type: "user", message: { content: "go" } };
    setServerlessCatalogSnapshot(buildServerlessCatalogSnapshot([
      mockServerlessModel({ id: MODEL, display_name: "Example Coding Model", use_cases: ["coding"] }),
      flexRow(MODEL, FLEX_ROUTER),
    ]));
    try {
      const orders = [
        [request, answer],
        [answer, request],
        [{ ...request, message: { ...request.message, usage } }],
      ];
      for (const records of orders) {
        const [row] = parseClaudeUsageLog([prompt, ...records].map((record) => JSON.stringify(record)).join("\n"));
        assert.equal(row.cost, 0.7, `report: ${records.length} record(s), request first: ${records[0] === request}`);
        const meter = new Dashboard("/example.jsonl", new ModelIndex());
        for (const record of [prompt, ...records]) {
          meter.feed(record);
        }
        assert.equal(meter.cur.tally.cost, 0.7, `meter: ${records.length} record(s), request first: ${records[0] === request}`);
      }
      const [standardRow] = parseClaudeUsageLog([prompt, answer].map((record) => JSON.stringify(record)).join("\n"));
      assert.equal(standardRow.cost, 1.4, "a call with no Flex request keeps the standard rate");
    } finally {
      setServerlessCatalogSnapshot(null);
    }
  })));

  test("Pi treats a Flex router and the model it serves as the same model", () => {
    assert.equal(isSameModel("example-coding-model-flex", "example-coding-model"), true);
    assert.equal(isSameModel("example-coding-model-flex", "example-chat-model"), false);
  });

  test("a model listed only through Flex is not offered by its bare id", () => withTempHomeEnv("nexus-flex-picker-", () => {
    const rows = selectCodingPickerModels([
      flexRow(MODEL, FLEX_ROUTER, { use_cases: ["coding"] }),
    ], { allowFlex: true });
    assert.deepEqual(buildServerlessCatalogSnapshot(rows).entries.map((entry) => entry.id), [FLEX_ROUTER]);
  }));

  test("preferLatestAliases keeps every Flex router beside the -latest alias of its family", () => {
    const entry = (shortId, extra = {}) => ({
      id: `accounts/fireworks/${shortId.endsWith("-latest") || extra.serverlessMode ? "routers" : "models"}/${shortId}`,
      shortId,
      displayName: shortId,
      kind: "serverless",
      ...extra,
    });
    const catalog = [
      entry("example-latest", { baseModelId: "accounts/fireworks/models/example-5p3" }),
      entry("example-5p3"),
      entry("example-5p2"),
      entry("example-5p3-flex", { serverlessMode: "flex", baseModelId: "accounts/fireworks/models/example-5p3" }),
      entry("example-5p2-flex", { serverlessMode: "flex", baseModelId: "accounts/fireworks/models/example-5p2" }),
    ];
    assert.deepEqual(preferLatestAliases(catalog).map((kept) => kept.shortId), [
      "example-latest",
      "example-5p3-flex",
      "example-5p2-flex",
    ]);
  });

  test("the Flex section lists Flex routers once and no other section repeats them", () => {
    const router = (shortId, extra = {}) => ({
      id: `accounts/fireworks/routers/${shortId}`,
      shortId,
      displayName: shortId,
      kind: "serverless",
      baseModelId: "accounts/fireworks/models/example-5p3",
      ...extra,
    });
    const sections = organizeCatalogForDisplay([
      router("example-latest"),
      router("example-fast-latest"),
      router("example-5p3-flex", { serverlessMode: "flex" }),
      router("example-5p3-flex-spot", { serverlessMode: "flex-spot" }),
      { id: "accounts/fireworks/models/example-5p3", shortId: "example-5p3", displayName: "Example 5.3", kind: "serverless" },
    ]);
    const titlesListing = (shortId) => sections
      .filter((section) => section.entries.some((entry) => entry.shortId === shortId))
      .map((section) => section.title);
    assert.deepEqual(titlesListing("example-5p3-flex"), ["FLEX ROUTERS"]);
    assert.deepEqual(titlesListing("example-5p3-flex-spot"), []);
    assert.deepEqual(titlesListing("example-latest"), ["LATEST ROUTERS"]);
  });
});

describe("Flex serving tier", () => {
  test("Flex has a tier label and a router name", () => {
    assert.equal(SERVING_TIER_LABELS.flex, "Flex");
    assert.equal(resolveRouterEntryDisplayName("accounts/fireworks/routers/example-5p3-flex", "Example 5.3"), "Example 5.3 Flex");
    assert.equal(resolveRouterEntryDisplayName("accounts/fireworks/routers/example-5p3-flex", "Example 5.3 Flex"), "Example 5.3 Flex");
    assert.equal(
      resolveRouterEntryDisplayName("accounts/fireworks/routers/example-renamed", "Example 5.3", { pricingTier: "flex" }),
      "Example 5.3 Flex",
    );
    assert.equal(
      resolveRouterEntryDisplayName("accounts/fireworks/routers/example-5p3-flex-spot", "Example 5.3", { pricingTier: "flex-spot" }),
      "Example 5.3",
      "Flex Spot is not labelled Flex",
    );
  });

  test("isFlexEntry reads the serving mode first and the slug only without one", () => {
    assert.equal(isFlexEntry({ shortId: "example-renamed", serverlessMode: "flex" }), true);
    assert.equal(isFlexEntry({ shortId: "example-5p3-flex" }), true);
    assert.equal(isFlexEntry({ shortId: "example-5p3-flex", serverlessMode: "" }), true);
    assert.equal(isFlexEntry({ shortId: "example-5p3-flex-spot", serverlessMode: "flex-spot" }), false);
    assert.equal(isFlexEntry({ shortId: "example-5p3-flex-spot" }), false);
    assert.equal(isFlexEntry({ shortId: "example-5p3-flex", serverlessMode: "standard" }), false);
    assert.equal(isFlexEntry({ shortId: "example-5p3" }), false);
    assert.equal(isFlexEntry(null), false);
  });

  test("Flex and Flex Spot slugs are routers, each priced only by its own tier", () => {
    assert.equal(isRouterShortId("example-5p3-flex"), true);
    assert.equal(isRouterShortId("example-5p3-flex-spot"), true);
    const rate = (tier) => ({ input: 1, output: 2, tier });
    assert.equal(pricingMatchesModelRefTier("example-5p3-flex", rate("flex")), true);
    assert.equal(pricingMatchesModelRefTier("example-5p3-flex-spot", rate("flex-spot")), true);
    for (const tier of ["standard", "fast", "spot", "flex-spot", undefined]) {
      assert.equal(pricingMatchesModelRefTier("example-5p3-flex", rate(tier)), false, `flex ref, ${tier} rate`);
    }
    for (const tier of ["standard", "fast", "spot", "flex", undefined]) {
      assert.equal(pricingMatchesModelRefTier("example-5p3-flex-spot", rate(tier)), false, `flex-spot ref, ${tier} rate`);
    }
    assert.equal(pricingMatchesModelRefTier("example-5p3", rate("flex")), false);
    assert.equal(pricingMatchesModelRefTier("example-5p3-spot", rate("spot")), true);
  });

  test("a Flex router is a mode router of the model it serves", () => {
    setServerlessCatalogSnapshot(null);
    assert.equal(isModeRouterOf("example-5p3-flex", "example-5p3"), true);
    assert.equal(isModeRouterOf("example-5p3-flex", "example-5p2"), false);
    assert.equal(isModeRouterOf("example-5p3-flex-spot", "example-5p3"), false);
  });
});
