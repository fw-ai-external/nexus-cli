import { mkdtemp, readFile, writeFile, mkdir, unlink, access, stat, chmod } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import process from "node:process";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  codexBackupPath,
  codexCatalogPath,
  codexConfigPath,
  codexDataDir,
} from "../../../lib/harnesses/codex/core.mjs";
import { writeGlobalConfig } from "../../../lib/config/global-config.mjs";
import { writeJson } from "../../../lib/io/json.mjs";
import { parseToml } from "../../../lib/harnesses/codex/toml.mjs";
import {
  FIRECONNECT_REFERER,
  FW_CODEX_KEY,
  runFireconnect,
  seedKeychainConfig,
  withoutEnvFireworksKey,
  writeCodexConfig,
} from "../../helpers.mjs";

describe("codex harness integration", () => {
  it("a re-on drops a saved firerouter/astra to auto, whichever release saved it", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-explicit-astra-reon-"));
    const configPath = codexConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    const on = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], env), await runFireconnect(["codex", "on"], env));
    assert.equal(on.code, 0, on.stderr);
    // What an earlier release saved for `--model firerouter/astra`.
    await writeFile(
      configPath,
      (await readFile(configPath, "utf8")).replace(/^model = "nexus\/auto"$/m, 'model = "firerouter/astra"'),
    );
    const seededCatalog = JSON.parse(await readFile(codexCatalogPath(home), "utf8"));
    seededCatalog.models.push({ slug: "firerouter/astra", display_name: "FireRouter · Astra" });
    await writeFile(codexCatalogPath(home), JSON.stringify(seededCatalog));
    // The release that wrote the config doesn't matter; the Astra row's own label does.
    await writeFile(
      configPath,
      (await readFile(configPath, "utf8"))
        .replace(/"HTTP-Referer" = "fireconnect\/[^"]*"/, '"HTTP-Referer" = "fireconnect/v0.9.9"'),
    );

    const reOn = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], env), await runFireconnect(["codex", "on"], env));
    assert.equal(reOn.code, 0, reOn.stderr);
    assert.match(await readFile(configPath, "utf8"), /^model = "nexus\/auto"$/m);
    const slugs = JSON.parse(await readFile(codexCatalogPath(home), "utf8")).models.map((row) => row.slug);
    assert.deepEqual(slugs.filter((slug) => slug.startsWith("firerouter")), []);
  });

  it("a re-on moves an earlier release's saved firerouter/astra to auto", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-legacy-astra-reon-"));
    const configPath = codexConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    assert.equal((await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], env), await runFireconnect(["codex", "on"], env))).code, 0);
    await writeFile(
      configPath,
      (await readFile(configPath, "utf8")).replace(/^model = "nexus\/auto"$/m, 'model = "firerouter/astra"'),
    );
    // 0.9.8 and 0.9.9 wrote the FireRouter row with the Astra slug.
    const catalog = JSON.parse(await readFile(codexCatalogPath(home), "utf8"));
    catalog.models.push({ slug: "firerouter/astra", display_name: "FireRouter", description: "Routes each user turn between GPT Astra, GPT Sol, and open models." });
    await writeFile(codexCatalogPath(home), JSON.stringify(catalog));

    const reOn = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], env), await runFireconnect(["codex", "on"], env));
    assert.equal(reOn.code, 0, reOn.stderr);
    assert.match(await readFile(configPath, "utf8"), /^model = "nexus\/auto"$/m);
    const slugs = JSON.parse(await readFile(codexCatalogPath(home), "utf8")).models.map((row) => row.slug);
    assert.deepEqual(slugs.filter((slug) => slug.startsWith("firerouter")), []);
    assert.equal(
      parseToml(await readFile(configPath, "utf8")).tables["model_providers.fireworks-ai"].requires_openai_auth,
      true,
    );
  });

  it("a re-on drops an earlier release's FireRouter row after the user switched models", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-legacy-astra-row-"));
    const configPath = codexConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    assert.equal((await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], env), await runFireconnect(["codex", "on", "--model", "gpt-6.1-sol"], env))).code, 0);
    // 0.9.8 and 0.9.9 wrote the FireRouter row with the Astra slug.
    const catalog = JSON.parse(await readFile(codexCatalogPath(home), "utf8"));
    catalog.models.push({ slug: "firerouter/astra", display_name: "FireRouter" });
    await writeFile(codexCatalogPath(home), JSON.stringify(catalog));

    const reOn = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], env), await runFireconnect(["codex", "on"], env));
    assert.equal(reOn.code, 0, reOn.stderr);
    assert.match(await readFile(configPath, "utf8"), /^model = "gpt-6.1-sol"$/m);
    const slugs = JSON.parse(await readFile(codexCatalogPath(home), "utf8")).models.map((row) => row.slug);
    assert.deepEqual(slugs.filter((slug) => slug.startsWith("firerouter")), []);
  });

  it("a model outside FireRouter still lists the OpenAI rows, with no FireRouter row", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-signin-rows-auto-"));
    await mkdir(path.join(home, ".codex"), { recursive: true });
    const on = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on", "--model", "auto"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(on.code, 0, on.stderr);
    const slugs = JSON.parse(await readFile(codexCatalogPath(home), "utf8")).models.map((row) => row.slug);
    assert.ok(slugs.includes("nexus/auto"));
    assert.ok(!slugs.includes("firerouter"), slugs.join(","));
    assert.ok(slugs.includes("gpt-6-astra") && slugs.includes("gpt-6-luna"), slugs.join(","));
  });

  it("a plain on with the Azure default provider is refused before FireRouter is written", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-chatgpt-login-azure-default-"));
    await mkdir(path.dirname(codexConfigPath(home)), { recursive: true });
    await writeGlobalConfig(home, { provider: "azure" });

    const result = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "", AZURE_API_KEY: "" }), await runFireconnect(["codex", "on"], { HOME: home, FIREWORKS_API_KEY: "", AZURE_API_KEY: "" }));
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /no longer supports Azure\/Foundry/);
    assert.doesNotMatch(await readFile(codexConfigPath(home), "utf8").catch(() => ""), /firerouter/);
    assert.doesNotMatch(result.stdout, /GPT turns use your plan/);
  });

  it("does not attach env BYOK when firerouter is not selected", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-no-byok-"));
    await mkdir(path.join(home, ".codex"), { recursive: true });
    const result = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], {
        HOME: home,
        FIREWORKS_API_KEY: "",
        ANTHROPIC_API_KEY: "sk-ant-should-not-attach-12345",
      }), await runFireconnect(["codex", "on", "--model", "auto"], {
        HOME: home,
        FIREWORKS_API_KEY: "",
        ANTHROPIC_API_KEY: "sk-ant-should-not-attach-12345",
      }));
    assert.equal(result.code, 0, result.stderr);
    const config = await readFile(codexConfigPath(home), "utf8");
    assert.match(config, /model = "nexus\/auto"/);
    assert.doesNotMatch(config, /env_http_headers = \{ "x-anthropic-api-key"/);
  });

  it("a stored Claude FireRouter route drops to auto on a plain re-run, sending only the saved Anthropic key", async () => {
    const env = {
      FIREWORKS_API_KEY: "",
      ANTHROPIC_API_KEY: "sk-ant-shell-only",
      OPENAI_API_KEY: "",
      SHELL: "/bin/bash",
      ZSH_VERSION: "",
      BASH_VERSION: "5",
    };
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-firerouter-no-anthropic-"));
    await seedKeychainConfig(home, "fw_test_key_12345");
    await writeGlobalConfig(home, { anthropicApiKey: "sk-ant-stored", openaiApiKey: "sk-example-0000" });

    const rejected = await runFireconnect(["codex", "on", "--model", "firerouter/opus"], { HOME: home, ...env });
    assert.notEqual(rejected.code, 0);
    assert.match(rejected.stderr, /is no longer supported/);

    // Seed the route an earlier release wrote, then let a plain re-run drop it.
    assert.equal((await runFireconnect(["codex", "on"], { HOME: home, ...env })).code, 0);
    await writeFile(
      codexConfigPath(home),
      (await readFile(codexConfigPath(home), "utf8")).replace(/^model = "nexus\/auto"$/m, 'model = "firerouter/opus"'),
    );
    let raw = await readFile(codexConfigPath(home), "utf8");
    assert.match(raw, /^model = "firerouter\/opus"$/m);

    const plain = await runFireconnect(["codex", "on"], { HOME: home, ...env });
    assert.equal(plain.code, 0, plain.stderr);
    raw = await readFile(codexConfigPath(home), "utf8");
    assert.match(raw, /^model = "nexus\/auto"$/m);
    assert.match(raw, /"x-anthropic-api-key" = "sk-ant-stored"/);
    assert.doesNotMatch(raw, /ANTHROPIC_API_KEY|sk-ant-shell-only/);
    assert.doesNotMatch(raw, /x-openai-api-key|sk-example-0000/);
    const shellConfig = process.platform === "darwin" ? ".bash_profile" : ".bashrc";
    const shell = await readFile(path.join(home, shellConfig), "utf8").catch(() => "");
    assert.doesNotMatch(shell, /ANTHROPIC_API_KEY/);
  });

  it("on/off round-trip restores config.toml", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-"));
    const configDir = path.join(home, ".codex");
    await mkdir(configDir, { recursive: true });
    const configPath = codexConfigPath(home);
    const original = [
      'model_provider = "openai"',
      'model = "gpt-4.1"',
      "",
      "[[mcp_servers]]",
      'name = "test"',
      'command = "echo"',
      "",
    ].join("\n");
    await writeFile(configPath, original);
    if (process.platform !== "win32") await chmod(configPath, 0o640);

    const onResult = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(onResult.code, 0);

    const enabled = await readFile(configPath, "utf8");
    assert.match(enabled, /model_provider = "fireworks-ai"/);
    assert.match(enabled, /^model = "nexus\/auto"$/m);
    assert.match(enabled, /\[model_providers\.fireworks-ai\]/);
    assert.doesNotMatch(enabled, /profile = "fireconnect"/);
    assert.doesNotMatch(enabled, /\[profiles\.nexus\]/);
    const catalogPath = path.join(home, ".codex", "fireworks-model-catalog.json");
    assert.match(enabled, /requires_openai_auth = true/);
    assert.match(enabled, /"x-fireworks-api-key" = "fw_test_key_12345"/);
    assert.doesNotMatch(enabled, /experimental_bearer_token/);
    assert.doesNotMatch(enabled, /env_key = "FIREWORKS_API_KEY"/);
    assert.match(enabled, /wire_api = "responses"/);
    assert.match(enabled, /\[\[mcp_servers\]\]/);

    if (process.platform !== "win32") await chmod(configPath, 0o600);
    const offResult = await runFireconnect(["codex", "off"], { HOME: home });
    assert.equal(offResult.code, 0);
    assert.match(offResult.stdout, /restored to your previous setup/);

    const restored = await readFile(configPath, "utf8");
    assert.equal(restored, original);
    if (process.platform !== "win32") assert.equal((await stat(configPath)).mode & 0o777, 0o640);
    assert.equal(existsSync(catalogPath), false);
  });

  it("a re-on moves an earlier release's bare auto to nexus/auto, and off still restores byte-for-byte", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-auto-slug-"));
    const configPath = codexConfigPath(home);
    const catalogPath = codexCatalogPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    const original = 'model_provider = "openai"\nmodel = "gpt-4.1"\n';
    await writeFile(configPath, original);
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    assert.equal((await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], env), await runFireconnect(["codex", "on"], env))).code, 0);

    // What a release before the nexus/auto slug wrote: `auto` in both files.
    await writeFile(configPath, (await readFile(configPath, "utf8")).replace(/^model = "nexus\/auto"$/m, 'model = "auto"'));
    const catalog = JSON.parse(await readFile(catalogPath, "utf8"));
    catalog.models = catalog.models.map((row) => (row.slug === "nexus/auto"
      ? { ...row, slug: "auto", auto_review_model_override: "auto" }
      : row));
    await writeFile(catalogPath, JSON.stringify(catalog));
    assert.equal(JSON.parse((await runFireconnect(["codex", "status", "--json"], env)).stdout).current.main, "auto");

    const reon = await runFireconnect(["codex", "on"], env);
    assert.equal(reon.code, 0, reon.stderr);
    assert.match(await readFile(configPath, "utf8"), /^model = "nexus\/auto"$/m);
    const slugs = JSON.parse(await readFile(catalogPath, "utf8")).models.map((row) => row.slug);
    assert.deepEqual(slugs.filter((slug) => slug.endsWith("auto")), ["nexus/auto"], slugs.join(","));
    assert.equal(JSON.parse((await runFireconnect(["codex", "status", "--json"], env)).stdout).current.main, "auto");

    const off = await runFireconnect(["codex", "off"], { HOME: home });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(configPath, "utf8"), original);
    assert.equal(existsSync(catalogPath), false);
  });

  it("adds telemetry without replacing user headers and restores them on off", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-headers-"));
    const configPath = codexConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    const original = 'model_provider = "openai"\nmodel = "gpt-4.1"\n';
    await writeFile(configPath, original);

    const first = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on", "--model", "auto"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(first.code, 0, first.stderr);
    let config = await readFile(configPath, "utf8");
    let table = parseToml(config).tables["model_providers.fireworks-ai"];
    assert.equal(table.http_headers["User-Agent"], undefined);
    assert.equal(table.http_headers["X-Title"], "Codex");
    assert.equal(
      table.http_headers["HTTP-Referer"],
      FIRECONNECT_REFERER,
    );
    assert.equal(table.http_headers["X-FireRouter-Harness"], undefined);
    assert.equal(table.http_headers["Fireworks-Use-Case"], undefined);

    config = config.replace(
      /^http_headers = .*$/m,
      "http_headers = { User-Agent = 'custom-codex/1.0', X-User-Trace = 'keep', X-FireRouter-Harness = 'codex', Fireworks-Use-Case = 'coding', HTTP-Referer = 'fireconnect/v0.7.0' }\n"
        + "env_http_headers = { X-User-Env = 'USER_ENV', x-anthropic-api-key = 'OLD_ANTHROPIC' }",
    );
    await writeFile(configPath, config);

    const repeat = await runFireconnect(
      ["codex", "on"],
      { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "" },
    );
    assert.equal(repeat.code, 0, repeat.stderr);
    table = parseToml(await readFile(configPath, "utf8"))
      .tables["model_providers.fireworks-ai"];
    assert.equal(table.http_headers["X-User-Trace"], "keep");
    assert.equal(table.http_headers["User-Agent"], "custom-codex/1.0");
    assert.equal(table.http_headers["X-Title"], "Codex");
    assert.equal(
      table.http_headers["HTTP-Referer"],
      FIRECONNECT_REFERER,
    );
    assert.equal(table.http_headers["X-FireRouter-Harness"], undefined);
    assert.equal(table.http_headers["Fireworks-Use-Case"], undefined);
    assert.equal(table.env_http_headers["X-User-Env"], "USER_ENV");
    assert.equal(table.env_http_headers["x-anthropic-api-key"], undefined);
    assert.equal(table.env_http_headers["x-openai-api-key"], undefined);
    assert.equal(table.http_headers["x-fireworks-api-key"], "fw_test_key_12345");

    const off = await runFireconnect(
      ["codex", "off"],
      { HOME: home, FIREWORKS_API_KEY: "" },
    );
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(configPath, "utf8"), original);
  });

  it("on resolves API key from keychain when env is unset", async () => {
    await withoutEnvFireworksKey(async () => {
      const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-global-"));
      await mkdir(path.join(home, ".codex"), { recursive: true });
      await seedKeychainConfig(home, "fw_test_key_12345");

      const onResult = await runFireconnect(["codex", "on"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.equal(onResult.code, 0, onResult.stderr);
      assert.match(onResult.stdout, /Codex → Fireworks · auto/);

      const configPath = codexConfigPath(home);
      const enabled = await readFile(configPath, "utf8");
      assert.match(enabled, /model_provider = "fireworks-ai"/);
      assert.doesNotMatch(enabled, /profile = "fireconnect"/);
    });
  });

  it("on reuses a harness-local bearer token when global config and env are unset", async () => {
    await withoutEnvFireworksKey(async () => {
      const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-harness-literal-"));
      await writeCodexConfig(home, { apiKey: FW_CODEX_KEY, envRef: false });

      const onResult = await runFireconnect(["codex", "on"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.equal(onResult.code, 0, onResult.stderr);

      const config = await readFile(codexConfigPath(home), "utf8");
      assert.match(config, /"x-fireworks-api-key" = "fw_test_codex_key_00000000000000"/);
      assert.doesNotMatch(config, /experimental_bearer_token/);
      assert.doesNotMatch(config, /env_key = "FIREWORKS_API_KEY"/);

      const exportResult = await runFireconnect(["key", "export"], {
        HOME: home,
        FIREWORKS_API_KEY: "",
      });
      assert.equal(exportResult.code, 0, exportResult.stderr);
      assert.equal(exportResult.stdout.trim(), FW_CODEX_KEY);
    });
  });

  it("on with a stored key writes the literal key into the Fireworks key header", async () => {
    await withoutEnvFireworksKey(async () => {
      const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-env-on-"));
      await mkdir(path.join(home, ".codex"), { recursive: true });
      await seedKeychainConfig(home, "fw_test_key_12345");

      const env = { HOME: home };
      const onResult = await runFireconnect(["codex", "on", "--model", "auto"], env);
      assert.equal(onResult.code, 0);
      assert.match(onResult.stdout, /Codex → Fireworks · auto/);

      const config = await readFile(codexConfigPath(home), "utf8");
      assert.match(config, /"x-fireworks-api-key" = "fw_test_key_12345"/);
      assert.doesNotMatch(config, /experimental_bearer_token/);
      assert.doesNotMatch(config, /env_key = "FIREWORKS_API_KEY"/);
    });
  });

  it("on with a literal key header does not tighten config.toml permissions", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-env-perms-"));
    await mkdir(path.join(home, ".codex"), { recursive: true });
    const configPath = codexConfigPath(home);
    await seedKeychainConfig(home, "fw_test_key_12345");

    const env = { HOME: home };
    const onResult = await runFireconnect(["codex", "on", "--model", "auto"], env);
    assert.equal(onResult.code, 0);

    const enabled = await readFile(configPath, "utf8");
    assert.match(enabled, /"x-fireworks-api-key" = "fw_test_key_12345"/);
    assert.doesNotMatch(enabled, /env_key = "FIREWORKS_API_KEY"/);

    const st = await stat(configPath);
    assert.equal(st.mode & 0o700, 0o600, "config.toml should remain owner-readable/writable");
  });

  // What an earlier `on` wrote over provider headers kept as a sub-table: Codex
  // and the ChatGPT app refuse to load it ("duplicate key").
  const DUPLICATE_HEADERS_CONFIG = [
    'model_provider = "fireworks-ai"',
    'model = "auto"',
    "",
    '[projects."/work/app"]',
    'trust_level = "trusted"',
    "",
    "[model_providers.fireworks-ai.http_headers]",
    'x-fireworks-api-key = "fw_stale_key_00000"',
    "",
    "[model_providers.fireworks-ai]",
    'name = "Fireworks"',
    'base_url = "https://api.fireworks.ai/inference/v1"',
    'wire_api = "responses"',
    "requires_openai_auth = true",
    'http_headers = { "x-fireworks-api-key" = "fw_stale_key_00000" }',
    "",
  ].join("\n");

  it("on repairs a config.toml that defines the provider headers twice", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-duplicate-key-"));
    const configPath = codexConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    await writeFile(configPath, DUPLICATE_HEADERS_CONFIG);

    const on = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(on.code, 0, on.stderr);
    const raw = await readFile(configPath, "utf8");
    const doc = parseToml(raw);
    assert.equal(doc.tables["model_providers.fireworks-ai"].http_headers["x-fireworks-api-key"], "fw_test_key_12345");
    assert.equal(doc.tables['projects./work/app'].trust_level, "trusted");
    assert.doesNotMatch(raw, /fw_stale_key_00000/);
  });

  it("off repairs a config.toml that defines the provider headers twice", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-duplicate-key-off-"));
    const configPath = codexConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    await writeFile(configPath, DUPLICATE_HEADERS_CONFIG);

    const off = await runFireconnect(["codex", "off"], { HOME: home });
    assert.equal(off.code, 0, off.stderr);
    const raw = await readFile(configPath, "utf8");
    const doc = parseToml(raw);
    assert.equal(doc.root.model_provider, undefined);
    assert.equal(doc.tables["model_providers.fireworks-ai"], undefined);
    assert.equal(doc.tables['projects./work/app'].trust_level, "trusted");
  });

  it("on leaves config.toml unchanged rather than writing a file Codex can't load", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-invalid-rewrite-"));
    const configPath = codexConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    // Valid on its own, but `model_providers` is not a table, so adding the
    // Fireworks provider under it would make a file Codex rejects.
    const original = [
      'model = "gpt-4.1"',
      'model_providers = "example"',
      "",
    ].join("\n");
    await writeFile(configPath, original);

    const on = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.notEqual(on.code, 0);
    assert.match(on.stderr, /Left .*config\.toml unchanged/);
    assert.doesNotMatch(on.stderr, /fw_test_key_12345/);
    assert.equal(await readFile(configPath, "utf8"), original);
    // Nothing is left behind for a later `off` to restore over the file.
    await assert.rejects(access(codexBackupPath(codexDataDir(home), configPath)));
    assert.equal(existsSync(codexCatalogPath(home)), false);
  });

  it("off strips routing when backup is missing or contains Fireworks config", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-backup-"));
    await mkdir(path.join(home, ".codex"), { recursive: true });
    const configPath = codexConfigPath(home);
    const original = [
      'model_provider = "openai"',
      'model = "gpt-4.1"',
    ].join("\n") + "\n";
    await writeFile(configPath, original);

    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    assert.equal(
      (await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], env), await runFireconnect(["codex", "on", "--model", "auto"], env))).code,
      0,
    );

    const backupPath = codexBackupPath(codexDataDir(home), configPath);
    await unlink(backupPath);

    const legacyCanonical = (await readFile(configPath, "utf8")).replace(
      'model = "kimi-fast-latest"',
      'model = "accounts/fireworks/routers/kimi-fast-latest"',
    );
    await writeFile(configPath, legacyCanonical);
    assert.equal((await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], env), await runFireconnect(["codex", "on"], env))).code, 0);
    await assert.rejects(access(backupPath));
    assert.match(await readFile(configPath, "utf8"), /model = "nexus\/auto"/);

    let offResult = await runFireconnect(["codex", "off"], { HOME: home });
    assert.equal(offResult.code, 0);
    assert.match(offResult.stdout, /restored to your previous setup|was not connected/);

    let restored = await readFile(configPath, "utf8");
    assert.doesNotMatch(restored, /model_provider = "fireworks-ai"/);
    assert.doesNotMatch(restored, /\[model_providers\.fireworks-ai\]/);

    assert.equal((await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], env), await runFireconnect(["codex", "on"], env))).code, 0);
    const fireworksConfig = await readFile(configPath, "utf8");
    await writeJson(backupPath, {
      configPath: path.resolve(configPath),
      snapshot: { existed: true, raw: fireworksConfig },
    });

    offResult = await runFireconnect(["codex", "off"], { HOME: home });
    assert.equal(offResult.code, 0);
    assert.match(offResult.stdout, /restored to your previous setup|was not connected/);

    restored = await readFile(configPath, "utf8");
    assert.doesNotMatch(restored, /model_provider = "fireworks-ai"/);
    await assert.rejects(access(backupPath));
  });

  it("on snapshots and off restores when user already has fireworks-ai provider", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-existing-provider-"));
    await mkdir(path.join(home, ".codex"), { recursive: true });
    const configPath = codexConfigPath(home);
    const original = [
      'model_provider = "fireworks-ai"',
      'model = "accounts/fireworks/models/custom-model"',
      "",
      "[model_providers.fireworks-ai]",
      'name = "My Fireworks"',
      'base_url = "https://custom.example/v1"',
      'env_key = "FIREWORKS_API_KEY"',
      "",
    ].join("\n");
    await writeFile(configPath, original);
    if (process.platform !== "win32") await chmod(configPath, 0o640);

    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    assert.equal((await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], env), await runFireconnect(["codex", "on"], env))).code, 0);

    const enabled = await readFile(configPath, "utf8");
    assert.match(enabled, /model_provider = "fireworks-ai"/);
    assert.doesNotMatch(enabled, /profile = "fireconnect"/);
    assert.match(enabled, /base_url = "https:\/\/api\.fireworks\.ai\/inference\/v1"/);

    await unlink(configPath);
    const offResult = await runFireconnect(["codex", "off"], { HOME: home });
    assert.equal(offResult.code, 0);
    assert.match(offResult.stdout, /restored to your previous setup/);

    const restored = await readFile(configPath, "utf8");
    assert.equal(restored, original);
    if (process.platform !== "win32") assert.equal((await stat(configPath)).mode & 0o777, 0o640);
  });
});
