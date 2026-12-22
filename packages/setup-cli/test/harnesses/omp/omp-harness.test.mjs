import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { parse } from "yaml";
import {
  disableOmpFireworks,
  enableOmpFireworks,
  ompBackupPath,
  ompConfigPath,
  ompDataDir,
  ompModelsPathForConfig,
  ompRoutedByNexus,
  readOmpConfigIfExists,
  readOmpModelsIfExists,
  refreshOmpGatewayKey,
  removeOmpSavedProviderKeys,
} from "../../../lib/harnesses/omp/core.mjs";
import { buildServerlessCatalogSnapshot } from "../../../lib/fireworks/models.mjs";
import {
  cacheServerlessCatalogSnapshot,
  setServerlessCatalogSnapshot,
} from "../../../lib/fireworks/serverless-catalog-cache.mjs";
import { mockServerlessModel, runFireconnect } from "../../helpers.mjs";

const KEY = "fw_test_key_12345";
const TELEMETRY = { "X-Title": "omp", "HTTP-Referer": "nexus/v0.12.10" };

const ORIGINAL_CONFIG = [
  "# my omp setup",
  "theme:",
  "  dark: titanium",
  "modelRoles:",
  "  default: openai/gpt-5",
  "  smol: openai/gpt-5-mini",
  "defaultThinkingLevel: auto",
  "",
].join("\n");
const ORIGINAL_MODELS = [
  "# my models",
  "providers:",
  "  ollama:",
  "    baseUrl: http://localhost:11434/v1",
  "    api: openai-completions",
  "    apiKey: ollama",
  "    models:",
  "      - id: llama3",
  "",
].join("\n");

const CATALOG_ROWS = [
  mockServerlessModel({ id: "accounts/fireworks/models/deepseek-v4-flash" }),
  mockServerlessModel({
    id: "accounts/fireworks/models/glm-5p3-flash",
    display_name: "GLM 5.3 Flash",
    serverless_mode: "ultrafast",
    usage_identifier: "accounts/fireworks/routers/glm-5p3-flash-ultrafast",
  }),
  mockServerlessModel({
    id: "accounts/fireworks/models/glm-5p2",
    display_name: "GLM 5.2",
    serverless_mode: "fast",
    usage_identifier: "accounts/fireworks/routers/glm-5p2-fast",
  }),
];

function seedCatalog(home) {
  const prevHome = process.env.HOME;
  process.env.HOME = home;
  try {
    cacheServerlessCatalogSnapshot(buildServerlessCatalogSnapshot(CATALOG_ROWS));
  } finally {
    process.env.HOME = prevHome;
    setServerlessCatalogSnapshot(null);
  }
}

function ompPaths(home) {
  const configPath = ompConfigPath(home);
  return {
    configPath,
    modelsPath: ompModelsPathForConfig(configPath),
    dataDir: ompDataDir(home),
  };
}

async function seedOmp(home, { config = ORIGINAL_CONFIG, models = ORIGINAL_MODELS } = {}) {
  const paths = ompPaths(home);
  await mkdir(path.dirname(paths.configPath), { recursive: true, mode: 0o700 });
  if (config !== null) await writeFile(paths.configPath, config, { mode: 0o600 });
  if (models !== null) await writeFile(paths.modelsPath, models, { mode: 0o600 });
  return paths;
}

async function exists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

describe("omp harness core", () => {
  it("on writes the provider, Nexus-only rows, headers, extension; off restores byte-for-byte", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-omp-"));
    try {
      const paths = await seedOmp(home);
      const result = await enableOmpFireworks({
        ...paths,
        effectiveApiKey: KEY,
        modelId: "auto",
        telemetryHeaders: TELEMETRY,
        byokHeaders: { "x-anthropic-api-key": "sk-ant-test" },
        catalogModelIds: [
          "accounts/fireworks/models/deepseek-v4-flash",
          "accounts/fireworks/routers/glm-5p3-flash-ultrafast",
          "accounts/fireworks/routers/glm-5p2-fast",
        ],
      });
      assert.equal(result.model, "auto");

      const configRaw = await readFile(paths.configPath, "utf8");
      assert.match(configRaw, /# my omp setup/);
      const config = parse(configRaw);
      assert.equal(config.modelRoles.default, "fireworks/auto");
      assert.equal(config.modelRoles.smol, "openai/gpt-5-mini");
      assert.equal(config.theme.dark, "titanium");

      const modelsRaw = await readFile(paths.modelsPath, "utf8");
      assert.match(modelsRaw, /# my models/);
      const models = parse(modelsRaw);
      assert.deepEqual(models.providers.ollama, parse(ORIGINAL_MODELS).providers.ollama);
      const provider = models.providers.fireworks;
      assert.equal(provider.baseUrl, "https://api.fireworks.ai/inference/v1");
      assert.equal(provider.apiKey, KEY);
      assert.deepEqual(provider.headers, { ...TELEMETRY, "x-anthropic-api-key": "sk-ant-test" });
      const ids = provider.models.map((row) => row.id);
      assert.deepEqual(ids, ["auto", "glm-5.3-flash-ultrafast"]);
      const auto = provider.models[0];
      assert.equal(auto.api, "openai-completions");
      assert.equal(auto.contextWindow, 1048575);
      assert.equal(auto.maxTokens, 131072);
      assert.deepEqual(auto.input, ["text", "image"]);
      assert.deepEqual(auto.compat, { wireModelIdMode: "firepass", sessionHeader: "x-session-affinity" });
      const router = provider.models[1];
      assert.equal(router.api, "openai-completions");
      assert.equal(router.reasoning, true);
      assert.deepEqual(router.compat, { wireModelIdMode: "firepass", sessionHeader: "x-session-affinity" });

      const extensionDir = path.join(path.dirname(paths.configPath), "extensions", "fireworks-nexus");
      assert.equal(await exists(path.join(extensionDir, "index.js")), true);
      assert.equal(await exists(path.join(extensionDir, ".nexus-owned")), true);
      if (process.platform !== "win32") {
        assert.equal((await stat(paths.modelsPath)).mode & 0o777, 0o600);
        assert.equal((await stat(paths.configPath)).mode & 0o777, 0o600);
      }

      const { config: currentConfig, models: currentModels } = {
        config: (await readOmpConfigIfExists(paths.configPath)).config,
        models: (await readOmpModelsIfExists(paths.modelsPath)).models,
      };
      assert.equal(await ompRoutedByNexus(paths, currentConfig, currentModels), true);

      assert.equal(await disableOmpFireworks(paths), "restored");
      assert.equal(await readFile(paths.configPath, "utf8"), ORIGINAL_CONFIG);
      assert.equal(await readFile(paths.modelsPath, "utf8"), ORIGINAL_MODELS);
      assert.equal(await exists(extensionDir), false);
      assert.equal(await exists(ompBackupPath(paths.dataDir, paths.configPath)), false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("creates config.yml and models.yml when omp had none, and removes them on off", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-omp-fresh-"));
    try {
      const paths = ompPaths(home);
      await enableOmpFireworks({
        ...paths,
        effectiveApiKey: KEY,
        telemetryHeaders: TELEMETRY,
        catalogModelIds: [],
      });
      assert.equal(parse(await readFile(paths.configPath, "utf8")).modelRoles.default, "fireworks/auto");
      assert.equal(parse(await readFile(paths.modelsPath, "utf8")).providers.fireworks.apiKey, KEY);
      assert.equal(await disableOmpFireworks(paths), "restored");
      assert.equal(await exists(paths.configPath), false);
      assert.equal(await exists(paths.modelsPath), false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("surgical off keeps edits made while connected and removes only Nexus's provider and role", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-omp-edits-"));
    try {
      const paths = await seedOmp(home);
      await enableOmpFireworks({
        ...paths,
        effectiveApiKey: KEY,
        modelId: "auto",
        telemetryHeaders: TELEMETRY,
        catalogModelIds: [],
      });
      const config = parse(await readFile(paths.configPath, "utf8"));
      config.editor = { vim: true };
      await writeFile(paths.configPath, `${JSON.stringify(config, null, 2)}\n`);
      const models = parse(await readFile(paths.modelsPath, "utf8"));
      models.providers.ollama.baseUrl = "http://127.0.0.1:9999/v1";
      await writeFile(paths.modelsPath, `${JSON.stringify(models, null, 2)}\n`);

      assert.equal(await disableOmpFireworks(paths), "stripped");
      const restoredConfig = parse(await readFile(paths.configPath, "utf8"));
      assert.equal(restoredConfig.modelRoles.default, "openai/gpt-5");
      assert.deepEqual(restoredConfig.editor, { vim: true });
      const restoredModels = parse(await readFile(paths.modelsPath, "utf8"));
      assert.equal(restoredModels.providers.fireworks, undefined);
      assert.equal(restoredModels.providers.ollama.baseUrl, "http://127.0.0.1:9999/v1");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("rotates the literal key and strips saved provider headers", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-omp-keysync-"));
    try {
      const paths = await seedOmp(home);
      await enableOmpFireworks({
        ...paths,
        effectiveApiKey: KEY,
        telemetryHeaders: TELEMETRY,
        byokHeaders: { "x-openai-api-key": "sk-openai-test" },
        catalogModelIds: [],
      });
      const nextKey = "fw_test_key_rotated_123456";
      assert.equal(await refreshOmpGatewayKey({ ...paths, fireworksKey: nextKey }), true);
      let models = parse(await readFile(paths.modelsPath, "utf8"));
      assert.equal(models.providers.fireworks.apiKey, nextKey);
      assert.equal(await refreshOmpGatewayKey({ ...paths, fireworksKey: nextKey }), false);

      assert.equal(await removeOmpSavedProviderKeys({ ...paths, headerNames: ["x-openai-api-key"] }), true);
      models = parse(await readFile(paths.modelsPath, "utf8"));
      assert.deepEqual(models.providers.fireworks.headers, TELEMETRY);
      assert.equal(await disableOmpFireworks(paths), "restored");
      assert.equal(await readFile(paths.modelsPath, "utf8"), ORIGINAL_MODELS);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("leaves a hand-written Fireworks setup alone when Nexus never connected", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-omp-own-"));
    try {
      const ownConfig = "modelRoles:\n  default: fireworks/auto\n";
      const ownModels = "providers:\n  fireworks:\n    api: openai-completions\n    baseUrl: https://api.fireworks.ai/inference/v1\n    apiKey: fw_user_key\n";
      const paths = await seedOmp(home, { config: ownConfig, models: ownModels });
      assert.equal(await disableOmpFireworks(paths), "unchanged");
      assert.equal(await readFile(paths.configPath, "utf8"), ownConfig);
      assert.equal(await readFile(paths.modelsPath, "utf8"), ownModels);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("omp harness CLI", () => {
  it("on/status/re-on/off round-trip with a seeded catalog", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-omp-cli-"));
    try {
      const paths = await seedOmp(home);
      await mkdir(path.join(home, ".omp", "agent", "sessions"), { recursive: true });
      seedCatalog(home);
      const env = { HOME: home, FIREWORKS_API_KEY: "" };

      const login = await runFireconnect(["login", "--api-key", KEY], env);
      assert.equal(login.code, 0, login.stderr);
      const on = await runFireconnect(["omp", "on", "--model", "accounts/fireworks/routers/glm-5p3-flash-ultrafast"], env);
      assert.equal(on.code, 0, on.stderr);
      assert.match(on.stdout, /glm-5\.3-flash-ultrafast/);

      const status = await runFireconnect(["omp", "status", "--json"], env);
      assert.equal(status.code, 0, status.stderr);
      const payload = JSON.parse(status.stdout);
      assert.equal(payload.harness, "omp");
      assert.equal(payload.provider, "fireworks");
      assert.equal(payload.hasAuthToken, true);
      assert.equal(payload.apiKeyMode, "literal");
      assert.equal(payload.current.main, "glm-5.3-flash-ultrafast");
      const models = parse(await readFile(paths.modelsPath, "utf8"));
      assert.deepEqual(
        models.providers.fireworks.models.map((row) => row.id),
        ["auto", "glm-5.3-flash-ultrafast"],
      );

      // A plain re-on keeps the active model and keeps the first snapshot.
      const reon = await runFireconnect(["omp", "on"], env);
      assert.equal(reon.code, 0, reon.stderr);
      assert.equal(
        parse(await readFile(paths.configPath, "utf8")).modelRoles.default,
        "fireworks/glm-5.3-flash-ultrafast",
      );
      const off = await runFireconnect(["omp", "off"], env);
      assert.equal(off.code, 0, off.stderr);
      assert.equal(await readFile(paths.configPath, "utf8"), ORIGINAL_CONFIG);
      assert.equal(await readFile(paths.modelsPath, "utf8"), ORIGINAL_MODELS);

      const statusOff = await runFireconnect(["omp", "status", "--json"], env);
      assert.equal(JSON.parse(statusOff.stdout).provider, "default");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("a login key rotation updates an enabled omp models.yml", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-omp-cli-rotate-"));
    try {
      const paths = await seedOmp(home);
      await mkdir(path.join(home, ".omp", "agent", "sessions"), { recursive: true });
      seedCatalog(home);
      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);
      assert.equal((await runFireconnect(["omp", "on"], env)).code, 0);
      const nextKey = "fw_test_key_rotated_123456";
      const rotate = await runFireconnect(["login", "--api-key", nextKey], env);
      assert.equal(rotate.code, 0, rotate.stderr);
      const models = parse(await readFile(paths.modelsPath, "utf8"));
      assert.equal(models.providers.fireworks.apiKey, nextKey);
      assert.equal((await runFireconnect(["omp", "off"], env)).code, 0);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
