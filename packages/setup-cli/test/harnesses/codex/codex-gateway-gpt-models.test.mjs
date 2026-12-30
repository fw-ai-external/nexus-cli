import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { scopedCacheFilePath } from "../../../lib/fireworks/serverless-catalog-cache.mjs";
import { codexCatalogPath } from "../../../lib/harnesses/codex/core.mjs";
import {
  codexOpenaiModelIds,
  isCodexOpenaiModelSlug,
  missingCodexSignInRows,
} from "../../../lib/harnesses/codex/catalog.mjs";
import {
  cachedCodexGatewayGptIds,
  codexGatewayGptIds,
  refreshCodexGatewayGptModels,
  setCodexGatewayGptIdsForTests,
} from "../../../lib/harnesses/codex/gateway-gpt-models.mjs";
import { setCodexStockModelsForTests } from "../../../lib/harnesses/codex/stock-models.mjs";
import { runHarnessCommand } from "../../../lib/cli/commands/harness.mjs";
import { blockedConfiguredModels } from "../../../lib/fireworks/model-access.mjs";
import codex from "../../../lib/harnesses/codex/index.mjs";
import { globalConfigPath, writeGlobalConfig } from "../../../lib/config/global-config.mjs";
import { fetchBoundThirdPartyModels } from "../../../lib/fireworks/third-party-models.mjs";
import { refreshModelSources } from "../../../lib/system/finalize-install.mjs";
import { CAN_SYMLINK } from "../../platform.mjs";
import {
  FW_CODEX_KEY,
  mockServerlessModel,
  runFireconnect,
  seedServerlessCatalogCache,
  withoutEnvFireworksKey,
  withTempHome,
  withTempHomeEnv,
} from "../../helpers.mjs";

const SHIPPED = ["gpt-6.3-astra", "gpt-6-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-luna"];
const LISTED = ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-luna"];
const SIGN_IN = ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-luna"];
const GATEWAY_ONLY = "gpt-6.2-astra";
// The mock gateway lists provider models for keys marked "thirdparty".
const KEY = "fw_test_cataloged_thirdparty_key_01";

const row = (modelId, extra = {}) => ({ modelId, bound: false, providerType: "PROVIDER_TYPE_OPENAI", ...extra });

/** Answers the key check, then the provider-model lookup with `thirdParty()`. */
async function withGatewayAnswer(thirdParty, fn) {
  const previous = { optIn: process.env.NEXUS_TEST_THIRD_PARTY_MODELS, fetch: globalThis.fetch };
  const lookups = [];
  process.env.NEXUS_TEST_THIRD_PARTY_MODELS = "1";
  globalThis.fetch = async (url) => {
    const href = String(url);
    lookups.push(new URL(href));
    if (href.endsWith("/verifyApiKey")) {
      return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "acct-test" }), text: async () => "" };
    }
    return thirdParty();
  };
  setCodexGatewayGptIdsForTests(undefined);
  setCodexStockModelsForTests(null);
  try {
    await withTempHomeEnv("codex-gateway-gpt", (home) => fn(home, lookups));
  } finally {
    globalThis.fetch = previous.fetch;
    if (previous.optIn === undefined) delete process.env.NEXUS_TEST_THIRD_PARTY_MODELS;
    else process.env.NEXUS_TEST_THIRD_PARTY_MODELS = previous.optIn;
    setCodexGatewayGptIdsForTests(undefined);
    setCodexStockModelsForTests(undefined);
  }
}

const listing = (rows) => () => {
  const body = { thirdPartyModels: rows };
  return {
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
};

describe("codex gateway GPT models", () => {
  it("keeps the picker families, newest first, one row per id", () => {
    assert.deepEqual(codexGatewayGptIds([
      row("gpt-6-luna"),
      row("gpt-6.1-sol", { providerType: "PROVIDER_TYPE_BEDROCK" }),
      row("gpt-6.1-sol"),
      row("gpt-6.3-astra"),
      row("gpt-6.2-sol"),
      row("gpt-6.2-astra"),
      row("gpt-6-astra", { bound: true }),
      row("gpt-6-example"),
      row("gpt-6.3-astra[1m]"),
      row("gpt-6.3-astra-bedrock"),
      row("gpt-0-example"),
      row("claude-example-2"),
      row(""),
      null,
    ]), ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-astra", "gpt-6-luna"]);
    assert.deepEqual(codexGatewayGptIds(null), []);
    assert.deepEqual(codexGatewayGptIds({ thirdPartyModels: [] }), []);
  });

  it("rejects invalid options before migrating a legacy key or contacting the gateway", async () => {
    await withoutEnvFireworksKey(() => withGatewayAnswer(listing([]), async (home, lookups) => {
      await writeGlobalConfig(home, { apiKey: KEY });
      const config = globalConfigPath(home);
      const before = await readFile(config);
      await assert.rejects(
        runHarnessCommand({ harnessId: "codex", verb: "on" }, { home, skipInstallCheck: true, main: "firerouter" }),
        /--model firerouter is no longer supported/,
      );
      assert.equal(lookups.length, 0);
      assert.ok(before.equals(await readFile(config)));
    }));
  });

  it("uses only shipped sign-in IDs from the listing, including offline", async () => {
    await withGatewayAnswer(listing(LISTED.toReversed().map((id) => row(id))), async (_home, lookups) => {
      assert.deepEqual(codexOpenaiModelIds(), SHIPPED);
      assert.equal(await refreshCodexGatewayGptModels(KEY), true);
      assert.equal(lookups.at(-1).searchParams.get("boundOnly"), "false");
      assert.deepEqual(codexOpenaiModelIds(), SIGN_IN);
      assert.deepEqual(missingCodexSignInRows([{ slug: "gpt-6.3-astra" }]), SIGN_IN.slice(1));
      assert.equal(isCodexOpenaiModelSlug(GATEWAY_ONLY), false);
      const unbound = { slot: "main", model: GATEWAY_ONLY };
      const configured = [unbound, { slot: "main", model: SIGN_IN[0] }];
      assert.deepEqual(blockedConfiguredModels(configured, [{ id: "example-model" }], codex), [unbound]);
      // A shipped id the gateway no longer lists stays accepted.
      assert.equal(isCodexOpenaiModelSlug("gpt-6.1-sol"), true);

      // A later process with no network reads the cached answer.
      setCodexGatewayGptIdsForTests(undefined);
      globalThis.fetch = async () => { throw new Error("offline"); };
      assert.equal(await refreshCodexGatewayGptModels(KEY), false);
      assert.deepEqual(cachedCodexGatewayGptIds(), LISTED);
      assert.deepEqual(codexOpenaiModelIds(), SIGN_IN);
      assert.equal(isCodexOpenaiModelSlug(GATEWAY_ONLY), false);
    });
  });

  it("stock Codex's own GPT rows win over the gateway's list", async () => {
    await withGatewayAnswer(listing(LISTED.map((id) => row(id))), async () => {
      assert.equal(await refreshCodexGatewayGptModels(KEY), true);
      setCodexStockModelsForTests([{ slug: "gpt-6-astra" }]);
      assert.deepEqual(codexOpenaiModelIds(), ["gpt-6-astra"]);
      assert.equal(isCodexOpenaiModelSlug("gpt-6.2-astra"), false);
    });
  });

  for (const [name, answer] of [
    ["no answer", () => ({ ok: false, status: 503, headers: new Headers(), text: async () => "" })],
    ["a refusal", () => ({ ok: false, status: 403, headers: new Headers(), text: async () => "" })],
    ["a listing without GPT models", listing([row("claude-example-2")])],
    ["a network failure", () => { throw new Error("offline"); }],
  ]) {
    it(`${name} keeps the shipped ids`, async () => {
      await withGatewayAnswer(answer, async () => {
        assert.equal(await refreshCodexGatewayGptModels(KEY), false);
        assert.deepEqual(codexOpenaiModelIds(), SHIPPED);
      });
    });
  }

  it("no key and a corrupt cache keep the shipped ids", async () => {
    await withGatewayAnswer(listing([row("gpt-6.2-astra")]), async (home, lookups) => {
      assert.equal(await refreshCodexGatewayGptModels(""), false);
      assert.equal(lookups.length, 0);
      assert.equal(await refreshCodexGatewayGptModels(KEY), true);
      assert.deepEqual(codexOpenaiModelIds(), SHIPPED);
      const cache = scopedCacheFilePath("codex-gateway-gpt-models.json", home);
      for (const text of ["{", JSON.stringify({ ids: "gpt-6.2-astra" }), JSON.stringify({ ids: ["gpt-0-example", 7] })]) {
        await writeFile(cache, text);
        setCodexGatewayGptIdsForTests(undefined);
        assert.deepEqual(codexOpenaiModelIds(), SHIPPED, text);
      }
    });
  });

  it("says so under NEXUS_DEBUG=1 when the listing has no GPT model", async () => {
    const previous = { debug: process.env.NEXUS_DEBUG, write: process.stderr.write };
    const lines = [];
    process.env.NEXUS_DEBUG = "1";
    process.stderr.write = (chunk) => lines.push(String(chunk)) > 0;
    try {
      await withGatewayAnswer(listing([row("claude-example-2")]), async () => {
        assert.equal(await refreshCodexGatewayGptModels(KEY), false);
      });
    } finally {
      process.stderr.write = previous.write;
      if (previous.debug === undefined) delete process.env.NEXUS_DEBUG;
      else process.env.NEXUS_DEBUG = previous.debug;
    }
    assert.ok(lines.some((line) => line.includes("no GPT model among 1 listed")), lines.join(""));
  });

  it("orders minor versions as numbers", () => {
    const synthetic = (minor) => `gpt-6.${minor}-sol`;
    assert.deepEqual(
      codexGatewayGptIds([row(synthetic(99)), row(synthetic(100)), row("gpt-6-luna")]),
      [synthetic(100), synthetic(99), "gpt-6-luna"],
    );
  });

  it("ignores a cache that is not a small regular file", async () => {
    await withGatewayAnswer(() => ({ ok: false, status: 503 }), async (home) => {
      const cache = scopedCacheFilePath("codex-gateway-gpt-models.json", home);
      await mkdir(cache, { recursive: true });
      assert.deepEqual(codexOpenaiModelIds(), SHIPPED);
      await rm(cache, { recursive: true });
      await writeFile(cache, JSON.stringify({ ids: LISTED, pad: "x".repeat(70 * 1024) }));
      setCodexGatewayGptIdsForTests(undefined);
      assert.deepEqual(codexOpenaiModelIds(), SHIPPED);
      if (!CAN_SYMLINK) return;
      await rm(cache);
      await writeFile(`${cache}.target`, JSON.stringify({ ids: LISTED }));
      await symlink(`${cache}.target`, cache);
      setCodexGatewayGptIdsForTests(undefined);
      assert.deepEqual(codexOpenaiModelIds(), SHIPPED);
    });
  });

  it("a provider row that cannot be read is no answer, not a throw", async () => {
    await withGatewayAnswer(
      () => ({ ok: true, status: 200, text: async () => JSON.stringify({ thirdPartyModels: [{ bound: true, modelId: { toString: null } }] }) }),
      async () => assert.equal(await fetchBoundThirdPartyModels(KEY, { timeoutMs: 1000 }), null),
    );
  });

  it("the install refresh caches the gateway's GPT rows when Codex is on", async () => {
    await withGatewayAnswer(
      () => ({ ok: true, status: 200, text: async () => JSON.stringify({ thirdPartyModels: LISTED.map((id) => row(id)) }) }),
      async (home) => {
        await writeGlobalConfig(home, { apiKey: KEY, harnesses: { codex: { enabled: true } } });
        await refreshModelSources(home);
        setCodexGatewayGptIdsForTests(undefined);
        assert.deepEqual(cachedCodexGatewayGptIds(), LISTED);
      },
    );
  });

  it("keeps an account-enabled gateway model as a Fireworks row", async () => {
    await withGatewayAnswer(listing([row(GATEWAY_ONLY)]), async (home) => {
      assert.equal(await refreshCodexGatewayGptModels(KEY), true);
      const env = { HOME: home, NEXUS_THIRD_PARTY_MODELS: "0" };
      assert.equal((await runFireconnect(["login", "--api-key", FW_CODEX_KEY], env)).code, 0);
      seedServerlessCatalogCache(home, [
        mockServerlessModel({ name: `accounts/fireworks/models/${GATEWAY_ONLY}`, displayName: "Example model" }),
      ]);
      const on = await runFireconnect(["codex", "on", "--model", GATEWAY_ONLY], env);
      assert.equal(on.code, 0, on.stderr);
      const { models } = JSON.parse(await readFile(codexCatalogPath(home), "utf8"));
      const matches = models.filter((entry) => entry.slug === GATEWAY_ONLY);
      assert.equal(matches.length, 1);
      assert.equal(matches[0].display_name, "Example model");
      assert.doesNotMatch(matches[0].description, /paid by your Codex sign-in/);
    });
  });

  it("re-on prunes omitted defaults while keeping the selected model until switched", async () => {
    await withTempHome("codex-gateway-narrow", async (home) => {
      const env = { HOME: home, NEXUS_TEST_THIRD_PARTY_MODELS: "1" };
      const catalogPath = codexCatalogPath(home);
      const readPicker = async () => JSON.parse(await readFile(catalogPath, "utf8"));
      const shippedSlugs = (picker) => picker.models.map((entry) => entry.slug).filter((slug) => SHIPPED.includes(slug));
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);
      const pinned = "gpt-6.1-sol";
      const initial = await runFireconnect(["codex", "on", "--model", pinned], { ...env, NEXUS_THIRD_PARTY_MODELS: "0" });
      assert.equal(initial.code, 0, initial.stderr);
      const original = await readPicker();
      assert.deepEqual(shippedSlugs(original), SHIPPED);
      const legacy = original.models.find((row) => row.slug === pinned);
      legacy.supported_reasoning_levels.splice(3);
      legacy.default_reasoning_level = "low";
      delete legacy.nexus_bundled_default_reasoning_level;
      await writeFile(catalogPath, JSON.stringify(original));

      const reon = await runFireconnect(["codex", "on"], env);
      assert.equal(reon.code, 0, reon.stderr);
      const refreshed = await readPicker();
      assert.deepEqual(shippedSlugs(refreshed), [...SIGN_IN, pinned]);
      const retained = refreshed.models.find((row) => row.slug === pinned);
      assert.equal(retained.default_reasoning_level, "low");
      assert.ok(retained.supported_reasoning_levels.some((level) => level.effort === "xhigh"));
      const switched = await runFireconnect(["codex", "on", "--model", "auto"], env);
      assert.equal(switched.code, 0, switched.stderr);
      assert.deepEqual(shippedSlugs(await readPicker()), SIGN_IN);
    });
  });

  it("codex on excludes unbound gateway-only models and rejects explicit selection", async () => {
    await withTempHome("codex-gateway-gpt-on", async (home) => {
      const env = { HOME: home, FIREWORKS_API_KEY: "", NEXUS_TEST_THIRD_PARTY_MODELS: "1" };
      const slugs = async () => JSON.parse(await readFile(codexCatalogPath(home), "utf8")).models.map((entry) => entry.slug);
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);
      const on = await runFireconnect(["codex", "on"], env);
      assert.equal(on.code, 0, on.stderr);
      const online = await slugs();
      assert.deepEqual(online.slice(0, SIGN_IN.length), SIGN_IN);
      assert.ok(!online.includes("gpt-6-example"));
      assert.ok(!online.includes(GATEWAY_ONLY));
      const pick = await runFireconnect(["codex", "on", "--model", GATEWAY_ONLY], env);
      assert.notEqual(pick.code, 0);
      assert.match(pick.stderr, /couldn't verify current access/);

      const offline = await runFireconnect(["codex", "on"], { ...env, NEXUS_THIRD_PARTY_MODELS: "0" });
      assert.equal(offline.code, 0, offline.stderr);
      const cached = await slugs();
      assert.deepEqual(cached.slice(0, SIGN_IN.length), SIGN_IN);
      assert.ok(!cached.includes(GATEWAY_ONLY));
    });
  });
});
