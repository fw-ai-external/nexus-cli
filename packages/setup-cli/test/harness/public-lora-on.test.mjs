import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";

import { itIfSqlite, mockServerlessModel, runFireconnect, seedServerlessCatalogCache, withTempHome } from "../helpers.mjs";

const KEY = "fw_test_cataloged_public_lora_00";
// The mock gateway answers this key's model list with 404, but still finds the LoRA.
const UNLISTED_KEY = "fw_test_public_lora_no_list_0000";
const SLUG = "example-public-lora";
const FULL = `accounts/fireworks/models/${SLUG}`;

async function on(home, args) {
  await runFireconnect(["login", "--api-key", KEY], { HOME: home });
  return runFireconnect(args, { HOME: home });
}

describe("on with a public LoRA writes the full name inference accepts", () => {
  for (const typed of [SLUG, FULL]) {
    it(`Claude Code: --model and a tier slot, typed as ${typed}`, () => withTempHome("nexus-lora-claude-", async (home) => {
      const result = await on(home, ["claude", "on", "--model", typed, "--opus", typed]);
      assert.equal(result.code, 0, result.stderr);
      const settings = JSON.parse(await readFile(path.join(home, ".claude", "settings.json"), "utf8"));
      assert.equal(settings.model.replace(/\[1m\]$/, ""), FULL);
      assert.equal(settings.env.ANTHROPIC_DEFAULT_OPUS_MODEL.replace(/\[1m\]$/, ""), FULL);
    }));

    it(`Codex: --model typed as ${typed}`, () => withTempHome("nexus-lora-codex-", async (home) => {
      const result = await on(home, ["codex", "on", "--model", typed]);
      assert.equal(result.code, 0, result.stderr);
      const config = await readFile(path.join(home, ".codex", "config.toml"), "utf8");
      assert.match(config, new RegExp(`^model = "${FULL}"$`, "m"));
    }));
  }

  it("keeps the full name when the model list can't refresh and the cache has no account list", () => withTempHome("nexus-lora-partial-", async (home) => {
    const env = { HOME: home, NEXUS_CACHE_DIR: path.join(home, "cache") };
    const previousCacheDir = process.env.NEXUS_CACHE_DIR;
    process.env.NEXUS_CACHE_DIR = env.NEXUS_CACHE_DIR;
    try {
      seedServerlessCatalogCache(home, [mockServerlessModel({ id: "accounts/fireworks/models/example-coding-model" })]);
    } finally {
      if (previousCacheDir === undefined) delete process.env.NEXUS_CACHE_DIR;
      else process.env.NEXUS_CACHE_DIR = previousCacheDir;
    }
    await runFireconnect(["login", "--api-key", UNLISTED_KEY], env);
    const claude = await runFireconnect(["claude", "on", "--model", SLUG, "--opus", SLUG], env);
    assert.equal(claude.code, 0, claude.stderr);
    const settings = JSON.parse(await readFile(path.join(home, ".claude", "settings.json"), "utf8"));
    assert.equal(settings.model.replace(/\[1m\]$/, ""), FULL);
    assert.equal(settings.env.ANTHROPIC_DEFAULT_OPUS_MODEL.replace(/\[1m\]$/, ""), FULL);
    const codex = await runFireconnect(["codex", "on", "--model", SLUG], env);
    assert.equal(codex.code, 0, codex.stderr);
    assert.match(await readFile(path.join(home, ".codex", "config.toml"), "utf8"), new RegExp(`^model = "${FULL}"$`, "m"));
  }));

  /** Whether a harness file (not Nexus's own state) holds the full name. */
  async function harnessConfigHasFullName(home) {
    for (const entry of await readdir(home, { recursive: true, withFileTypes: true })) {
      const file = path.join(entry.parentPath, entry.name);
      if (!entry.isFile() || /^(\.nexus|cache)$/.test(path.relative(home, file).split(path.sep)[0])) continue;
      if ((await readFile(file, "utf8")).includes(FULL)) return true;
    }
    return false;
  }

  const APP_FILES = { cursor: ["--db-path", "state.vscdb"], vscode: ["--vscode-path", "chatLanguageModels.json"] };

  for (const harness of ["claude", "codex", "opencode", "factory", "pi", "pi-roam", "hermes", "deepseek", "copilot-cli", "cursor", "vscode"]) {
    (harness === "cursor" ? itIfSqlite : it)(`${harness} status uses the short name with and without a cached model list`, () => withTempHome("nexus-lora-status-", async (home) => {
      const env = { HOME: home, NEXUS_CACHE_DIR: path.join(home, "cache") };
      await runFireconnect(["login", "--api-key", KEY], env);
      const tier = harness === "claude" ? ["--opus", SLUG] : [];
      const [flag, file] = APP_FILES[harness] ?? [];
      const appPath = flag ? [flag, path.join(home, file)] : [];
      // --force: a real Cursor or VS Code may be open on a dev machine.
      const result = await runFireconnect([harness, "on", "--model", SLUG, ...tier, ...appPath, ...(flag ? ["--force"] : [])], env);
      assert.equal(result.code, 0, result.stderr);
      assert.ok(await harnessConfigHasFullName(home), "the harness config keeps the full name");
      const assertShort = async () => {
        const { stdout } = await runFireconnect([harness, "status", "--json", ...appPath], env);
        const payload = JSON.parse(stdout);
        if (harness === "copilot-cli") assert.equal(payload.selectedModel, `fireworks/${SLUG}`);
        else if (!flag) assert.equal(payload.current.main, SLUG);
        if (harness === "claude") assert.equal(payload.current.opus, SLUG);
        if (flag || payload.registeredModels) {
          assert.ok(payload.registeredModels.some((id) => id.replace(/\[1m\]$/, "") === SLUG), stdout);
        }
        // Pi's `model` is the raw setting, which holds full names for every model.
        if (harness === "pi") delete payload.model;
        assert.ok(!JSON.stringify(payload).includes(FULL), stdout);
      };
      await assertShort();
      await rm(env.NEXUS_CACHE_DIR, { recursive: true, force: true });
      await assertShort();
    }));
  }
});
