import { mkdtemp, readFile, writeFile, mkdir, unlink, stat, chmod } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import process from "node:process";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseCli } from "../../../lib/cli/parse-args.mjs";
import { codexModelSwitchTarget } from "../../../lib/harness/context.mjs";
import {
  CODEX_CATALOG_TOML_REF,
  codexCatalogPath,
  codexConfigPath,
  refreshCodexGatewayKey,
} from "../../../lib/harnesses/codex/core.mjs";
import { readGlobalConfig } from "../../../lib/config/global-config.mjs";
import { parseToml } from "../../../lib/harnesses/codex/toml.mjs";
import {
  FW_CODEX_KEY,
  mockServerlessModel,
  runFireconnect,
  seedServerlessCatalogCache,
  splitLoginArgs,
  withTempHome,
  writeCodexConfig,
} from "../../helpers.mjs";

describe("codex harness integration", () => {
  it("rejects Claude Code context suffixes", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-context-suffix-"));
    const result = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on", "--model", "kimi-k3[1m]"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /\[1m\] model suffixes are only supported by Claude Code/);
  });

  it("re-on preserves the model selected under the managed Fireworks provider", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-provider-model-"));
    const configPath = codexConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    await writeFile(configPath, [
      'model_provider = "fireworks-ai"',
      'model = "o4-mini"',
      "",
      "[model_providers.fireworks-ai]",
      'name = "Fireworks"',
      'base_url = "https://api.fireworks.ai/inference/v1"',
      'experimental_bearer_token = "fw_test_key_12345"',
      "",
    ].join("\n"));

    const result = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(result.code, 0, result.stderr);
    assert.equal(parseToml(await readFile(configPath, "utf8")).root.model, "o4-mini");
  });

  it("re-on prints recovery guidance when it keeps an unverified GPT selection", async () => {
    await withTempHome("codex-unverified-selection-", async (home) => {
      const slug = "gpt-example-account-only";
      const configPath = await writeCodexConfig(home);
      const config = await readFile(configPath, "utf8");
      await writeFile(configPath, config.replace(/^model = .*$/m,
        `model_catalog_json = "${CODEX_CATALOG_TOML_REF}"\nmodel = "${slug}"`));
      await writeFile(codexCatalogPath(home), JSON.stringify({
        models: [{ slug, base_instructions: "Saved account model." }],
      }));

      const result = await runFireconnect(["codex", "on"], {
        HOME: home,
        FIREWORKS_API_KEY: FW_CODEX_KEY,
        NEXUS_CACHE_DIR: path.join(home, ".nexus-cache"),
        NEXUS_CODEX_MODEL_PROBE: "0",
      });
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /Kept your Codex model selection, but Nexus couldn't verify access\./);
      assert.match(result.stdout, /To switch, run `nexus codex on --model auto`\./);
      assert.equal(parseToml(await readFile(configPath, "utf8")).root.model, slug);
    });
  });

  it("includes the custom Codex paths in noninteractive recovery and status advice", async () => {
    await withTempHome("codex-unverified-custom-path-", async (home) => {
      const codexHome = path.join(home, "custom home");
      const configPath = path.join(codexHome, "alternate config.toml");
      const dataDir = path.join(codexHome, "alternate data");
      const slug = "gpt-example-account-only";
      const defaultConfigPath = await writeCodexConfig(codexHome);
      const config = (await readFile(defaultConfigPath, "utf8")).replace(/^model = .*$/m, `model = "${slug}"`);
      await writeFile(defaultConfigPath, config);
      await writeFile(configPath, config);
      const savedCacheDir = process.env.NEXUS_CACHE_DIR;
      const cacheDir = path.join(home, "cache");
      process.env.NEXUS_CACHE_DIR = cacheDir;
      try {
        const rows = [
          mockServerlessModel({ name: "accounts/fireworks/models/minimax-latest" }),
          mockServerlessModel({ name: "accounts/fireworks/models/no-tools-latest", supports_tools: false }),
          mockServerlessModel({ name: "accounts/fireworks/models/example-replacement-1p2" }),
          mockServerlessModel({ name: "accounts/fireworks/models/example-replacement-1p3", supports_tools: false }),
        ];
        seedServerlessCatalogCache(home, rows);
        seedServerlessCatalogCache(codexHome, rows);
        const env = { HOME: home, FIREWORKS_API_KEY: FW_CODEX_KEY, NEXUS_CACHE_DIR: cacheDir, NEXUS_CODEX_MODEL_PROBE: "0" };
        const flags = ["--home", codexHome, "--config-path", configPath, "--data-dir", dataDir];
        const command = (model) => `\`nexus codex on --model ${model}\` with the same \`--home\`, \`--config-path\`, \`--data-dir\` values`;

        const status = await runFireconnect(["codex", "status", ...flags], env);
        assert.equal(status.code, 0, status.stderr);
        assert.ok(status.stdout.includes("To try Nexus Auto, run " + command("auto")), status.stdout);
        assert.doesNotMatch(status.stdout, /switch to an allowed model/);

        const statusJson = await runFireconnect(["codex", "status", "--json", ...flags], env);
        assert.equal(statusJson.code, 0, statusJson.stderr);
        const report = JSON.parse(statusJson.stdout).modelAccess;
        assert.deepEqual(report.blocked, []);
        assert.deepEqual(report.unverified, [{ slot: "main", model: slug }]);

        const globalStatus = await runFireconnect(["status", "--home", codexHome], env);
        assert.equal(globalStatus.code, 1, globalStatus.stderr);
        assert.match(globalStatus.stdout, /codex: Nexus couldn't verify current access to gpt-example-account-only/);
        assert.match(globalStatus.stdout, /To try Nexus Auto, run `nexus codex on --model auto` with the same `--home` values/);
        const globalStatusJson = await runFireconnect(["status", "--json", "--home", codexHome], env);
        assert.equal(globalStatusJson.code, 1, globalStatusJson.stderr);
        const globalReport = JSON.parse(globalStatusJson.stdout).perHarness.find(({ id }) => id === "codex").modelAccess;
        assert.deepEqual(globalReport, report);

        const explicit = await runFireconnect(["codex", "on", "--model", slug, ...flags], {
          ...env,
          NEXUS_TEST_CODEX_PS: "  301 /usr/local/bin/codex",
        });
        assert.notEqual(explicit.code, 0);
        assert.match(explicit.stderr, /Nexus couldn't verify current access to "gpt-example-account-only"/);
        assert.ok(explicit.stderr.includes(command("auto")), explicit.stderr);

        const on = await runFireconnect(["codex", "on", ...flags], env);
        assert.equal(on.code, 0, on.stderr);
        assert.ok(on.stderr.includes(command("example-replacement-1p2")), on.stderr);
        assert.doesNotMatch(on.stderr, /--model minimax-latest/);
        assert.doesNotMatch(on.stderr, /--model no-tools-latest/);
        assert.ok(on.stdout.includes(command("auto")), on.stdout);
        for (const output of [status.stdout, on.stdout, on.stderr]) {
          assert.ok(!output.split("\n").filter((line) => line.includes("nexus codex on --model")).some((line) => line.includes(codexHome)));
        }
        assert.equal(parseToml(await readFile(configPath, "utf8")).root.model, slug);
      } finally {
        if (savedCacheDir === undefined) delete process.env.NEXUS_CACHE_DIR;
        else process.env.NEXUS_CACHE_DIR = savedCacheDir;
      }
    });
  });

  it("gives the same switch advice for blocked models in Codex and global status", async () => {
    await withTempHome("codex-blocked-status-", async (home) => {
      const configPath = await writeCodexConfig(home);
      const config = await readFile(configPath, "utf8");
      await writeFile(configPath, config.replace(/^model = .*$/m, 'model = "accounts/fireworks/models/example-blocked"'));
      seedServerlessCatalogCache(home, [mockServerlessModel({ name: "accounts/fireworks/models/example-allowed" })]);
      const env = { HOME: home, FIREWORKS_API_KEY: FW_CODEX_KEY, NEXUS_CODEX_MODEL_PROBE: "0" };
      const advice = "Run `nexus codex on` to switch to an allowed model.";

      const codex = await runFireconnect(["codex", "status"], env);
      assert.equal(codex.code, 0, codex.stderr);
      assert.match(codex.stdout, /example-blocked isn't available to this account/);
      assert.ok(codex.stdout.includes(advice), codex.stdout);
      assert.doesNotMatch(codex.stdout, /To try Nexus Auto/);

      const global = await runFireconnect(["status"], env);
      assert.match(global.stdout, /codex:.*example-blocked isn't available to this account/);
      assert.ok(global.stdout.includes(advice), global.stdout);
    });
  });

  it("omits path values from model switch advice regardless of their spelling", () => {
    const home = path.resolve("alternate home");
    const dataDir = path.join(home, "“alternate data”");
    const configPath = String.raw`\\example-host\example-share\config.toml`;
    assert.equal(
      codexModelSwitchTarget({ home, configPath, dataDir }, "auto"),
      "`nexus codex on --model auto` with the same `--home`, `--config-path`, `--data-dir` values",
    );
  });

  it("includes the home flag only when the recovery command needs it", () => {
    const home = process.cwd();
    const recoveryArgs = ["codex", "on", "--model", "auto"];
    const target = "`nexus codex on --model auto`";
    const explicitTarget = target + " with the same `--home` values";
    const savedHome = process.env.HOME;
    const savedProfile = process.env.USERPROFILE;
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    try {
      Object.defineProperty(process, "platform", { ...platform, value: "win32" });
      delete process.env.HOME;
      delete process.env.USERPROFILE;
      assert.equal(codexModelSwitchTarget({ home }, "auto"), explicitTarget);
      assert.equal(parseCli(recoveryArgs).ctx.home, "");
      process.env.USERPROFILE = home;
      assert.equal(codexModelSwitchTarget({ home }, "auto"), explicitTarget);
      assert.equal(parseCli(recoveryArgs).ctx.home, "");
      assert.equal(parseCli([...recoveryArgs, "--home", home]).ctx.home, home);
      process.env.HOME = path.join(home, "different");
      assert.equal(codexModelSwitchTarget({ home }, "auto"), explicitTarget);
      process.env.HOME = home;
      assert.equal(codexModelSwitchTarget({ home }, "auto"), target);
      assert.equal(parseCli(recoveryArgs).ctx.home, home);
      delete process.env.HOME;
      Object.defineProperty(process, "platform", { ...platform, value: "linux" });
      assert.equal(codexModelSwitchTarget({ home }, "auto"), explicitTarget);
      assert.equal(parseCli(recoveryArgs).ctx.home, "");
    } finally {
      Object.defineProperty(process, "platform", platform);
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = savedProfile;
    }
  });

  it("re-on preserves a cataloged Fireworks gpt-oss model", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-gpt-oss-"));
    await mkdir(path.join(home, ".codex"), { recursive: true });
    seedServerlessCatalogCache(home, [
      mockServerlessModel({
        name: "accounts/fireworks/models/gpt-oss-120b",
        displayName: "GPT OSS 120B",
      }),
    ]);

    const seed = await runFireconnect(
      ["login", "--api-key", "fw_test_key_12345"],
      { HOME: home, FIREWORKS_API_KEY: "" },
    );
    assert.equal(seed.code, 0, seed.stderr);
    for (const args of [
      ["codex", "on", "--model", "gpt-oss-120b"],
      ["codex", "on"],
    ]) {
      const result = await runFireconnect(args, { HOME: home, FIREWORKS_API_KEY: "" });
      assert.equal(result.code, 0, result.stderr);
    }
    assert.equal(
      parseToml(await readFile(codexConfigPath(home), "utf8")).root.model,
      "gpt-oss-120b",
    );
  });

  it("first plain on seeds over an unreferenced catalog file", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-first-catalog-"));
    await mkdir(path.join(home, ".codex"), { recursive: true });
    await writeFile(codexCatalogPath(home), '{"models":[]}\n');

    const result = await (await runFireconnect(["login", "--api-key", "fw_cataloged_v1_adversarial000000"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(result.code, 0, result.stderr);
    const catalog = JSON.parse(await readFile(codexCatalogPath(home), "utf8"));
    assert.ok(catalog.models.some((model) => model.slug === "kimi-latest"));
  });

  it("off restores an unreferenced catalog file byte-for-byte", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-user-catalog-"));
    await mkdir(path.join(home, ".codex"), { recursive: true });
    const original = '{"models":[{"slug":"user-model"}]}\n';
    await writeFile(codexCatalogPath(home), original);

    if (process.platform !== "win32") await chmod(codexCatalogPath(home), 0o640);
    const on = await (await runFireconnect(["login", "--api-key", "fw_cataloged_v1_adversarial000000"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(on.code, 0, on.stderr);
    await unlink(codexCatalogPath(home));
    const off = await runFireconnect(["codex", "off"], { HOME: home });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(codexCatalogPath(home), "utf8"), original);
    if (process.platform !== "win32") assert.equal((await stat(codexCatalogPath(home))).mode & 0o777, 0o640);
  });

  it("adds an explicit model from a stale catalog cache", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-stale-cache-"));
    await mkdir(path.join(home, ".codex"), { recursive: true });
    seedServerlessCatalogCache(home, [
      mockServerlessModel({
        name: "accounts/fireworks/models/cached-model",
        displayName: "Cached Model",
      }),
    ]);

    const result = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on", "--model", "cached-model"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(result.code, 0, result.stderr);
    const catalog = JSON.parse(await readFile(codexCatalogPath(home), "utf8"));
    assert.ok(catalog.models.some((model) => model.slug === "cached-model"));
  });

  it("rejects the full firerouter router id as a model selection", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-firerouter-manual-"));
    await mkdir(path.join(home, ".codex"), { recursive: true });
    const result = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "" }), await runFireconnect([
        "codex",
        "on",
        "--model",
        "accounts/fireworks/routers/firerouter"], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "" }));
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /is no longer supported/);
    assert.equal(existsSync(codexConfigPath(home)), false);
  });

  it("a first plain on selects auto without Anthropic credentials", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-plain-on-"));
    await mkdir(path.join(home, ".codex"), { recursive: true });
    const result = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "" }), await runFireconnect(["codex", "on"], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "" }));
    assert.equal(result.code, 0, result.stderr);
    const config = await readFile(codexConfigPath(home), "utf8");
    assert.match(config, /model_provider = "fireworks-ai"/);
    assert.match(config, /^model = "nexus\/auto"$/m);
    assert.doesNotMatch(config, /x-anthropic-api-key/);
    assert.doesNotMatch(result.stderr, /ANTHROPIC_API_KEY or workspace BYOK/);
  });

  it("re-on without --model drops a FireRouter path to auto and keeps model_catalog_json", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-firerouter-path-reron-"));
    await mkdir(path.join(home, ".codex"), { recursive: true });
    const apiKey = "fw_cataloged_v1_adversarial000000";
    const first = await (await runFireconnect(["login", "--api-key", apiKey], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(first.code, 0, first.stderr);
    // What an earlier release wrote for `--model firerouter/test-model`.
    const seededConfig = (await readFile(codexConfigPath(home), "utf8"))
      .replace(/^model = .*$/m, 'model = "firerouter/test-model"');
    await writeFile(codexConfigPath(home), seededConfig);
    const seededCatalog = JSON.parse(await readFile(codexCatalogPath(home), "utf8"));
    seededCatalog.models.push({ slug: "firerouter/test-model", display_name: "FireRouter · Test" });
    await writeFile(codexCatalogPath(home), JSON.stringify(seededCatalog));
    const afterSelect = await readFile(codexConfigPath(home), "utf8");
    assert.match(afterSelect, /model = "firerouter\/test-model"/);
    assert.match(afterSelect, /model_catalog_json/);

    const rerun = await (await runFireconnect(["login", "--api-key", apiKey], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(rerun.code, 0, rerun.stderr);
    const afterRerun = await readFile(codexConfigPath(home), "utf8");
    assert.match(afterRerun, /^model = "nexus\/auto"$/m);
    assert.match(afterRerun, /model_catalog_json/);
    const slugs = JSON.parse(await readFile(codexCatalogPath(home), "utf8")).models.map((row) => row.slug);
    assert.ok(slugs.includes("nexus/auto"));
    assert.ok(!slugs.includes("firerouter/test-model"));
  });

  it("fresh on with --model seeds the full catalog, not just the selected model", async () => {
    // The ChatGPT app dropdown lists whatever the catalog file holds. A fresh
    // `--model` run used to write only the selected row, leaving a one-entry
    // menu; seed the whole fetched catalog so every Fireworks model is pickable.
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-fresh-model-full-"));
    await mkdir(path.join(home, ".codex"), { recursive: true });
    seedServerlessCatalogCache(home, [
      mockServerlessModel({
        name: "accounts/fireworks/models/alpha-one",
        displayName: "Alpha One",
      }),
      mockServerlessModel({
        name: "accounts/fireworks/models/beta-two",
        displayName: "Beta Two",
      }),
    ]);
    const result = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on", "--model", "beta-two"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(result.code, 0, result.stderr);
    assert.match(await readFile(codexConfigPath(home), "utf8"), /model = "beta-two"/);
    const slugs = JSON.parse(await readFile(codexCatalogPath(home), "utf8"))
      .models.map((row) => row.slug);
    assert.ok(slugs.includes("beta-two"));
    assert.ok(slugs.includes("alpha-one"), `expected full catalog, got ${slugs.join(",")}`);
  });

  it("second on with no changes is a file-level no-op", async () => {
    // The thin mock catalog also exercises context repair.
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-rerun-noop-"));
    const { login, rest } = splitLoginArgs(
      ["codex", "on", "--api-key", "fw_cataloged_rerun_key_0000000000", "--model", "kimi-latest"],
    );
    const seed = await runFireconnect(login, { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(seed.code, 0, seed.stderr);
    const args = rest;
    const first = await runFireconnect(args, { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(first.code, 0, first.stderr);
    const catalog = JSON.parse(await readFile(codexCatalogPath(home), "utf8"));
    const kimi = catalog.models.find((entry) => entry.slug === "kimi-latest");
    assert.ok(kimi);
    assert.ok(kimi.context_window > 0, `expected usable context, got ${kimi.context_window}`);
    const configBefore = await readFile(codexConfigPath(home), "utf8");
    const catalogBefore = await readFile(codexCatalogPath(home), "utf8");
    const configMtime = (await stat(codexConfigPath(home))).mtimeMs;
    const catalogMtime = (await stat(codexCatalogPath(home))).mtimeMs;
    const second = await runFireconnect(args, { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(second.code, 0, second.stderr);
    assert.equal(await readFile(codexConfigPath(home), "utf8"), configBefore);
    assert.equal(await readFile(codexCatalogPath(home), "utf8"), catalogBefore);
    assert.equal((await stat(codexConfigPath(home))).mtimeMs, configMtime);
    assert.equal((await stat(codexCatalogPath(home))).mtimeMs, catalogMtime);
  });

  it("rejects MiniMax models with an explanatory error", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-minimax-"));
    await mkdir(path.join(home, ".codex"), { recursive: true });
    const result = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "" }), await runFireconnect(["codex", "on", "--model", "minimax-m3"], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "" }));
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /MiniMax is not supported with Codex/);
    assert.match(result.stderr, /Responses API/);
    assert.match(result.stderr, /tool_calls/);
  });

  it("rejects re-on when config already has a MiniMax model", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-minimax-reon-"));
    const configPath = codexConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    await writeFile(configPath, [
      'model_provider = "fireworks-ai"',
      'model = "minimax-m3"',
      "",
      "[model_providers.fireworks-ai]",
      'name = "Fireworks"',
      'base_url = "https://api.fireworks.ai/inference/v1"',
      'wire_api = "responses"',
      'experimental_bearer_token = "fw_test_key_12345"',
      "requires_openai_auth = false",
      "",
    ].join("\n"));

    const result = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /MiniMax is not supported with Codex/);
    assert.match(result.stderr, /Responses API/);
  });

  it("a plain on signs Codex in and keeps the key in a header", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-chatgpt-login-"));
    const configPath = codexConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    const original = 'model = "example-model"\n';
    await writeFile(configPath, original);

    const on = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(on.code, 0, on.stderr);
    assert.match(on.stdout, /sign in with ChatGPT and GPT turns use your plan/);
    assert.doesNotMatch(on.stdout, /fireconnect key export \| codex login --with-api-key/);
    const table = parseToml(await readFile(configPath, "utf8")).tables["model_providers.fireworks-ai"];
    assert.equal(table.requires_openai_auth, true);
    assert.equal(table.experimental_bearer_token, undefined);
    assert.equal(table.http_headers["x-fireworks-api-key"], "fw_test_key_12345");
    assert.equal((await readGlobalConfig(home)).harnesses.codex?.chatgptLogin, undefined);

    // Upgrades and migrations re-run a plain `on`; the mode must survive it.
    const reOn = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(reOn.code, 0, reOn.stderr);
    const reTable = parseToml(await readFile(configPath, "utf8")).tables["model_providers.fireworks-ai"];
    assert.equal(reTable.requires_openai_auth, true);
    assert.equal(reTable.experimental_bearer_token, undefined);

    const off = await runFireconnect(["codex", "off"], { HOME: home });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(configPath, "utf8"), original);
  });

  it("key rotation keeps Codex's sign-in mode", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-chatgpt-rotate-"));
    const configPath = codexConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    const on = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(on.code, 0, on.stderr);

    assert.equal(
      await refreshCodexGatewayKey({ configPath, fireworksKey: "fw_rotated_key_67890" }),
      true,
    );
    const table = parseToml(await readFile(configPath, "utf8")).tables["model_providers.fireworks-ai"];
    assert.equal(table.requires_openai_auth, true);
    assert.equal(table.experimental_bearer_token, undefined);
    assert.equal(table.http_headers["x-fireworks-api-key"], "fw_rotated_key_67890");
    assert.equal(
      await refreshCodexGatewayKey({ configPath, fireworksKey: "fw_rotated_key_67890" }),
      false,
    );
  });

  it("key rotation replaces a stale key held in an http_headers sub-table", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-chatgpt-rotate-subtable-"));
    const configPath = codexConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    const on = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(on.code, 0, on.stderr);
    const written = await readFile(configPath, "utf8");
    const { http_headers: headers } = parseToml(written).tables["model_providers.fireworks-ai"];
    const subTable = Object.entries({ ...headers, "x-fireworks-api-key": "fw_revoked_key_00000" })
      .map(([name, value]) => `${name} = "${value}"`)
      .join("\n");
    await writeFile(
      configPath,
      `${written.replace(/^http_headers = .*\n/m, "")}\n[model_providers.fireworks-ai.http_headers]\n${subTable}\n`,
    );

    assert.equal(
      await refreshCodexGatewayKey({ configPath, fireworksKey: "fw_rotated_key_67890" }),
      true,
    );
    const rotated = await readFile(configPath, "utf8");
    const table = parseToml(rotated).tables["model_providers.fireworks-ai"];
    assert.deepEqual({ ...table.http_headers }, { ...headers, "x-fireworks-api-key": "fw_rotated_key_67890" });
    assert.doesNotMatch(rotated, /fw_revoked_key_00000/);
    assert.doesNotMatch(rotated, /\[model_providers\.fireworks-ai\.http_headers\]/);
  });

  it("there is no flag to turn Codex's sign-in on or off", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-chatgpt-login-flag-"));
    for (const flag of ["--chatgpt-login", "--no-chatgpt-login"]) {
      const result = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on", flag], { HOME: home, FIREWORKS_API_KEY: "" }));
      assert.notEqual(result.code, 0, flag);
      assert.match(result.stderr, new RegExp(`Unknown argument: ${flag}`), flag);
    }
  });

  it("an open model keeps Codex's sign-in, the Fireworks key header, and the GPT rows", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-codex-chatgpt-switch-"));
    const configPath = codexConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    seedServerlessCatalogCache(home, [
      mockServerlessModel({ name: "accounts/fireworks/models/example-model", displayName: "Example" }),
    ]);
    const on = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(on.code, 0, on.stderr);

    const switched = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on", "--model", "example-model"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(switched.code, 0, switched.stderr);
    assert.match(switched.stdout, /Codex keeps its own sign-in/);
    const doc = parseToml(await readFile(configPath, "utf8"));
    assert.equal(doc.root.model, "example-model");
    const table = doc.tables["model_providers.fireworks-ai"];
    assert.equal(table.requires_openai_auth, true);
    assert.equal(table.experimental_bearer_token, undefined);
    assert.equal(table.http_headers?.["x-fireworks-api-key"], "fw_test_key_12345");
    const slugs = JSON.parse(await readFile(codexCatalogPath(home), "utf8")).models.map((row) => row.slug);
    assert.ok(!slugs.includes("firerouter"), slugs.join(", "));
    assert.ok(slugs.includes("gpt-6-astra"), slugs.join(", "));
    assert.ok(slugs.includes("example-model"), slugs.join(", "));
  });
});
