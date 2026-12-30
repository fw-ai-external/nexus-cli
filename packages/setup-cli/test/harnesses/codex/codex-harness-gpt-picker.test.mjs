import { mkdtemp, readFile, writeFile, mkdir, unlink } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import process from "node:process";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { codexCatalogPath, codexConfigPath } from "../../../lib/harnesses/codex/core.mjs";
import { readGlobalConfig, writeGlobalConfig } from "../../../lib/config/global-config.mjs";
import { clearListPriceCache, setListPriceCacheRates } from "../../../lib/pricing/list-price-cache.mjs";
import { parseToml } from "../../../lib/harnesses/codex/toml.mjs";
import { buildServerlessCatalogSnapshot } from "../../../lib/fireworks/models.mjs";
import { cacheServerlessCatalogSnapshot, setServerlessCatalogSnapshot } from "../../../lib/fireworks/serverless-catalog-cache.mjs";
import {
  mockServerlessModel,
  runFireconnect,
  seedKeychainConfig,
  seedServerlessCatalogCache,
  withTempHome,
} from "../../helpers.mjs";

describe("codex harness integration", () => {
  it("re-on after picking a GPT row in /model keeps Codex's sign-in on", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-chatgpt-gpt-pick-"));
    const configPath = codexConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    const on = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(on.code, 0, on.stderr);

    const picked = (await readFile(configPath, "utf8")).replace(/^model = .*$/m, 'model = "gpt-6-astra"');
    await writeFile(configPath, picked);
    const reOn = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(reOn.code, 0, reOn.stderr);
    assert.doesNotMatch(reOn.stdout, /sign-in is off/);
    const doc = parseToml(await readFile(configPath, "utf8"));
    assert.equal(doc.root.model, "gpt-6-astra");
    const table = doc.tables["model_providers.fireworks-ai"];
    assert.equal(table.requires_openai_auth, true);
    assert.equal(table.experimental_bearer_token, undefined);
    assert.equal(table.http_headers["x-fireworks-api-key"], "fw_test_key_12345");
    const catalog = JSON.parse(await readFile(path.join(path.dirname(configPath), "fireworks-model-catalog.json"), "utf8"));
    assert.ok(!catalog.models.some((row) => row.slug === "firerouter"));
  });

  it("on --model accepts an account-enabled gpt-* model and refuses one without tool calling", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-gpt-account-"));
    const env = { HOME: home, FIREWORKS_API_KEY: "", NEXUS_CODEX_MODEL_PROBE: "0" };
    const login = await runFireconnect(["login", "--api-key", "fw_test_key_12345"], env);
    assert.equal(login.code, 0, login.stderr);
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const snapshot = buildServerlessCatalogSnapshot([
        mockServerlessModel({ name: "accounts/fireworks/models/example-model", displayName: "Example" }),
      ]);
      snapshot.accountModelIds = [
        "example-model",
        "accounts/fireworks/models/gpt-example-fireworks",
        "gpt-example-fireworks",
        "accounts/fireworks/models/example-no-tools",
        "example-no-tools",
      ];
      snapshot.supportsToolsById.set("accounts/fireworks/models/gpt-example-fireworks", true);
      snapshot.supportsToolsById.set("accounts/fireworks/models/example-no-tools", false);
      cacheServerlessCatalogSnapshot(snapshot);
    } finally {
      process.env.HOME = prevHome;
      setServerlessCatalogSnapshot(null);
    }

    const on = await runFireconnect(["codex", "on", "--model", "gpt-example-fireworks"], env);
    assert.equal(on.code, 0, on.stderr);
    const doc = parseToml(await readFile(codexConfigPath(home), "utf8"));
    assert.equal(doc.root.model, "gpt-example-fireworks");
    const catalog = JSON.parse(await readFile(codexCatalogPath(home), "utf8"));
    assert.ok(catalog.models.some((row) => row.slug === "gpt-example-fireworks"));

    // A plain re-on rebuilding a missing picker keeps the pinned model's row.
    await unlink(codexCatalogPath(home));
    const reon = await runFireconnect(["codex", "on"], env);
    assert.equal(reon.code, 0, reon.stderr);
    const rebuilt = JSON.parse(await readFile(codexCatalogPath(home), "utf8"));
    assert.ok(rebuilt.models.some((row) => row.slug === "gpt-example-fireworks"));
    const reonDoc = parseToml(await readFile(codexConfigPath(home), "utf8"));
    assert.equal(reonDoc.root.model, "gpt-example-fireworks");
    assert.ok(reonDoc.root.model_catalog_json, "the config still points at the picker");

    const absent = await runFireconnect(["codex", "on", "--model", "gpt-example-absent"], env);
    assert.notEqual(absent.code, 0);
    assert.match(absent.stderr, /Nexus couldn't verify current access to "gpt-example-absent"/);

    const noTools = await runFireconnect(["codex", "on", "--model", "example-no-tools"], env);
    assert.notEqual(noTools.code, 0);
    assert.match(noTools.stderr, /Codex can't use "example-no-tools": Fireworks doesn't list it with tool calling/);
    const kept = parseToml(await readFile(codexConfigPath(home), "utf8"));
    assert.equal(kept.root.model, "gpt-example-fireworks");
  });

  it("on --model with a GPT picker id skips the serverless catalog and turns Codex's sign-in on", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-chatgpt-gpt-flag-"));
    const configPath = codexConfigPath(home);
    seedServerlessCatalogCache(home, [
      mockServerlessModel({ name: "accounts/fireworks/models/example-model", displayName: "Example" }),
    ]);
    const on = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on", "--model", "gpt-6-astra"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(on.code, 0, on.stderr);
    assert.match(on.stdout, /gpt-6-astra then needs an OpenAI Provider Key/);
    assert.match(on.stdout, /docs\.fireworks\.ai\/nexus\/provider-keys/);
    assert.match(on.stdout, /use `auto`, which falls back to open models/);
    assert.doesNotMatch(on.stdout, /codex login --with-api-key/);
    assert.doesNotMatch(on.stdout, /firerouter/);
    const doc = parseToml(await readFile(configPath, "utf8"));
    assert.equal(doc.root.model, "gpt-6-astra");
    const table = doc.tables["model_providers.fireworks-ai"];
    assert.equal(table.requires_openai_auth, true);
    assert.equal(table.experimental_bearer_token, undefined);
    assert.equal(table.http_headers["x-fireworks-api-key"], "fw_test_key_12345");
    const catalog = JSON.parse(await readFile(codexCatalogPath(home), "utf8"));
    assert.ok(catalog.models.some((row) => row.slug === "gpt-6-astra"));

    const unknown = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on", "--model", "gpt-example-model"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.notEqual(unknown.code, 0);
    assert.match(unknown.stderr, /Nexus couldn't verify current access to "gpt-example-model"/);
    assert.match(unknown.stderr, /To switch, run `nexus codex on --model auto`/);
  });

  it("Codex forwards only the saved Anthropic key: never an OpenAI key, never an exported key", async () => {
    const env = {
      FIREWORKS_API_KEY: "",
      ANTHROPIC_API_KEY: "sk-ant-shell-0000",
      OPENAI_API_KEY: "sk-shell-0000",
      SHELL: "/bin/bash",
      ZSH_VERSION: "",
      BASH_VERSION: "5",
    };
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-no-provider-keys-"));
    await seedKeychainConfig(home, "fw_test_key_12345");
    await writeGlobalConfig(home, { anthropicApiKey: "sk-ant-example-0000", openaiApiKey: "sk-example-0000" });

    for (const args of [
      ["codex", "on", "--model", "gpt-6-astra"],
      ["codex", "on", "--model", "example-model"],
      ["codex", "on"],
    ]) {
      const result = await runFireconnect(args, { HOME: home, ...env });
      assert.equal(result.code, 0, `${args.join(" ")}: ${result.stderr}`);
      const raw = await readFile(codexConfigPath(home), "utf8");
      // Codex's own sign-in covers GPT turns; the saved Anthropic key fills in
      // for Claude turns. Nothing from the shell environment.
      assert.doesNotMatch(raw, /x-openai-api-key|OPENAI_API_KEY|sk-example-0000|sk-shell|sk-ant-shell/, args.join(" "));
      const table = parseToml(raw).tables["model_providers.fireworks-ai"];
      assert.equal(table.requires_openai_auth, true, args.join(" "));
      assert.equal(table.http_headers["x-fireworks-api-key"], "fw_test_key_12345", args.join(" "));
      assert.equal(table.http_headers["x-anthropic-api-key"], "sk-ant-example-0000", args.join(" "));
      assert.doesNotMatch(result.stdout, /OPENAI_API_KEY|removed the provider-key headers/, args.join(" "));
    }
    const shellConfig = process.platform === "darwin" ? ".bash_profile" : ".bashrc";
    const shell = await readFile(path.join(home, shellConfig), "utf8").catch(() => "");
    assert.doesNotMatch(shell, /ANTHROPIC_API_KEY|OPENAI_API_KEY/);

    const off = await runFireconnect(["codex", "off", "--openai-api-key", "sk-example-4444"], { HOME: home, ...env });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /Codex's own sign-in covers GPT turns/);
  });

  it("lists shipped GPT defaults without granting access to a pricing-only GPT model", async () => {
    await withTempHome("codex-pricing-only", async (home) => {
      const cacheDir = path.join(home, "cache");
      const prevCacheDir = process.env.NEXUS_CACHE_DIR;
      process.env.NEXUS_CACHE_DIR = cacheDir;
      const pricingOnly = "gpt-99-astra";
      try {
        setListPriceCacheRates({
          openai: { [pricingOnly]: { family: "gpt-astra", label: "GPT-99 Astra", contextWindow: 1_000_000 } },
        }, { persist: true });
      } finally {
        clearListPriceCache();
        if (prevCacheDir === undefined) delete process.env.NEXUS_CACHE_DIR;
        else process.env.NEXUS_CACHE_DIR = prevCacheDir;
      }
      const env = { HOME: home, NEXUS_CACHE_DIR: cacheDir, FIREWORKS_API_KEY: "" };
      const login = await runFireconnect(["login", "--api-key", "fw_cataloged_v1_example000000"], env);
      assert.equal(login.code, 0, login.stderr);
      const on = await runFireconnect(["codex", "on", "--model", "gpt-6-astra"], env);
      assert.equal(on.code, 0, on.stderr);
      const doc = parseToml(await readFile(codexConfigPath(home), "utf8"));
      assert.equal(doc.root.model, "gpt-6-astra");
      assert.ok(doc.root.model_catalog_json, "model_catalog_json is set");
      const file = codexCatalogPath(home);
      const catalog = JSON.parse(await readFile(file, "utf8"));
      const shipped = catalog.models.find((row) => row.slug === "gpt-6-astra");
      assert.ok(shipped);
      assert.ok(!catalog.models.some((row) => row.slug === pricingOnly));

      catalog.models.push({ ...shipped, slug: pricingOnly });
      await writeFile(file, JSON.stringify(catalog));
      const rejected = await runFireconnect(["codex", "on", "--model", pricingOnly], env);
      assert.notEqual(rejected.code, 0);
      assert.match(rejected.stderr, /couldn't verify current access/);
      const reOn = await runFireconnect(["codex", "on"], env);
      assert.equal(reOn.code, 0, reOn.stderr);
      const updated = JSON.parse(await readFile(file, "utf8"));
      assert.ok(!updated.models.some((row) => row.slug === pricingOnly));
    });
  });

  it("a re-on removes the provider-key headers an earlier release wrote, and says so once", async () => {
    const env = { FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" };
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-drop-provider-keys-"));
    await seedKeychainConfig(home, "fw_test_key_12345");
    const on = await runFireconnect(["codex", "on"], { HOME: home, ...env });
    assert.equal(on.code, 0, on.stderr);
    const legacy = (await readFile(codexConfigPath(home), "utf8")).replace(
      /^(http_headers = \{.*) \}$/m,
      '$1, "x-openai-api-key" = "sk-example-0000" }\n'
        + 'env_http_headers = { "x-openai-api-key" = "OPENAI_API_KEY", "x-anthropic-api-key" = "ANTHROPIC_API_KEY" }',
    );
    assert.match(legacy, /sk-example-0000/);
    await writeFile(codexConfigPath(home), legacy);

    const reOn = await runFireconnect(["codex", "on"], { HOME: home, ...env });
    assert.equal(reOn.code, 0, reOn.stderr);
    assert.match(reOn.stdout, /removed the provider-key headers from config\.toml/);
    assert.match(reOn.stdout, /codex login --with-api-key/);
    const raw = await readFile(codexConfigPath(home), "utf8");
    assert.doesNotMatch(raw, /x-openai-api-key|x-anthropic-api-key|sk-example-0000|env_http_headers/);
    assert.match(raw, /"x-fireworks-api-key" = "fw_test_key_12345"/);

    const again = await runFireconnect(["codex", "on"], { HOME: home, ...env });
    assert.equal(again.code, 0, again.stderr);
    assert.doesNotMatch(again.stdout, /removed the provider-key headers/);
  });

  it("a re-on keeps an Anthropic key added by hand, drops an OpenAI one, and drops both while auto is Fireworks-only", async () => {
    const env = { FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" };
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-hand-added-key-"));
    await seedKeychainConfig(home, "fw_test_key_12345");
    const on = await runFireconnect(["codex", "on"], { HOME: home, ...env });
    assert.equal(on.code, 0, on.stderr);
    const handEdited = (await readFile(codexConfigPath(home), "utf8")).replace(
      /^(http_headers = \{.*) \}$/m,
      '$1, "x-anthropic-api-key" = "sk-ant-example-hand-0000", "x-openai-api-key" = "sk-example-hand-0000" }',
    );
    assert.match(handEdited, /sk-ant-example-hand-0000/);
    await writeFile(codexConfigPath(home), handEdited);
    const headers = async () => parseToml(await readFile(codexConfigPath(home), "utf8"))
      .tables["model_providers.fireworks-ai"].http_headers;

    const reOn = await runFireconnect(["codex", "on"], { HOME: home, ...env });
    assert.equal(reOn.code, 0, reOn.stderr);
    assert.equal((await headers())["x-anthropic-api-key"], "sk-ant-example-hand-0000");
    assert.equal((await headers())["x-openai-api-key"], undefined);

    await writeGlobalConfig(home, { auto: { providers: ["fireworks"] } });
    const scoped = await runFireconnect(["codex", "on"], { HOME: home, ...env });
    assert.equal(scoped.code, 0, scoped.stderr);
    assert.equal((await headers())["x-anthropic-api-key"], undefined);
    assert.equal((await headers())["x-fireworks-api-key"], "fw_test_key_12345");
  });

  it("configure --unset openai-api-key leaves Codex's config alone and never waits for Codex sessions", async () => {
    const env = { FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" };
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-unset-provider-keys-"));
    await seedKeychainConfig(home, "fw_test_key_12345");
    await writeGlobalConfig(home, { openaiApiKey: "sk-example-0000" });
    const on = await runFireconnect(["codex", "on"], { HOME: home, ...env });
    assert.equal(on.code, 0, on.stderr);
    const before = await readFile(codexConfigPath(home), "utf8");

    const session = { NEXUS_TEST_CODEX_PS: "  301 /usr/local/bin/codex" };
    const unset = await runFireconnect(["configure", "--unset", "openai-api-key"], { HOME: home, ...env, ...session });
    assert.equal(unset.code, 0, unset.stderr);
    assert.match(unset.stdout, /Removed the saved OpenAI key/);
    assert.doesNotMatch(unset.stdout, /from Codex|Codex is running/);
    assert.equal(await readFile(codexConfigPath(home), "utf8"), before);
    assert.equal((await readGlobalConfig(home)).openaiApiKey, "");
  });

  it("status reports Codex's sign-in mode and where the Fireworks key lives", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-chatgpt-status-"));
    await mkdir(path.dirname(codexConfigPath(home)), { recursive: true });
    const on = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(on.code, 0, on.stderr);

    const text = await runFireconnect(["codex", "status"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, /Auth: Codex sign-in; Fireworks key in x-fireworks-api-key header in config\.toml/);
    assert.match(text.stdout, /^Model: auto$/m);
    assert.doesNotMatch(text.stdout, /experimental_bearer_token/);

    const json = await runFireconnect(["codex", "status", "--json"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(json.code, 0, json.stderr);
    const payload = JSON.parse(json.stdout);
    assert.equal(payload.chatgptLogin, true);
    assert.equal(payload.fireworksKeyHeader, "x-fireworks-api-key");
    assert.equal(payload.current.main, "auto");
    assert.equal(payload.defaults.main, "auto");

    await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on", "--model", "auto"], { HOME: home, FIREWORKS_API_KEY: "" }));
    const plain = JSON.parse(
      (await runFireconnect(["codex", "status", "--json"], { HOME: home, FIREWORKS_API_KEY: "" })).stdout,
    );
    assert.equal(plain.chatgptLogin, true);
    assert.equal(plain.fireworksKeyHeader, "x-fireworks-api-key");
    assert.equal(plain.current.main, "auto");
  });

  it("a first plain on uses auto with Codex's sign-in; a re-on keeps the current model", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-chatgpt-auto-default-"));
    const configPath = codexConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    const providerTable = async () => parseToml(await readFile(configPath, "utf8"))
      .tables["model_providers.fireworks-ai"];

    const on = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], env), await runFireconnect(["codex", "on"], env));
    assert.equal(on.code, 0, on.stderr);
    assert.match(await readFile(configPath, "utf8"), /^model = "nexus\/auto"$/m);
    assert.match(on.stdout, /Codex → Fireworks · auto\n/);
    assert.match(on.stdout, /GPT turns use your plan/);
    assert.equal((await providerTable()).requires_openai_auth, true);

    const auto = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], env), await runFireconnect(["codex", "on", "--model", "auto"], env));
    assert.equal(auto.code, 0, auto.stderr);
    assert.match(auto.stdout, /Codex keeps its own sign-in/);
    assert.equal((await providerTable()).experimental_bearer_token, undefined);
    assert.equal((await providerTable()).requires_openai_auth, true);

    const reOn = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], env), await runFireconnect(["codex", "on"], env));
    assert.equal(reOn.code, 0, reOn.stderr);
    assert.match(await readFile(configPath, "utf8"), /^model = "nexus\/auto"$/m);
    assert.equal((await providerTable()).requires_openai_auth, true);

    // After `off`, the next `on` is a first one again.
    assert.equal((await runFireconnect(["codex", "off"], env)).code, 0);
    const again = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], env), await runFireconnect(["codex", "on"], env));
    assert.equal(again.code, 0, again.stderr);
    assert.match(await readFile(configPath, "utf8"), /^model = "nexus\/auto"$/m);
    assert.equal((await providerTable()).requires_openai_auth, true);
  });

  it("lists stock Codex's own GPT models and accepts them as --model", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-stock-models-"));
    await seedKeychainConfig(home, "fw_test_key_12345");
    const env = {
      HOME: home,
      FIREWORKS_API_KEY: "",
      OPENAI_API_KEY: "",
      NEXUS_TEST_CODEX_MODELS: JSON.stringify({
        models: [
          { slug: "gpt-9-sol", display_name: "GPT-9-Sol", visibility: "list", priority: 1, context_window: 200000 },
          { slug: "gpt-9-astra", display_name: "GPT-9-Astra", visibility: "list", priority: 2, context_window: 200000 },
          { slug: "gpt-9-internal", display_name: "Internal", visibility: "hide", priority: 3 },
        ],
      }),
    };
    const on = await runFireconnect(["codex", "on"], env);
    assert.equal(on.code, 0, on.stderr);
    const rows = JSON.parse(await readFile(codexCatalogPath(home), "utf8")).models;
    assert.deepEqual(rows.slice(0, 2).map((row) => row.slug), ["gpt-9-sol", "gpt-9-astra"]);
    assert.equal(rows[0].display_name, "GPT-9-Sol");
    assert.ok(!rows.some((row) => row.slug === "gpt-9-internal"));

    const pick = await runFireconnect(["codex", "on", "--model", "gpt-9-astra"], env);
    assert.equal(pick.code, 0, pick.stderr);
    assert.equal(parseToml(await readFile(codexConfigPath(home), "utf8")).root.model, "gpt-9-astra");
  });

  it("reads stock Codex's list before checking --model, so a first run accepts a stock-only GPT model", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-stock-first-model-"));
    seedServerlessCatalogCache(home, [
      mockServerlessModel({ name: "accounts/fireworks/models/example-model", displayName: "Example" }),
    ]);
    const on = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], {
      HOME: home,
      FIREWORKS_API_KEY: "",
      OPENAI_API_KEY: "",
      NEXUS_TEST_CODEX_MODELS: JSON.stringify({
        models: [{ slug: "gpt-9.4", display_name: "GPT-9.4", visibility: "list", priority: 1, context_window: 200000 }],
      }),
    }), await runFireconnect(["codex", "on", "--model", "gpt-9.4"], {
      HOME: home,
      FIREWORKS_API_KEY: "",
      OPENAI_API_KEY: "",
      NEXUS_TEST_CODEX_MODELS: JSON.stringify({
        models: [{ slug: "gpt-9.4", display_name: "GPT-9.4", visibility: "list", priority: 1, context_window: 200000 }],
      }),
    }));
    assert.equal(on.code, 0, on.stderr);
    assert.equal(parseToml(await readFile(codexConfigPath(home), "utf8")).root.model, "gpt-9.4");
    const rows = JSON.parse(await readFile(codexCatalogPath(home), "utf8")).models;
    assert.ok(rows.some((row) => row.slug === "gpt-9.4"));
  });

  it("Codex's sign-in lists the OpenAI models at the top of the picker, with no FireRouter row", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-signin-rows-"));
    await mkdir(path.join(home, ".codex"), { recursive: true });
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    const signInSlugs = ["gpt-6.3-astra", "gpt-6-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-luna"];
    const catalogSlugs = async () => JSON.parse(await readFile(codexCatalogPath(home), "utf8"))
      .models.map((row) => row.slug);
    seedServerlessCatalogCache(home, [
      mockServerlessModel({ name: "accounts/fireworks/models/example-model", displayName: "Example" }),
    ]);

    const on = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], env), await runFireconnect(["codex", "on"], env));
    assert.equal(on.code, 0, on.stderr);
    assert.doesNotMatch(on.stdout, /FireRouter is on/);
    const slugs = await catalogSlugs();
    assert.deepEqual(slugs.slice(0, signInSlugs.length), signInSlugs);
    assert.ok(slugs.slice(signInSlugs.length).includes("example-model"), slugs.join(","));
    const rows = JSON.parse(await readFile(codexCatalogPath(home), "utf8")).models;
    const astra = rows.find((row) => row.slug === "gpt-6-astra");
    assert.equal(astra.display_name, "GPT-6 Astra");
    assert.equal(astra.context_window, 1_050_000);
    assert.deepEqual(astra.input_modalities, ["text", "image"]);
    assert.equal(rows.find((row) => row.slug === "gpt-6.3-astra").display_name, "GPT-6.3 Astra");
    assert.equal(rows.find((row) => row.slug === "gpt-6.2-sol").display_name, "GPT-6.2 Sol");
    assert.deepEqual(slugs.filter((slug) => slug.startsWith("firerouter")), []);

    // A re-on refreshes the catalog without dropping or duplicating the block.
    const reOn = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], env), await runFireconnect(["codex", "on"], env));
    assert.equal(reOn.code, 0, reOn.stderr);
    assert.deepEqual(await catalogSlugs(), slugs);

    // FireRouter selections are rejected and leave the catalog alone.
    for (const model of ["firerouter", "firerouter/astra"]) {
      const rejected = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], env), await runFireconnect(["codex", "on", "--model", model], env));
      assert.notEqual(rejected.code, 0, model);
      assert.match(rejected.stderr, /is no longer supported/, model);
    }
    assert.match(await readFile(codexConfigPath(home), "utf8"), /^model = "nexus\/auto"$/m);
    assert.deepEqual(await catalogSlugs(), slugs);
  });
});
