import test from "node:test";
import assert from "node:assert/strict";
import { chmod, lstat, mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  createAutoKeysLoader, createAutoProvidersLoader, createLegacyGatewayKeyLoader, createLineupLoader, createShimServer, isEntrypoint,
} from "../../../lib/harnesses/claude-desktop/shim.mjs";
import {
  detectConnectors, migrateSkillsPlugin, DEFAULT_MODEL_MAP, firstPartyDir, thirdPartyDir,
  customModelEntry, disableProfileLane, egressHosts, enableProfileLane, readProfileStatus, restartShim, shimNotReadyMessage, waitForShim,
  detectShimProfileId, readClaudeDesktopProfileKey, readProfileState, readWrittenProfiles,
  RETAINED_CONNECTORS_LABEL, shimStatePath, syncReportLines, withProfileStateLock,
} from "../../../lib/harnesses/claude-desktop/profile-lane.mjs";
import desktop from "../../../lib/harnesses/claude-desktop/index.mjs";
import { ensureShimSecret, readShimSecret, shimSecretPath } from "../../../lib/harnesses/claude-desktop/shim-auth.mjs";
import { migrateClaudeDesktopEgressOnUpgrade } from "../../../lib/harnesses/claude-desktop/upgrade-migrations.mjs";
import { CAN_SYMLINK, IS_WINDOWS, seedKeychainConfig, withoutEnvFireworksKey, withTempHomeEnv } from "../../helpers.mjs";
import { isHarnessEnabled } from "../../../lib/config/global-config.mjs";
import { GEMINI_4_NEON_MODEL_ID } from "../../../lib/fireworks/model-id.mjs";
import { catalogKeyFingerprint, scopedCacheFilePath } from "../../../lib/fireworks/serverless-catalog-cache.mjs";
import { listRoutedHarnessIds } from "../../../lib/harness/registry.mjs";
import { HARNESS } from "../../../lib/harness/id.mjs";
import { resolveHarnessCommand, resolveHarnessCommandAsync } from "../../../lib/harness/detect.mjs";

process.env.NEXUS_TEST = "1";

// `on` refuses Windows by design (SUPPORTED_PLATFORMS), so specs that drive the
// real enable flow only run where Claude Desktop is supported.
const DESKTOP_FLOW = { skip: IS_WINDOWS && "Claude Desktop support requires macOS or Linux" };
const POSIX_MODES = { skip: IS_WINDOWS && "POSIX file modes do not exist on Windows" };
const SYMLINKS = { skip: !CAN_SYMLINK && "creating symlinks needs Developer Mode or elevation on Windows" };

async function tempHome() {
  const home = await mkdtemp(path.join(tmpdir(), "fc-profile-lane-"));
  return { home, cleanup: () => rm(home, { recursive: true, force: true }) };
}

function withTempDesktopHome(prefix, fn) {
  return withTempHomeEnv(prefix, async (home) => {
    const previous = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(home, ".config");
    try {
      return await fn(home);
    } finally {
      if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previous;
    }
  });
}

async function writeSession(home, deployment, account, name, servers) {
  const root = deployment === "Claude-3p" ? thirdPartyDir(home) : firstPartyDir(home);
  const dir = path.join(root, "local-agent-mode-sessions", account, "org");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, name), JSON.stringify({
    sessionId: name, remoteMcpServersConfig: servers,
  }));
}

test("detectConnectors dedupes by name across sessions and deployments", async () => {
  const { home, cleanup } = await tempHome();
  try {
    await writeSession(home, "Claude", "acct-1", "local_a.json", [
      { uuid: "1", name: "Linear", url: "https://mcp.linear.app/mcp" },
      { uuid: "2", name: "Slack", url: "https://mcp.slack.com/mcp" },
    ]);
    await writeSession(home, "Claude-3p", "acct-2", "local_b.json", [
      { uuid: "3", name: "linear", url: "https://mcp.linear.app/mcp" },
      // Non-https and malformed entries are skipped.
      { uuid: "4", name: "local", url: "http://127.0.0.1:1/mcp" },
      { uuid: "5", url: "https://mcp.example.com/mcp" },
    ]);
    const connectors = await detectConnectors(home);
    assert.deepEqual(connectors, [
      { name: "linear", transport: "http", url: "https://mcp.linear.app/mcp" },
      { name: "slack", transport: "http", url: "https://mcp.slack.com/mcp" },
    ]);
  } finally { await cleanup(); }
});

test("detectConnectors returns [] when no sessions exist (offline/cold cache)", async () => {
  const { home, cleanup } = await tempHome();
  try {
    assert.deepEqual(await detectConnectors(home), []);
  } finally { await cleanup(); }
});

test("migrateSkillsPlugin copies skills/plugin assets one-way, additively", async () => {
  const { home, cleanup } = await tempHome();
  try {
    const first = firstPartyDir(home);
    const third = thirdPartyDir(home);
    const srcSkill = path.join(first, "local-agent-mode-sessions", "skills-plugin", "org-1", "acct-1", "skills", "demo", "SKILL.md");
    await mkdir(path.dirname(srcSkill), { recursive: true });
    await writeFile(srcSkill, "# demo skill");
    // Pre-existing dest file is never overwritten.
    const dstSkill = path.join(third, "local-agent-mode-sessions", "skills-plugin", "org-1", "acct-1", "skills", "demo", "SKILL.md");
    await mkdir(path.dirname(dstSkill), { recursive: true });
    await writeFile(dstSkill, "mine, keep me");

    const copied = await migrateSkillsPlugin(home);
    assert.equal(copied, 0); // every asset already exists in 3p
    assert.equal(await readFile(dstSkill, "utf8"), "mine, keep me");

    // A NEW skill in claude.ai mode crosses over; sessions never do.
    const srcNew = path.join(first, "local-agent-mode-sessions", "skills-plugin", "org-1", "acct-1", "skills", "demo", "helper.py");
    await writeFile(srcNew, "print('hi')");
    await mkdir(path.join(first, "local-agent-mode-sessions", "acct-1", "org-1"), { recursive: true });
    await writeFile(path.join(first, "local-agent-mode-sessions", "acct-1", "org-1", "local_a.json"), "{}");
    assert.equal(await migrateSkillsPlugin(home), 1);
    await readFile(path.join(third, "local-agent-mode-sessions", "skills-plugin", "org-1", "acct-1", "skills", "demo", "helper.py"), "utf8");
    await assert.rejects(stat(path.join(third, "local-agent-mode-sessions", "acct-1")));
    // Cold cache: nothing to copy, no crash.
    const { home: empty, cleanup: clean2 } = await tempHome();
    try { assert.equal(await migrateSkillsPlugin(empty), 0); } finally { await clean2(); }
  } finally { await cleanup(); }
});

async function startShim(modelMap) {
  const catalogDir = await mkdtemp(path.join(tmpdir(), "fc-shim-catalog-"));
  const server = createShimServer({ modelMap, catalogDir, log: () => {} });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return { port, close: () => new Promise((done) => server.close(() => done())) };
}

test("shim maps claude-* names to Fireworks routes and translates x-api-key", async () => {
  const { port, close } = await startShim(DEFAULT_MODEL_MAP);
  try {
    // count_tokens is answered locally without network.
    const ct = await fetch(`http://127.0.0.1:${port}/v1/messages/count_tokens`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hello world" }] }),
    });
    assert.equal(ct.status, 200);
    assert.ok((await ct.json()).input_tokens >= 1);

    // No discovery endpoint: the profile carries inferenceModels, so the
    // picker uses the static list; /v1/models passes through upstream
    // (not probed here — the shim's default upstream is production).

    // Root probe answers locally.
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), "ok");
  } finally { await close(); }
});

test("shim model mapping: exact names, then family substrings, then passthrough", async () => {
  const modelMap = DEFAULT_MODEL_MAP;
  const map = (n) => {
    if (Object.hasOwn(modelMap.models, n)) return modelMap.models[n];
    for (const [family, target] of Object.entries(modelMap.families)) {
      if (n.toLowerCase().includes(family)) return target;
    }
    return n;
  };
  assert.equal(map("claude-opus-4-8"), "auto");
  assert.equal(map("claude-haiku-4-5-20251001"), "glm-flash-latest");
  assert.equal(map("claude-fable-5"), "auto");
  assert.equal(map("some-other-model"), "some-other-model");
});

async function enableFakeProfile(home, servers = []) {
  const lib = path.join(thirdPartyDir(home), "configLibrary");
  await mkdir(lib, { recursive: true });
  await writeFile(path.join(lib, "prof-1.json"), JSON.stringify({ managedMcpServers: servers }));
  await writeFile(path.join(lib, "_meta.json"), JSON.stringify({ appliedId: "prof-1", entries: [{ id: "prof-1", name: "Fireworks" }] }));
  const dataDir = path.join(home, ".nexus", "claude-desktop");
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dataDir, "profile-state.json"), JSON.stringify({ enabled: true, lane: "profile", profileId: "prof-1" }));
}

test("profile connectors: add (http + stdio), replace, remove, list", async () => {
  const { home, cleanup } = await tempHome();
  try {
    await enableFakeProfile(home);
    await addProfileConnector(home, { name: "linear", url: "https://mcp.linear.app/mcp", oauth: { clientId: "x" } });
    await addProfileConnector(home, { name: "fs", command: "uvx", args: ["mcp-fs"] });
    let list = await listProfileConnectors(home);
    assert.equal(list.length, 2);
    assert.equal(list[0].transport, "http");
    assert.equal(list[1].command, "uvx");

    await addProfileConnector(home, { name: "linear", url: "https://mcp.linear.app/v2" });
    list = await listProfileConnectors(home);
    assert.equal(list.length, 2);
    assert.equal(list[0].url, "https://mcp.linear.app/v2");

    assert.equal(await removeProfileConnector(home, "fs"), true);
    assert.equal(await removeProfileConnector(home, "fs"), false);

    await assert.rejects(() => addProfileConnector(home, { name: "bad", url: "http://insecure.example/mcp" }));
    await assert.rejects(() => addProfileConnector(home, { name: "also-bad" }));
  } finally { await cleanup(); }
});

test("sync rebuilds from sources; org-registered entries kept with oauth", async () => {
  const { home, cleanup } = await tempHome();
  try {
    await enableFakeProfile(home, [
      { name: "manual-only", transport: "http", url: "https://mcp.example.com/mcp" },
      { name: "slack", transport: "http", url: "https://mcp.slack.com/mcp", oauth: { clientId: "keep-me" } },
    ]);
    await writeSession(home, "Claude", "acct-1", "local_a.json", [
      { uuid: "1", name: "Linear", url: "https://mcp.linear.app/mcp" },
    ]);
    const fp = firstPartyDir(home);
    await mkdir(fp, { recursive: true });
    await writeFile(path.join(fp, "claude_desktop_config.json"), JSON.stringify({
      mcpServers: { slack: { type: "http", url: "https://mcp.slack.com/mcp" } },
    }));
    const noOrg = { listOrgConnectors: async () => [] };
    const { total } = await syncProfileConnectors(home, noOrg);
    assert.equal(total, 2);
    const names = (await listProfileConnectors(home)).map((c) => c.name).sort();
    assert.deepEqual(names, ["linear", "slack"]); // profile-only entry dropped
    // oauth from the previous entry survives the rebuild
    const slack = (await listProfileConnectors(home)).find((c) => c.name === "slack");
    assert.equal(slack.oauth.clientId, "keep-me");
  } finally { await cleanup(); }
});

import { parseClaudeMcpList, connectorSlug, durableClientFor, listOrgConnectorsViaClaudeCli } from "../../../lib/harnesses/claude-desktop/profile-lane.mjs";

test("connectorSlug turns display names into managed-MCP-safe names", () => {
  assert.equal(connectorSlug("Google Drive"), "google-drive");
  assert.equal(connectorSlug("Example Wiki"), "example-wiki");
  assert.equal(connectorSlug("linear"), "linear");
  assert.equal(connectorSlug("  "), "");
  assert.equal(connectorSlug("123"), "");
});

test("parseClaudeMcpList keeps only claude.ai org connector rows", () => {
  const out = [
    "Checking MCP server health…",
    "",
    "claude.ai Example Docs: https://docs.example.com/mcp - ✔ Connected",
    "claude.ai Google Drive: https://drive.example.com/mcp/v1 - ! Needs authentication",
    "local-server: https://mcp.example.com/mcp (HTTP) - ! Needs authentication",
    "claude.ai Broken: http://insecure.example/mcp - ✘ Failed",
  ].join("\n");
  assert.deepEqual(parseClaudeMcpList(out), [
    { name: "example-docs", transport: "http", url: "https://docs.example.com/mcp" },
    { name: "google-drive", transport: "http", url: "https://drive.example.com/mcp/v1" },
  ]);
  assert.deepEqual(parseClaudeMcpList(""), []);
});

test("sync adds org-registry connectors without clobbering local ones", async () => {
  const { home, cleanup } = await tempHome();
  try {
    await enableFakeProfile(home);
    await writeSession(home, "Claude", "acct-1", "local_a.json", [
      { uuid: "1", name: "Linear", url: "https://mcp.linear.app/mcp" },
    ]);
    const { total, fromOrg } = await syncProfileConnectors(home, {
      listOrgConnectors: async () => [
        { name: "linear", transport: "http", url: "https://mcp.example.com/other-linear" },
        { name: "example-crm", transport: "http", url: "https://mcp.example.com/crm" },
      ],
    });
    assert.equal(fromOrg, 2);
    assert.equal(total, 2);
    const byName = Object.fromEntries((await listProfileConnectors(home)).map((c) => [c.name, c.url]));
    assert.equal(byName.linear, "https://mcp.linear.app/mcp"); // local wins
    assert.equal(byName["example-crm"], "https://mcp.example.com/crm");
    // an org source failure degrades to local-only
    const r = await syncProfileConnectors(home, { listOrgConnectors: async () => { throw new Error("offline"); } });
    assert.equal(r.fromOrg, 0);
  } finally { await cleanup(); }
});

test("mcp remove sticks across sync until the connector is added back", async () => {
  const { home, cleanup } = await tempHome();
  try {
    await enableFakeProfile(home);
    const org = { listOrgConnectors: async () => [
      { name: "example-design", transport: "http", url: "https://mcp.example.com/design" },
      { name: "example-crm", transport: "http", url: "https://mcp.example.com/crm" },
    ] };
    await syncProfileConnectors(home, org);
    assert.equal(await removeProfileConnector(home, "example-design"), true);
    await syncProfileConnectors(home, org);
    let names = (await listProfileConnectors(home)).map((c) => c.name);
    assert.deepEqual(names, ["example-crm"]);
    // explicit add clears the exclusion
    await addProfileConnector(home, { name: "example-design", url: "https://mcp.example.com/design" });
    await removeProfileConnector(home, "example-crm");
    await syncProfileConnectors(home, org);
    names = (await listProfileConnectors(home)).map((c) => c.name).sort();
    assert.deepEqual(names, ["example-design"]);
  } finally { await cleanup(); }
});

test("mcp add/remove/sync mirror the connector setup into the durable store", async () => {
  const { home, cleanup } = await tempHome();
  try {
    await enableFakeProfile(home);
    const storePath = path.join(home, ".nexus", "claude-desktop", "connectors.json");
    await addProfileConnector(home, { name: "linear", url: "https://mcp.linear.app/mcp", oauth: { clientId: "x" } });
    await addProfileConnector(home, { name: "fs", command: "uvx", args: ["mcp-fs"] });
    await removeProfileConnector(home, "fs");
    let store = JSON.parse(await readFile(storePath, "utf8"));
    assert.deepEqual(store.servers.map((s) => s.name), ["linear"]);
    assert.deepEqual(store.excluded, ["fs"]);
    await syncProfileConnectors(home, { listOrgConnectors: async () => [] });
    store = JSON.parse(await readFile(storePath, "utf8"));
    assert.deepEqual(store.servers.map((s) => s.name), ["linear"]);
    assert.deepEqual(store.excluded, ["fs"]);
    // Removing the last connector must persist an EMPTY list — otherwise the
    // next on resurrects the removed connector from a stale store.
    await removeProfileConnector(home, "linear");
    store = JSON.parse(await readFile(storePath, "utf8"));
    assert.deepEqual(store.servers, []);
    assert.deepEqual(store.excluded.sort(), ["fs", "linear"]);
  } finally { await cleanup(); }
});

test("off snapshots the connector setup before deleting the profiles", async () => {
  const { home, cleanup } = await tempHome();
  try {
    // Simulate a profile built by an older version whose writes never hit the
    // store: off must still capture what the applied profile carried.
    await enableFakeProfile(home, [
      { name: "slack", transport: "http", url: "https://mcp.slack.com/mcp" },
    ]);
    const statePath = path.join(home, ".nexus", "claude-desktop", "profile-state.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    await writeFile(statePath, JSON.stringify({ ...state, excludedConnectors: ["granola"] }));
    const { disableProfileLane } = await import("../../../lib/harnesses/claude-desktop/profile-lane.mjs");
    await disableProfileLane(home, { log: () => {} });
    const store = JSON.parse(await readFile(
      path.join(home, ".nexus", "claude-desktop", "connectors.json"), "utf8"));
    assert.deepEqual(store.servers.map((s) => s.name), ["slack"]);
    assert.deepEqual(store.excluded, ["granola"]);
    // The applied profile itself is gone, as before.
    await assert.rejects(() => readFile(path.join(
      thirdPartyDir(home), "configLibrary", "prof-1.json"), "utf8"));
  } finally { await cleanup(); }
});

import {
  addProfileConnector, removeProfileConnector, listProfileConnectors, syncProfileConnectors,
} from "../../../lib/harnesses/claude-desktop/profile-lane.mjs";
import { desktopOAuth } from "../../../lib/harnesses/claude-desktop/profile-lane.mjs";

test("desktopOAuth pins localhost for pre-registered clients with a fixed port", () => {
  assert.deepEqual(desktopOAuth({ clientId: "example-client", callbackPort: 3118 }),
    { clientId: "example-client", callbackPort: 3118, callbackHost: "localhost" });
  // explicit host is respected
  assert.equal(desktopOAuth({ clientId: "c", callbackPort: 1, callbackHost: "127.0.0.1" }).callbackHost, "127.0.0.1");
  // dynamic registration (no clientId) is left alone
  assert.equal(desktopOAuth({ callbackPort: 3118 }).callbackHost, undefined);
  assert.equal(desktopOAuth(undefined), undefined);
});

test("desktopOAuth supplies the issuer a client secret needs", () => {
  assert.deepEqual(desktopOAuth({ clientId: "c", clientSecret: "s" }, "https://mcp.slack.com/mcp").authorizationServer,
    ["https://slack.com"]);
  assert.deepEqual(desktopOAuth({ clientId: "c", clientSecret: "s" }, "https://mcp.figma.com/mcp").authorizationServer,
    ["https://api.figma.com"]);
  assert.deepEqual(desktopOAuth({ clientId: "c", clientSecret: "s" }, "https://gmailmcp.googleapis.com/mcp/v1").authorizationServer,
    ["https://accounts.google.com"]);
  // Unknown issuers are left for the user to pass explicitly.
  assert.equal(desktopOAuth({ clientId: "c", clientSecret: "s" }, "https://mcp.example.com/mcp").authorizationServer,
    undefined);
  assert.equal(desktopOAuth({ clientId: "c", clientSecret: "s", authorizationServer: ["https://as.example"] }, "https://mcp.slack.com/mcp").authorizationServer[0],
    "https://as.example");
});

test("sync upgrades an existing oauth entry to pin localhost", async () => {
  const { home, cleanup } = await tempHome();
  try {
    await enableFakeProfile(home, [{ name: "example-chat", transport: "http", url: "https://mcp.example.com/chat", oauth: { clientId: "example-client", callbackPort: 3118 } }]);
    await writeSession(home, "Claude", "acct-1", "local_a.json", [
      { uuid: "1", name: "example-chat", url: "https://mcp.example.com/chat" },
    ]);
    await syncProfileConnectors(home, { listOrgConnectors: async () => [] });
    const entry = (await listProfileConnectors(home)).find((c) => c.name === "example-chat");
    assert.equal(entry.oauth.callbackHost, "localhost");
  } finally { await cleanup(); }
});

import { isConnectorUrl } from "../../../lib/harnesses/claude-desktop/profile-lane.mjs";

test("isConnectorUrl: https anywhere, http only on loopback", () => {
  assert.equal(isConnectorUrl("https://mcp.example.com/mcp"), true);
  assert.equal(isConnectorUrl("http://127.0.0.1:3845/mcp"), true);
  assert.equal(isConnectorUrl("http://localhost:3845/mcp"), true);
  assert.equal(isConnectorUrl("http://[::1]:3845/mcp"), true);
  assert.equal(isConnectorUrl("http://mcp.example.com/mcp"), false);
  assert.equal(isConnectorUrl("http://127.0.0.1.example.com/mcp"), false);
  assert.equal(isConnectorUrl("ftp://127.0.0.1/mcp"), false);
  assert.equal(isConnectorUrl("not a url"), false);
});


const SHIM_PROFILE_BODY = {
  inferenceGatewayBaseUrl: "http://127.0.0.1:8799",
  inferenceGatewayApiKey: "fw_testkey",
  inferenceProvider: "gateway",
  inferenceCredentialKind: "static",
};

test("detectShimProfileId fingerprints our profile; lookalikes on the same port don't match", async () => {
  const { home, cleanup } = await tempHome();
  try {
    const lib = path.join(thirdPartyDir(home), "configLibrary");
    await mkdir(lib, { recursive: true });
    // Ours (even a stale old-format one, as long as the fingerprint holds).
    await writeFile(path.join(lib, "stale-fw.json"), JSON.stringify({ ...SHIM_PROFILE_BODY, modelCatalogEnabled: true }));
    // Same loopback port, but a user's own gateway: not ours.
    await writeFile(path.join(lib, "lookalike.json"), JSON.stringify({
      ...SHIM_PROFILE_BODY, inferenceGatewayApiKey: "sk-not-fireworks",
    }));
    await writeFile(path.join(lib, "_meta.json"), JSON.stringify({
      appliedId: "stale-fw",
      entries: [{ id: "lookalike", name: "Mine" }, { id: "stale-fw", name: "Fireworks" }],
    }));
    assert.equal(await detectShimProfileId(lib, "http://127.0.0.1:8799", home), "stale-fw");
    // A different default port must not match the fingerprint.
    assert.equal(await detectShimProfileId(lib, "http://127.0.0.1:9000", home), null);
    // Legacy profiles written with an fpk_ key still fingerprint as ours.
    await writeFile(path.join(lib, "stale-fpk.json"), JSON.stringify({ ...SHIM_PROFILE_BODY, inferenceGatewayApiKey: "fpk_testkey" }));
    await writeFile(path.join(lib, "stale-fw.json"), JSON.stringify({ ...SHIM_PROFILE_BODY, inferenceGatewayBaseUrl: "https://elsewhere.example" }));
    assert.equal(await detectShimProfileId(lib, "http://127.0.0.1:8799", home), null); // stale-fw no longer loopback, fpk not in _meta entries
    const meta = JSON.parse(await readFile(path.join(lib, "_meta.json"), "utf8"));
    meta.entries.push({ id: "stale-fpk", name: "Fireworks" });
    await writeFile(path.join(lib, "_meta.json"), JSON.stringify(meta));
    assert.equal(await detectShimProfileId(lib, "http://127.0.0.1:8799", home), "stale-fpk");
  } finally { await cleanup(); }
});

test("detectShimProfileId prefers the durable written-profiles registry over content", async () => {
  const { home, cleanup } = await tempHome();
  try {
    const lib = path.join(thirdPartyDir(home), "configLibrary");
    await mkdir(lib, { recursive: true });
    // Registry says "registered-id" is ours even though its file is not
    // shim-shaped (e.g. mid-rewrite); the fingerprint finds nothing.
    await writeFile(path.join(lib, "registered-id.json"), JSON.stringify({ inferenceGatewayBaseUrl: "https://gateway.example.com" }));
    await writeFile(path.join(lib, "_meta.json"), JSON.stringify({
      appliedId: null, entries: [{ id: "registered-id", name: "Fireworks" }],
    }));
    const dataDir = path.join(home, ".nexus", "claude-desktop");
    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(dataDir, "written-profiles.json"), JSON.stringify(["registered-id"]));
    assert.equal(await detectShimProfileId(lib, "http://127.0.0.1:8799", home), "registered-id");
  } finally { await cleanup(); }
});

test("off never leaves a shim-pointing profile applied (stale backup appliedId)", async () => {
  const { home, cleanup } = await tempHome();
  try {
    const { disableProfileLane } = await import("../../../lib/harnesses/claude-desktop/profile-lane.mjs");
    await enableFakeProfile(home); // prof-1 with managedMcpServers: [] — shim-URL body
    const lib = path.join(thirdPartyDir(home), "configLibrary");
    // A stale backup whose appliedId points at a Nexus profile — the
    // failure mode seen live: off must not leave the app on the dead shim.
    const backup = path.join(home, ".nexus", "claude-desktop", "profile-backup", "configLibrary-stale");
    await mkdir(backup, { recursive: true });
    await writeFile(path.join(backup, "old-fw.json"), JSON.stringify(SHIM_PROFILE_BODY));
    await writeFile(path.join(backup, "_meta.json"), JSON.stringify({
      appliedId: "old-fw", entries: [{ id: "old-fw", name: "Fireworks" }],
    }));
    if (process.platform !== "win32") await chmod(path.join(backup, "_meta.json"), 0o640);
    const statePath = path.join(home, ".nexus", "claude-desktop", "profile-state.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    await writeFile(statePath, JSON.stringify({ ...state, backup }));
    const current = JSON.parse(await readFile(path.join(lib, "_meta.json"), "utf8"));
    current.entries.unshift({ id: "old-fw", name: "Fireworks" });
    await writeFile(path.join(lib, "_meta.json"), JSON.stringify(current));
    await disableProfileLane(home, { log: () => {} });
    const meta = JSON.parse(await readFile(path.join(lib, "_meta.json"), "utf8"));
    assert.equal(meta.appliedId, null);
    assert.deepEqual(meta.entries.map((e) => e.id), ["old-fw"]); // entry kept, just not applied
    if (process.platform !== "win32") assert.equal((await stat(path.join(lib, "_meta.json"))).mode & 0o777, 0o640);
  } finally { await cleanup(); }
});

test("off keeps profiles the user added or edited after on", async () => {
  const { home, cleanup } = await tempHome();
  try {
    const { disableProfileLane } = await import("../../../lib/harnesses/claude-desktop/profile-lane.mjs");
    await enableFakeProfile(home);
    const lib = path.join(thirdPartyDir(home), "configLibrary");
    const backup = path.join(home, ".nexus", "claude-desktop", "profile-backup", "configLibrary-later");
    await mkdir(backup, { recursive: true });
    await writeFile(path.join(backup, "user-prof.json"), JSON.stringify({ inferenceGatewayBaseUrl: "https://old.example.com" }));
    await writeFile(path.join(backup, "_meta.json"), JSON.stringify({
      appliedId: "user-prof", entries: [{ id: "user-prof", name: "Mine" }],
    }));
    const statePath = path.join(home, ".nexus", "claude-desktop", "profile-state.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    await writeFile(statePath, JSON.stringify({ ...state, backup }));
    // While Nexus is on, the user edits their profile and adds another.
    const edited = JSON.stringify({ inferenceGatewayBaseUrl: "https://edited.example.com" });
    await writeFile(path.join(lib, "user-prof.json"), edited);
    await writeFile(path.join(lib, "added-prof.json"), JSON.stringify({ inferenceGatewayBaseUrl: "https://added.example.com" }));
    const current = JSON.parse(await readFile(path.join(lib, "_meta.json"), "utf8"));
    current.entries.push({ id: "user-prof", name: "Mine" }, { id: "added-prof", name: "Added" });
    await writeFile(path.join(lib, "_meta.json"), JSON.stringify(current));

    await disableProfileLane(home, { log: () => {} });

    assert.equal(await readFile(path.join(lib, "user-prof.json"), "utf8"), edited);
    assert.match(await readFile(path.join(lib, "added-prof.json"), "utf8"), /added\.example\.com/);
    await assert.rejects(readFile(path.join(lib, `${state.profileId}.json`)), { code: "ENOENT" });
    const meta = JSON.parse(await readFile(path.join(lib, "_meta.json"), "utf8"));
    assert.deepEqual(meta.entries.map((e) => e.id), ["user-prof", "added-prof"]);
    assert.equal(meta.appliedId, "user-prof");
  } finally { await cleanup(); }
});

test("off keeps the user's selected existing profile", async () => {
  const { home, cleanup } = await tempHome();
  try {
    const { disableProfileLane } = await import("../../../lib/harnesses/claude-desktop/profile-lane.mjs");
    await enableFakeProfile(home);
    const lib = path.join(thirdPartyDir(home), "configLibrary");
    const backup = path.join(home, ".nexus", "claude-desktop", "profile-backup", "configLibrary-selection");
    await mkdir(backup, { recursive: true });
    for (const id of ["A", "B"]) {
      await writeFile(path.join(backup, `${id}.json`), JSON.stringify({ inferenceGatewayBaseUrl: `https://${id}.example.com` }));
    }
    await writeFile(path.join(backup, "_meta.json"), JSON.stringify({
      appliedId: "A",
      entries: [{ id: "A", name: "A" }, { id: "B", name: "B" }],
    }));
    const statePath = path.join(home, ".nexus", "claude-desktop", "profile-state.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    await writeFile(statePath, JSON.stringify({ ...state, backup }));
    const current = JSON.parse(await readFile(path.join(lib, "_meta.json"), "utf8"));
    await writeFile(path.join(lib, "_meta.json"), JSON.stringify({
      ...current,
      appliedId: "B",
      entries: [{ id: "A", name: "A" }, { id: "B", name: "B" }, ...current.entries],
    }));

    await disableProfileLane(home, { log: () => {} });

    const meta = JSON.parse(await readFile(path.join(lib, "_meta.json"), "utf8"));
    assert.equal(meta.appliedId, "B");
    assert.deepEqual(meta.entries.map((entry) => entry.id), ["A", "B"]);
  } finally { await cleanup(); }
});

test("off preserves an explicit Default selection made while connected", async () => {
  const { home, cleanup } = await tempHome();
  try {
    const { disableProfileLane } = await import("../../../lib/harnesses/claude-desktop/profile-lane.mjs");
    await enableFakeProfile(home);
    const lib = path.join(thirdPartyDir(home), "configLibrary");
    const backup = path.join(home, ".nexus", "claude-desktop", "profile-backup", "configLibrary-default-selection");
    await mkdir(backup, { recursive: true });
    await writeFile(path.join(backup, "P.json"), JSON.stringify({ inferenceGatewayBaseUrl: "https://profile.example.com" }));
    await writeFile(path.join(backup, "_meta.json"), JSON.stringify({
      appliedId: "P",
      entries: [{ id: "P", name: "Profile P" }],
    }));
    const statePath = path.join(home, ".nexus", "claude-desktop", "profile-state.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    await writeFile(statePath, JSON.stringify({ ...state, backup }));
    const current = JSON.parse(await readFile(path.join(lib, "_meta.json"), "utf8"));
    await writeFile(path.join(lib, "_meta.json"), JSON.stringify({
      ...current,
      appliedId: null,
      entries: [{ id: "P", name: "Profile P" }, ...current.entries],
    }));

    await disableProfileLane(home, { log: () => {} });

    const meta = JSON.parse(await readFile(path.join(lib, "_meta.json"), "utf8"));
    assert.equal(meta.appliedId, null);
    assert.ok(meta.entries.some((entry) => entry.id === "P"));
  } finally { await cleanup(); }
});

test("off fails safely when the live profile library cannot be read", async () => {
  const { home, cleanup } = await tempHome();
  try {
    const { disableProfileLane } = await import("../../../lib/harnesses/claude-desktop/profile-lane.mjs");
    await enableFakeProfile(home);
    const lib = path.join(thirdPartyDir(home), "configLibrary");
    const backup = path.join(home, ".nexus", "claude-desktop", "profile-backup", "configLibrary-read-denied");
    await mkdir(backup, { recursive: true });
    await writeFile(path.join(backup, "_meta.json"), JSON.stringify({ appliedId: null, entries: [] }));
    const statePath = path.join(home, ".nexus", "claude-desktop", "profile-state.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    await writeFile(statePath, JSON.stringify({ ...state, backup }));
    const snapshot = async () => {
      const names = (await readdir(lib)).sort();
      return Promise.all(names.map(async (name) => [name, await readFile(path.join(lib, name))]));
    };
    const before = await snapshot();
    const readdirFn = async (target, options) => {
      if (target === lib) {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      }
      return readdir(target, options);
    };

    await assert.rejects(
      disableProfileLane(home, { log: () => {}, readdirFn }),
      { code: "EACCES" },
    );

    assert.deepEqual(await snapshot(), before);
    assert.deepEqual(
      (await readdir(path.dirname(lib))).filter((name) => name.startsWith(`${path.basename(lib)}.nexus-restore-`)),
      [],
    );
  } finally { await cleanup(); }
});

test("off restores an unchanged backup byte for byte", async () => {
  const { home, cleanup } = await tempHome();
  try {
    const { disableProfileLane } = await import("../../../lib/harnesses/claude-desktop/profile-lane.mjs");
    await enableFakeProfile(home);
    const lib = path.join(thirdPartyDir(home), "configLibrary");
    const backup = path.join(home, ".nexus", "claude-desktop", "profile-backup", "configLibrary-same");
    await mkdir(backup, { recursive: true });
    const metaRaw = JSON.stringify({ appliedId: "user-prof", entries: [{ id: "user-prof", name: "Mine" }] });
    await writeFile(path.join(backup, "user-prof.json"), "{\"inferenceGatewayBaseUrl\":\"https://gateway.example.com\"}");
    await writeFile(path.join(backup, "_meta.json"), metaRaw);
    const statePath = path.join(home, ".nexus", "claude-desktop", "profile-state.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    await writeFile(statePath, JSON.stringify({ ...state, backup }));
    const current = JSON.parse(await readFile(path.join(lib, "_meta.json"), "utf8"));
    await writeFile(path.join(lib, "_meta.json"), JSON.stringify({
      ...current, entries: [{ id: "user-prof", name: "Mine" }, ...current.entries],
    }));
    await disableProfileLane(home, { log: () => {} });
    assert.equal(await readFile(path.join(lib, "_meta.json"), "utf8"), metaRaw);
  } finally { await cleanup(); }
});

test("off keeps a healthy non-shim appliedId from the backup", async () => {
  const { home, cleanup } = await tempHome();
  try {
    const { disableProfileLane } = await import("../../../lib/harnesses/claude-desktop/profile-lane.mjs");
    await enableFakeProfile(home);
    const lib = path.join(thirdPartyDir(home), "configLibrary");
    const backup = path.join(home, ".nexus", "claude-desktop", "profile-backup", "configLibrary-ok");
    await mkdir(backup, { recursive: true });
    await writeFile(path.join(backup, "user-prof.json"), JSON.stringify({ inferenceGatewayBaseUrl: "https://gateway.example.com" }));
    await writeFile(path.join(backup, "_meta.json"), JSON.stringify({
      appliedId: "user-prof", entries: [{ id: "user-prof", name: "Mine" }],
    }));
    const statePath = path.join(home, ".nexus", "claude-desktop", "profile-state.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    await writeFile(statePath, JSON.stringify({ ...state, backup }));
    const current = JSON.parse(await readFile(path.join(lib, "_meta.json"), "utf8"));
    current.entries.unshift({ id: "user-prof", name: "Mine" });
    await writeFile(path.join(lib, "_meta.json"), JSON.stringify(current));
    await disableProfileLane(home, { log: () => {} });
    const meta = JSON.parse(await readFile(path.join(lib, "_meta.json"), "utf8"));
    assert.equal(meta.appliedId, "user-prof");
  } finally { await cleanup(); }
});

test("off leaves out profiles the user deleted after on", async () => {
  const { home, cleanup } = await tempHome();
  try {
    const { disableProfileLane } = await import("../../../lib/harnesses/claude-desktop/profile-lane.mjs");
    await enableFakeProfile(home);
    const lib = path.join(thirdPartyDir(home), "configLibrary");
    const backup = path.join(home, ".nexus", "claude-desktop", "profile-backup", "configLibrary-deleted");
    await mkdir(backup, { recursive: true });
    for (const id of ["A", "B"]) {
      const body = JSON.stringify({ inferenceGatewayBaseUrl: `https://${id}.example.com` });
      await writeFile(path.join(backup, `${id}.json`), body);
      await writeFile(path.join(lib, `${id}.json`), body);
    }
    await writeFile(path.join(backup, "_meta.json"), JSON.stringify({
      appliedId: "B",
      entries: [{ id: "A", name: "A" }, { id: "B", name: "B" }],
    }));
    const statePath = path.join(home, ".nexus", "claude-desktop", "profile-state.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    await writeFile(statePath, JSON.stringify({ ...state, backup }));
    // While Nexus is on, the user deletes B (the one the backup had applied).
    await rm(path.join(lib, "B.json"));
    const current = JSON.parse(await readFile(path.join(lib, "_meta.json"), "utf8"));
    current.entries.unshift({ id: "A", name: "A" });
    await writeFile(path.join(lib, "_meta.json"), JSON.stringify(current));

    await disableProfileLane(home, { log: () => {} });

    const meta = JSON.parse(await readFile(path.join(lib, "_meta.json"), "utf8"));
    assert.deepEqual(meta.entries.map((entry) => entry.id), ["A"]);
    assert.equal(meta.appliedId, null, "a deleted profile is not re-applied");
    await assert.rejects(readFile(path.join(lib, "B.json")), { code: "ENOENT" });
    assert.match(await readFile(path.join(lib, "A.json"), "utf8"), /A\.example\.com/);
  } finally { await cleanup(); }
});

import { relaxSchemaBounds, mapModel } from "../../../lib/harnesses/claude-desktop/shim.mjs";

test("relaxSchemaBounds strips grammar-exploding bounds at every depth", () => {
  const schema = {
    type: "object",
    properties: {
      content: { type: "string", maxLength: 204800, minLength: 10 },
      id: { type: "string", minLength: 1 },
      tags: { type: "array", maxItems: 100, minItems: 2, items: { type: "string", maxLength: 100 } },
      nested: { anyOf: [{ type: "string", maxLength: 2000 }, { allOf: [{ type: "array", maxItems: 50 }] }] },
    },
    required: ["content"],
  };
  relaxSchemaBounds(schema);
  const text = JSON.stringify(schema);
  assert.ok(!/maxLength|maxItems/.test(text));
  assert.equal(schema.properties.content.minLength, undefined);
  assert.equal(schema.properties.id.minLength, 1); // trivial lower bound kept
  assert.equal(schema.properties.tags.minItems, undefined);
  assert.deepEqual(schema.required, ["content"]); // structure untouched
  assert.equal(relaxSchemaBounds(null), null);
});

test("mapModel honors the exact models map before family fallback", () => {
  const map = { models: { "claude-sonnet-4-8": "example-route-a" }, families: { sonnet: "example-route-b" } };
  assert.equal(mapModel("claude-sonnet-4-8", map), "example-route-a");
  assert.equal(mapModel("claude-sonnet-4-8[1m]", map), "example-route-a");
  assert.equal(mapModel("claude-sonnet-9", map), "example-route-b");
  assert.equal(mapModel("unrelated", map), "unrelated");
});

test("shim relaxes tool schema bounds on the upstream copy", async () => {
  let seen;
  const upstream = http.createServer((req, res) => {
    let d = ""; req.on("data", (c) => { d += c; }).on("end", () => { seen = JSON.parse(d); res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const catalogDir = await mkdtemp(path.join(tmpdir(), "fc-shim-catalog-"));
  const server = createShimServer({ modelMap: DEFAULT_MODEL_MAP, catalogDir, upstreamOrigin: `http://127.0.0.1:${upstream.address().port}`, log: () => {} });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    await fetch(`http://127.0.0.1:${server.address().port}/v1/messages`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-opus-4-8", tools: [{ name: "t", input_schema: { type: "object", properties: { c: { type: "string", maxLength: 204800 } } } }], messages: [] }),
    });
    assert.equal(seen.model, "auto");
    assert.equal(seen.tools[0].input_schema.properties.c.maxLength, undefined);
  } finally {
    await new Promise((r) => server.close(r));
    await new Promise((r) => upstream.close(r));
  }
});

test("shim sends the saved auto scope for auto-routed turns only, live from config", async () => {
  const { home, cleanup } = await tempHome();
  const catalogDir = await mkdtemp(path.join(tmpdir(), "fc-shim-catalog-"));
  const configPath = path.join(home, "config.json");
  await writeFile(configPath, JSON.stringify({ auto: { providers: ["fireworks"] } }));
  const loader = createAutoProvidersLoader({ configPath });
  assert.equal(await loader(), "fireworks");

  const seen = [];
  const upstream = http.createServer((req, res) => {
    let d = ""; req.on("data", (c) => { d += c; }).on("end", () => {
      seen.push({
        model: JSON.parse(d).model,
        providers: req.headers["x-nexus-providers"],
        title: req.headers["x-title"],
        referer: req.headers["http-referer"],
      });
      res.writeHead(200, { "content-type": "application/json" }); res.end("{}");
    });
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const server = createShimServer({
    modelMap: DEFAULT_MODEL_MAP, catalogDir,
    upstreamOrigin: `http://127.0.0.1:${upstream.address().port}`,
    autoProvidersLoader: loader,
    log: () => {},
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const post = (model, headers = {}) => fetch(`http://127.0.0.1:${server.address().port}/v1/messages`, {
    method: "POST", headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ model, messages: [] }),
  });
  try {
    await post("claude-opus-4-8");                       // routes to auto
    await post("claude-sonnet-4-8");                     // routes to glm-latest
    await post("claude-opus-4-8", { "x-nexus-providers": "spoofed", "x-title": "spoofed" });
    // Every forwarded turn carries the Nexus attribution the other
    // harnesses send; only auto-routed turns carry the scope.
    for (const turn of seen) {
      assert.equal(turn.title, "Claude Desktop");
      assert.match(turn.referer, /^nexus\/v\d+\.\d+\.\d+$/);
    }
    assert.deepEqual(seen.map(({ model, providers }) => ({ model, providers })), [
      { model: "auto", providers: "fireworks" },
      { model: "glm-latest", providers: undefined },
      { model: "auto", providers: "fireworks" },
    ]);

    // A later `nexus auto --reset` (providers: null) applies on the next
    // request, with no shim restart.
    await writeFile(configPath, JSON.stringify({ auto: { providers: null } }));
    const later = new Date(Date.now() + 5000);
    await utimes(configPath, later, later);
    assert.equal(await loader(), "");
    await post("claude-opus-4-8");
    assert.equal(seen.at(-1).model, "auto");
    assert.equal(seen.at(-1).providers, undefined);
  } finally {
    await new Promise((r) => server.close(r));
    await new Promise((r) => upstream.close(r));
    await rm(catalogDir, { recursive: true, force: true });
    await cleanup();
  }
});

test("shim sends keys saved with nexus auto on auto-routed turns only, live from config", async () => {
  const { home, cleanup } = await tempHome();
  const catalogDir = await mkdtemp(path.join(tmpdir(), "fc-shim-catalog-"));
  const configPath = path.join(home, "config.json");
  await writeFile(configPath, JSON.stringify({ anthropicApiKey: "sk-ant-example-0000", openaiApiKey: "{env:OPENAI_API_KEY}" }));
  const loader = createAutoKeysLoader({ configPath });
  // An environment reference never counts as a saved key.
  assert.deepEqual(await loader(), { anthropicKey: "sk-ant-example-0000", openaiKey: "" });
  const scopedPath = path.join(home, "scoped-config.json");
  await writeFile(scopedPath, JSON.stringify({ anthropicApiKey: "sk-ant-example-0000", auto: { providers: ["fireworks"] } }));
  assert.deepEqual(await createAutoKeysLoader({ configPath: scopedPath })(), { anthropicKey: "", openaiKey: "" });

  const seen = [];
  const upstream = http.createServer((req, res) => {
    let d = ""; req.on("data", (c) => { d += c; }).on("end", () => {
      seen.push({
        model: JSON.parse(d).model,
        anthropic: req.headers["x-anthropic-api-key"],
        openai: req.headers["x-openai-api-key"],
      });
      res.writeHead(200, { "content-type": "application/json" }); res.end("{}");
    });
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const server = createShimServer({
    modelMap: DEFAULT_MODEL_MAP, catalogDir,
    upstreamOrigin: `http://127.0.0.1:${upstream.address().port}`,
    autoKeysLoader: loader,
    legacyGatewayKeyLoader: async () => "fw_TEST_PROFILE_KEY",
    log: (line) => logs.push(line),
  });
  const logs = [];
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const post = (model, headers = {}) => fetch(`http://127.0.0.1:${server.address().port}/v1/messages`, {
    method: "POST", headers: { "content-type": "application/json", "x-api-key": "fw_TEST_PROFILE_KEY", ...headers },
    body: JSON.stringify({ model, messages: [] }),
  });
  try {
    await post("claude-opus-4-8");
    await post("claude-sonnet-4-8", { "x-openai-api-key": "sk-proj-spoofed" });
    assert.deepEqual(seen, [
      { model: "auto", anthropic: "sk-ant-example-0000", openai: undefined },
      { model: "glm-latest", anthropic: undefined, openai: undefined },
    ]);

    // Only the user's own client gets them: the profile's key, sent as JSON.
    await post("claude-opus-4-8", { "x-api-key": "fw_SOMEONE_ELSE" });
    await post("claude-opus-4-8", { "x-api-key": "" });
    await post("claude-opus-4-8", { "content-type": "text/plain" });
    assert.deepEqual(seen.slice(-3).map((r) => r.anthropic), [undefined, undefined, undefined]);
    // Each withheld turn says why, without any key in the log.
    const withheld = logs.filter((l) => l.includes("saved provider keys not sent"));
    // (The text/plain body is never parsed, so it isn't an auto turn at all.)
    assert.equal(withheld.length, 2);
    for (const line of withheld) assert.match(line, /does not match the applied profile's key/);
    // A verified turn says what it sent, by provider name only.
    assert.ok(logs.some((l) => l.includes("auto turn: client verified; saved provider keys sent (anthropic)")));
    assert.ok(logs.every((l) => !l.includes("fw_") && !l.includes("sk-ant")));

    // An unverified caller's own provider-key headers never go upstream either.
    await post("claude-opus-4-8", {
      "x-api-key": "fw_SOMEONE_ELSE", "x-anthropic-api-key": "sk-ant-spoofed", "x-openai-api-key": "sk-proj-spoofed",
    });
    assert.deepEqual(seen.at(-1), { model: "auto", anthropic: undefined, openai: undefined });

    // `nexus auto --unset anthropic-api-key` applies on the next request.
    await writeFile(configPath, JSON.stringify({ anthropicApiKey: "" }));
    const later = new Date(Date.now() + 5000);
    await utimes(configPath, later, later);
    await post("claude-opus-4-8");
    assert.equal(seen.at(-1).anthropic, undefined);
  } finally {
    await new Promise((r) => server.close(r));
    await new Promise((r) => upstream.close(r));
    await rm(catalogDir, { recursive: true, force: true });
    await cleanup();
  }
});

import { normalizeThinking } from "../../../lib/harnesses/claude-desktop/shim.mjs";

test("normalizeThinking maps UI effort spellings onto Fireworks ladders", () => {
  const a = { thinking: { type: "enabled", effort: "xhigh" } };
  normalizeThinking(a);
  assert.equal(a.thinking.effort, "max");

  const b = { thinking: { type: "enabled", mode: "extended" } };
  normalizeThinking(b);
  assert.equal(b.thinking.effort, "high");
  assert.equal(b.thinking.mode, undefined);

  const c = { thinking: { type: "enabled", effort: "high" } };
  assert.equal(normalizeThinking(c), null); // untouched
  assert.equal(normalizeThinking({}), null);
  assert.equal(normalizeThinking({ messages: [] }), null);
});

import { reliesOnClaudeAiLogin } from "../../../lib/harnesses/claude-desktop/profile-lane.mjs";

test("reliesOnClaudeAiLogin flags hosted connector hosts unless own client exists", () => {
  assert.equal(reliesOnClaudeAiLogin({ name: "gmail", url: "https://gmailmcp.googleapis.com/mcp/v1" }), true);
  assert.equal(reliesOnClaudeAiLogin({ name: "visualize", url: "https://sandbox.claudemcpcontent.com/imagine_mcp" }), true);
  assert.equal(reliesOnClaudeAiLogin({ name: "bigquery", url: "https://bigquery.googleapis.com/mcp" }), true);
  // own OAuth client makes it standalone
  assert.equal(reliesOnClaudeAiLogin({ name: "gmail", url: "https://gmailmcp.googleapis.com/mcp/v1", oauth: { clientId: "mine" } }), false);
  // normal vendors are unaffected
  assert.equal(reliesOnClaudeAiLogin({ name: "linear", url: "https://mcp.linear.app/mcp" }), false);
  assert.equal(reliesOnClaudeAiLogin({ name: "slack", url: "https://mcp.slack.com/mcp" }), false);
  assert.equal(reliesOnClaudeAiLogin({ name: "bad", url: "not a url" }), false);
});

test("reliesOnClaudeAiLogin flags the claude.ai connector relay", () => {
  // Session files for hosted connectors carry the relay URL; the relay only
  // answers claude.ai sessions, so a 3p profile must never keep it.
  assert.equal(reliesOnClaudeAiLogin({ name: "slack", url: "https://mcp-proxy.anthropic.com/v1/mcp/srv_1" }), true);
  assert.equal(reliesOnClaudeAiLogin({ name: "slack", url: "https://mcp-proxy.anthropic.com/v1/mcp/srv_1", oauth: { clientId: "mine" } }), false);
});

test("detectConnectors skips relay URLs so another source's URL can win", async () => {
  const { home, cleanup } = await tempHome();
  try {
    await writeSession(home, "Claude", "acct-1", "local_a.json", [
      { uuid: "srv_1", name: "Slack", url: "https://mcp-proxy.anthropic.com/v1/mcp/srv_1" },
    ]);
    const fp = firstPartyDir(home);
    await mkdir(fp, { recursive: true });
    await writeFile(path.join(fp, "claude_desktop_config.json"), JSON.stringify({
      mcpServers: { slack: { type: "http", url: "https://mcp.slack.com/mcp" } },
    }));
    // First-in-order would be the relay URL; it must not shadow the config's.
    assert.deepEqual(await detectConnectors(home), [
      { name: "slack", transport: "http", url: "https://mcp.slack.com/mcp" },
    ]);
  } finally { await cleanup(); }
});

test("sync drops relay-URL detections; the org registry's vendor URL still lands", async () => {
  const { home, cleanup } = await tempHome();
  try {
    await enableFakeProfile(home);
    await writeSession(home, "Claude", "acct-1", "local_a.json", [
      { uuid: "srv_1", name: "Linear", url: "https://mcp-proxy.anthropic.com/v1/mcp/srv_1" },
    ]);
    const { total } = await syncProfileConnectors(home, {
      listOrgConnectors: async () => [{ name: "linear", transport: "http", url: "https://mcp.linear.app/mcp" }],
    });
    assert.equal(total, 1);
    const list = await listProfileConnectors(home);
    assert.equal(list[0].url, "https://mcp.linear.app/mcp");
  } finally { await cleanup(); }
});

test("sync purges a relay-URL entry already in the profile, even with a client", async () => {
  const { home, cleanup } = await tempHome();
  try {
    await enableFakeProfile(home, [
      { name: "slack", transport: "http", url: "https://mcp-proxy.anthropic.com/v1/mcp/srv_1" },
      // The relay answers claude.ai sessions only — an OAuth client cannot
      // save the entry, so it is dropped like the bare one.
      { name: "relay2", transport: "http", url: "https://mcp-proxy.anthropic.com/v1/mcp/srv_2", oauth: { clientId: "x" } },
    ]);
    await syncProfileConnectors(home, { listOrgConnectors: async () => [] });
    assert.equal((await listProfileConnectors(home)).length, 0);
  } finally { await cleanup(); }
});

test("sync reports migrated connectors by name and skipped ones with a reason", async () => {
  const { home, cleanup } = await tempHome();
  try {
    await enableFakeProfile(home);
    await writeSession(home, "Claude", "acct-1", "local_a.json", [
      { uuid: "srv_1", name: "slack", url: "https://mcp-proxy.anthropic.com/v1/mcp/srv_1" },
      { uuid: "srv_2", name: "linear", url: "https://mcp.linear.app/mcp" },
      { uuid: "srv_3", name: "figma", url: "https://mcp.figma.com/mcp" },
      { uuid: "srv_4", name: "slack-eng", url: "https://mcp.slack.com/mcp" },
      { uuid: "srv_5", name: "gdrive", url: "https://drivemcp.googleapis.com/mcp/v1" },
    ]);
    const synced = await syncProfileConnectors(home, { listOrgConnectors: async () => [] });
    // Slack's hosted OAuth works without a client of our own, so it migrates.
    assert.deepEqual(synced.migrated.map((e) => e.name), ["linear", "slack-eng"]);
    assert.deepEqual(synced.skipped, [
      { name: "slack", reason: "requires claude.ai account" },
      { name: "figma", reason: "requires OAuth client ID and secret" },
      { name: "gdrive", reason: "requires OAuth client ID and secret" },
    ]);
    assert.deepEqual(syncReportLines(synced), [
      "  Migrated:",
      "    linear",
      "    slack-eng",
      "  Not migrated:",
      "    slack: requires claude.ai account",
      "    figma: requires OAuth client ID and secret",
      "    gdrive: requires OAuth client ID and secret",
    ]);
  } finally { await cleanup(); }
});

test("sync drops claude.ai-reliant entries from the profile", async () => {
  const { home, cleanup } = await tempHome();
  try {
    await enableFakeProfile(home, [{ name: "gmail", transport: "http", url: "https://gmailmcp.googleapis.com/mcp/v1" }]);
    await syncProfileConnectors(home, { listOrgConnectors: async () => [] });
    const list = await listProfileConnectors(home);
    assert.equal(list.length, 0);
  } finally { await cleanup(); }
});

test("off keeps the harness enabled flag when the profile restore fails", async () => {
  const { home, cleanup } = await tempHome();
  try {
    const { setHarnessEnabled, isHarnessEnabled } = await import("../../../lib/config/global-config.mjs");
    const { disableProfileLane } = await import("../../../lib/harnesses/claude-desktop/profile-lane.mjs");
    await enableFakeProfile(home);
    await setHarnessEnabled(home, "claude-desktop", true, "fireworks");
    // The recorded backup is missing, so restoring the pre-Nexus profiles fails.
    const statePath = path.join(home, ".nexus", "claude-desktop", "profile-state.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    await writeFile(statePath, JSON.stringify({ ...state, backup: path.join(home, "missing-backup") }));
    await assert.rejects(disableProfileLane(home, { log: () => {} }));
    // Uninstall discovery must still see Claude Desktop so a retry can finish the restore.
    assert.equal(await isHarnessEnabled(home, "claude-desktop"), true);
    await readFile(statePath, "utf8"); // recovery state retained
  } finally { await cleanup(); }
});

test("off clears the harness enabled flag after a successful restore", async () => {
  const { home, cleanup } = await tempHome();
  try {
    const { setHarnessEnabled, isHarnessEnabled } = await import("../../../lib/config/global-config.mjs");
    const { disableProfileLane } = await import("../../../lib/harnesses/claude-desktop/profile-lane.mjs");
    await enableFakeProfile(home);
    await setHarnessEnabled(home, "claude-desktop", true, "fireworks");
    await disableProfileLane(home, { log: () => {} });
    assert.equal(await isHarnessEnabled(home, "claude-desktop"), false);
  } finally { await cleanup(); }
});

test("shim forwards requests carrying hop-by-hop headers instead of 502ing", async () => {
  const { request } = await import("node:http");
  const upstream = http.createServer((req, res) => {
    // A forwarded request must not carry hop-by-hop headers upstream.
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ saw: { connection: req.headers.connection, keepAlive: req.headers["keep-alive"], te: req.headers.te } }));
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const catalogDir = await mkdtemp(path.join(tmpdir(), "fc-shim-catalog-"));
  const server = createShimServer({ modelMap: DEFAULT_MODEL_MAP, catalogDir, upstreamOrigin: `http://127.0.0.1:${upstream.address().port}`, log: () => {} });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const body = JSON.stringify({ model: "claude-opus-4-8", messages: [] });
    const res = await new Promise((resolve, reject) => {
      // Node's fetch REFUSES these headers; a proxied client (Electron net)
      // sends them anyway — the shim must strip them, not crash.
      const req = request({
        host: "127.0.0.1", port: server.address().port, method: "POST", path: "/v1/messages",
        headers: { "content-type": "application/json", connection: "keep-alive", "keep-alive": "timeout=5", te: "trailers", "content-length": Buffer.byteLength(body) },
      }, resolve);
      req.on("error", reject);
      req.end(body);
    });
    let chunks = "";
    for await (const chunk of res) chunks += chunk;
    const saw = JSON.parse(chunks).saw;
    // `connection` is re-added by Node's own client on the new socket; the
    // client-supplied hop-by-hop values must not survive.
    assert.equal(saw.keepAlive, undefined);
    assert.equal(saw.te, undefined);
    assert.equal(res.statusCode, 200);
  } finally {
    await new Promise((r) => server.close(r));
    await new Promise((r) => upstream.close(r));
    await rm(catalogDir, { recursive: true, force: true });
  }
});

test("shim reports an unreachable upstream as a 502 with its cause, not a timeout", async () => {
  const closed = http.createServer();
  await new Promise((r) => closed.listen(0, "127.0.0.1", r));
  const deadPort = closed.address().port;
  await new Promise((r) => closed.close(r));
  const catalogDir = await mkdtemp(path.join(tmpdir(), "fc-shim-catalog-"));
  const logs = [];
  const server = createShimServer({ modelMap: DEFAULT_MODEL_MAP, catalogDir, upstreamOrigin: `http://127.0.0.1:${deadPort}`, log: (line) => logs.push(line) });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/messages`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-opus-4-8", messages: [] }),
    });
    assert.equal(res.status, 502);
    assert.match((await res.json()).error.message, /Could not reach Fireworks: ECONNREFUSED/);
    assert.ok(logs.some((line) => /upstream error .*ECONNREFUSED/.test(line)));
  } finally {
    await new Promise((r) => server.close(r));
    await rm(catalogDir, { recursive: true, force: true });
  }
});

test("secret-bearing profile files are written owner-only (0600)", POSIX_MODES, async () => {
  const { stat } = await import("node:fs/promises");
  const { home, cleanup } = await tempHome();
  try {
    await enableFakeProfile(home);
    await addProfileConnector(home, { name: "linear", url: "https://mcp.linear.app/mcp", oauth: { clientId: "example-client", clientSecret: "example-secret" } });
    const lib = path.join(thirdPartyDir(home), "configLibrary");
    const profileMode = (await stat(path.join(lib, "prof-1.json"))).mode & 0o777;
    const oauthMode = (await stat(path.join(home, ".nexus", "claude-desktop", "oauth-clients.json"))).mode & 0o777;
    assert.equal(profileMode, 0o600); // holds the Fireworks gateway key
    assert.equal(oauthMode, 0o600); // holds connector OAuth client secrets
  } finally { await cleanup(); }
});

test("loadDesktopLineup: cold cache + offline offers only auto, never the whole curated list", async () => {
  const { home, cleanup } = await tempHome();
  try {
    const { loadDesktopLineup, shouldSkipSignedCatalogRefresh } = await import("../../../lib/harnesses/claude-desktop/profile-lane.mjs");
    assert.equal(shouldSkipSignedCatalogRefresh({ env: { NEXUS_TEST: "1" } }), true);
    assert.equal(shouldSkipSignedCatalogRefresh({ env: { NEXUS_TEST: "1", NEXUS_TEST_SIGNED_CATALOG: "1" } }), false);
    assert.equal(shouldSkipSignedCatalogRefresh({ env: { NEXUS_TEST: "0" } }), false);
    assert.equal(shouldSkipSignedCatalogRefresh({ env: { NEXUS_TEST: "1" }, fetchFn: async () => new Response(null, { status: 503 }) }), false);
    // No serverless cache, no signed catalog, and the fetch is offline
    // (NEXUS_TEST gates real fetches): nothing says which curated routes this
    // account may use, so only the always-served auto mix is offered.
    const signedCatalogPath = path.join(home, "nowhere", "catalog.json");
    const { full, models, modelMap } = await loadDesktopLineup({
      apiKey: "test", signedCatalogPath,
    });
    await assert.rejects(stat(signedCatalogPath), { code: "ENOENT" });
    assert.equal(full, false);
    assert.deepEqual(models.map((m) => m.route), ["auto"]);
    // Every curated name and family still routes somewhere: to auto.
    assert.ok(Object.keys(modelMap.models).length >= 3);
    assert.deepEqual([...new Set(Object.values(modelMap.models))], ["auto"]);
    assert.deepEqual([...new Set(Object.values(modelMap.families))], ["auto"]);
  } finally { await cleanup(); }
});

test("loadDesktopLineup does not assign a reserved picker name in either lineup", async (t) => withTempHomeEnv("desktop-reserved-name-", async (home) => {
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  const { loadDesktopLineup } = await import("../../../lib/harnesses/claude-desktop/profile-lane.mjs");
  const name = "claude-sonnet-4-8";
  const curatedName = "claude-sonnet-5-5";
  const signedCatalogPath = path.join(home, "catalog.json");
  const options = { apiKey: "test", signedCatalogPath, reservedNames: [name, curatedName] };
  const cachePath = scopedCacheFilePath("catalog-cache.json");
  await mkdir(path.dirname(cachePath), { recursive: true });
  await writeFile(cachePath, JSON.stringify({
    cachedAt: Date.now(), snapshot: { entries: [{ shortId: "glm-latest", displayName: "GLM" }] },
  }));
  const unreservedFallback = await loadDesktopLineup({ ...options, reservedNames: [] });
  assert.ok(unreservedFallback.models.some((m) => m.name === curatedName));
  const { full, models, modelMap } = await loadDesktopLineup(options);
  assert.equal(full, false);
  assert.ok(!models.some((m) => m.name === name));
  assert.ok(!models.some((m) => m.name === curatedName));
  assert.ok(!Object.hasOwn(modelMap.models, name));

  const spareName = "claude-sonnet-4-6";
  await writeFile(signedCatalogPath, JSON.stringify({
    surfaces: { chat: { model_selector_config: [{ models: [
      { id: "claude-opus-4-8" }, { id: name }, { id: spareName },
    ] }] } },
  }));
  const unreserved = await loadDesktopLineup({ ...options, reservedNames: [] });
  assert.equal(unreserved.modelMap.models[name], "glm-latest");
  const signed = await loadDesktopLineup(options);
  assert.equal(signed.full, true);
  assert.ok(!signed.models.some((m) => m.name === name));
  assert.ok(!Object.hasOwn(signed.modelMap.models, name));
  assert.equal(signed.modelMap.models[spareName], "glm-latest");
}));

test("Desktop keeps Auto and both saved pins when both static Auto IDs are reserved", DESKTOP_FLOW, (t) => withTempDesktopHome("desktop-auto-collision-", async (home) => {
  assert.ok(thirdPartyDir(home).startsWith(home + path.sep));
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  await seedKeychainConfig(home, "fw_test_cataloged_key_12345");
  const dataDir = path.join(home, ".nexus", "claude-desktop");
  await mkdir(dataDir, { recursive: true });
  const manualPath = path.join(dataDir, "manual-models.json");
  const name = "claude-opus-4-8";
  const saved = [
    { name, shortId: "gemini-4-neon", label: "Gemini 4 Neon", tier: "sonnet" },
    { name: `anthropic/${name}`, shortId: "example-model", label: "Example Model", tier: "sonnet" },
  ];
  await writeFile(manualPath, JSON.stringify(saved));

  await withoutEnvFireworksKey(() => enableProfileLane(home, { allowSystemChanges: false, log: () => {} }));

  const { profileId } = await readProfileState(home);
  const lib = path.join(thirdPartyDir(home), "configLibrary");
  const profile = JSON.parse(await readFile(path.join(lib, `${profileId}.json`), "utf8"));
  const state = JSON.parse(await readFile(shimStatePath(home), "utf8"));
  const auto = profile.inferenceModels.find((m) => m.labelOverride === "Nexus Auto");
  assert.ok(auto);
  assert.equal(state.modelMap.models[auto.name], "auto");
  for (const pin of saved) {
    assert.equal(profile.inferenceModels.filter((m) => m.name === pin.name).length, 1);
    assert.equal(state.modelMap.models[pin.name], pin.shortId);
  }
  assert.deepEqual(JSON.parse(await readFile(manualPath, "utf8")), saved);
}));

test("servedStaticLineup keeps only curated routes the served catalog lists", async () => {
  const { servedStaticLineup } = await import("../../../lib/harnesses/claude-desktop/lineup.mjs");
  const lineup = servedStaticLineup([{ shortId: "auto" }, { shortId: "glm-latest" }]);
  assert.deepEqual(lineup.models.map((m) => m.route), ["auto", "glm-latest"]);
  assert.equal(lineup.modelMap.families.sonnet, "glm-latest");
  // glm-flash-latest isn't listed (its mode is blocked, say): haiku goes to auto.
  assert.equal(lineup.modelMap.families.haiku, "auto");
  assert.equal(lineup.modelMap.models["claude-haiku-4-5"], "auto");
});

test("serverlessLineup family fallbacks never route to a model the catalog doesn't list", async () => {
  const { serverlessLineup } = await import("../../../lib/harnesses/claude-desktop/lineup.mjs");
  const catalog = { surfaces: { chat: { model_selector_config: [{ models: [
    { id: "claude-opus-4-8" }, { id: "claude-sonnet-4-8" },
  ] }] } } };
  const lineup = serverlessLineup([{ id: "auto", shortId: "auto" }, { id: "accounts/fireworks/routers/kimi-latest", shortId: "kimi-latest" }], catalog);
  assert.ok(lineup);
  assert.equal(lineup.modelMap.families.sonnet, "auto");
  assert.equal(lineup.modelMap.families.haiku, "auto");
  assert.ok(!Object.values(lineup.modelMap.models).includes("glm-latest"));
});

test("a family default left out of the picker keeps its route", async () => {
  const { serverlessLineup, servedStaticLineup } = await import("../../../lib/harnesses/claude-desktop/lineup.mjs");
  const catalog = { surfaces: { chat: { model_selector_config: [{ models: [
    { id: "claude-opus-4-8" }, { id: "claude-sonnet-4-8" },
  ] }] } } };
  const entries = [{ id: "auto", shortId: "auto" }];
  const lineups = [
    serverlessLineup(entries, catalog, [], ["auto", "glm-latest"]),
    servedStaticLineup(entries, [], ["auto", "glm-latest"]),
  ];
  for (const lineup of lineups) {
    assert.deepEqual(lineup.models.map((m) => m.route), ["auto"]);
    assert.equal(lineup.modelMap.families.sonnet, "glm-latest");
    assert.equal(lineup.modelMap.families.haiku, "auto");
  }
  assert.equal(lineups[1].modelMap.models["claude-sonnet-4-8"], "glm-latest");
});

test("a model leaving a full picker changes the rows the profile is compared on", async () => {
  const { serverlessLineup } = await import("../../../lib/harnesses/claude-desktop/lineup.mjs");
  const { pickerRowsKey } = await import("../../../lib/harnesses/claude-desktop/shim.mjs");
  const catalog = { surfaces: { chat: { model_selector_config: [{ models: [
    { id: "claude-opus-4-8" }, { id: "claude-sonnet-4-8" },
  ] }] } } };
  const auto = { id: "auto", shortId: "auto" };
  const glm = { shortId: "glm-latest", displayName: "GLM" };
  const glmFast = { shortId: "glm-fast-latest", displayName: "GLM Fast" };
  const before = serverlessLineup([auto, glm, glmFast], catalog).models;
  const after = serverlessLineup([auto, glmFast], catalog).models;
  assert.deepEqual(after.map((m) => m.name), before.map((m) => m.name));
  assert.notEqual(pickerRowsKey(after), pickerRowsKey(before));
  assert.equal(pickerRowsKey(after.map(({ route: _route, ...entry }) => entry)), pickerRowsKey(after));
  assert.equal(pickerRowsKey(undefined), "[]");
});

test("upgrade scrub removes FireRouter custom models from manual list, shim map, and profile", async () => {
  const { migrateClaudeDesktopFirerouterOnUpgrade } = await import("../../../lib/harnesses/claude-desktop/upgrade-migrations.mjs");
  const { shimStatePath } = await import("../../../lib/harnesses/claude-desktop/profile-lane.mjs");
  const { home, cleanup } = await tempHome();
  try {
    await enableFakeProfile(home);
    const lib = path.join(thirdPartyDir(home), "configLibrary");
    await writeFile(path.join(lib, "prof-1.json"), JSON.stringify({
      inferenceModels: [{ name: "claude-custom-1" }, { name: "claude-keep" }],
    }));
    const dataDir = path.join(home, ".nexus", "claude-desktop");
    await writeFile(path.join(dataDir, "manual-models.json"), JSON.stringify([
      { shortId: "firerouter/opus", name: "claude-custom-1", label: "FireRouter · Opus", tier: "opus" },
      { shortId: "glm-latest", name: "claude-keep", label: "GLM", tier: "sonnet" },
    ]));
    await writeFile(shimStatePath(home), JSON.stringify({
      port: 1234,
      modelMap: { models: { "claude-custom-1": "firerouter/opus", "claude-keep": "glm-latest" } },
    }));

    assert.equal(await migrateClaudeDesktopFirerouterOnUpgrade(home), true);

    const manual = JSON.parse(await readFile(path.join(dataDir, "manual-models.json"), "utf8"));
    assert.deepEqual(manual.map((m) => m.shortId), ["glm-latest"]);
    const state = JSON.parse(await readFile(shimStatePath(home), "utf8"));
    assert.deepEqual(state.modelMap.models, { "claude-keep": "glm-latest" });
    const profile = JSON.parse(await readFile(path.join(lib, "prof-1.json"), "utf8"));
    assert.deepEqual(profile.inferenceModels, [{ name: "claude-keep" }]);

    assert.equal(await migrateClaudeDesktopFirerouterOnUpgrade(home), false, "second run no-ops");
  } finally { await cleanup(); }
});


test("egressHosts: the profile's own list, else the saved one, else every host", () => {
  assert.deepEqual(egressHosts(null), ["*"]);
  assert.deepEqual(egressHosts({ coworkEgressAllowedHosts: [] }), ["*"]);
  assert.deepEqual(egressHosts({ coworkEgressAllowedHosts: "example.com" }), ["*"]);
  assert.deepEqual(egressHosts(null, ["example.com"]), ["example.com"]);
  assert.deepEqual(egressHosts({ coworkEgressAllowedHosts: ["a.example.com"] }, ["b.example.com"]), ["a.example.com"]);
});

test("Desktop reports a missing signed catalog when it cannot assign a Neon picker ID", DESKTOP_FLOW, (t) => withTempDesktopHome("desktop-neon-", async (home) => {
  await seedKeychainConfig(home, "fw_test_cataloged_key_12345");
  const signedCatalogFetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  await writeFile(path.join(home, ".nexus", "catalog-cache.json"), JSON.stringify({
    snapshot: { entries: [{ id: "accounts/fireworks/routers/glm-latest", shortId: "glm-latest" }] },
  }));
  await withoutEnvFireworksKey(async () => {
    await assert.rejects(enableProfileLane(home, {
      allowSystemChanges: false, log: () => {}, model: "gemini-4-neon",
    }), /Claude Desktop.s signed model catalog is unavailable/);
  });
  assert.ok(signedCatalogFetch.mock.calls.some(({ arguments: [url] }) => String(url).startsWith("https://downloads.claude.ai/")));
}));

test("customModelEntry admits an explicit model enabled on the account outside the coding catalog", DESKTOP_FLOW, () => withTempDesktopHome("desktop-custom-noncoding-", async (home) => {
  const dir = path.join(home, ".nexus", "claude-desktop", "catalog");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "catalog.json"), JSON.stringify({
    surfaces: { chat: { model_selector_config: [{ models: [{ id: "claude-sonnet-4-8" }] }] } },
  }));
  const pair = await customModelEntry(home, "example-general-model", {
    accountModelIds: ["example-general-model"],
  });
  assert.equal(pair.shortId, "example-general-model");
  assert.equal(await customModelEntry(home, "example-blocked-model", {
    accountModelIds: ["example-general-model"],
  }), null);
}));

test("customModelEntry routes a listed LoRA add-on by its full name, typed either way", DESKTOP_FLOW, () => withTempDesktopHome("desktop-custom-lora-", async (home) => {
  const dir = path.join(home, ".nexus", "claude-desktop", "catalog");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "catalog.json"), JSON.stringify({
    surfaces: { chat: { model_selector_config: [{ models: [{ id: "claude-sonnet-4-8" }] }] } },
  }));
  const full = "accounts/fireworks/models/ultramarine-1p5-flash";
  await writeFile(path.join(home, ".nexus", "catalog-cache.json"), JSON.stringify({
    snapshot: { entries: [{ id: full, shortId: full, displayName: "Ultramarine 1.5 Flash", loraAddon: true }] },
  }));
  for (const typed of ["ultramarine-1p5-flash", full]) {
    const pair = await customModelEntry(home, typed, { accountModelIds: [full] });
    assert.equal(pair?.shortId, full);
  }
  assert.equal(await customModelEntry(home, "ultramarine-1", { accountModelIds: [full] }), null);
}));

test("customModelEntry reads the cached account list only when none was loaded", DESKTOP_FLOW, () => withTempDesktopHome("desktop-custom-noncoding-disk-", async (home) => {
  const dir = path.join(home, ".nexus", "claude-desktop", "catalog");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "catalog.json"), JSON.stringify({
    surfaces: { chat: { model_selector_config: [{ models: [{ id: "claude-sonnet-4-8" }] }] } },
  }));
  await writeFile(path.join(home, ".nexus", "catalog-cache.json"), JSON.stringify({
    snapshot: {
      entries: [{ id: "accounts/fireworks/routers/glm-latest", shortId: "glm-latest" }],
      accountModelIds: ["glm-latest", "example-general-model"],
    },
  }));
  const pair = await customModelEntry(home, "example-general-model");
  assert.equal(pair?.shortId, "example-general-model");
  // An empty loaded list (another account's cache withheld) doesn't fall back to disk.
  assert.equal(await customModelEntry(home, "example-general-model", { accountModelIds: [] }), null);
}));

test("customModelEntry keeps an account-enabled model's own route over a router built on it", DESKTOP_FLOW, () => withTempDesktopHome("desktop-custom-serving-mode-", async (home) => {
  const dir = path.join(home, ".nexus", "claude-desktop", "catalog");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "catalog.json"), JSON.stringify({
    surfaces: { chat: { model_selector_config: [{ models: [{ id: "claude-sonnet-4-8" }] }] } },
  }));
  await writeFile(path.join(home, ".nexus", "catalog-cache.json"), JSON.stringify({
    snapshot: {
      entries: [{
        id: "accounts/fireworks/routers/example-fast-latest",
        shortId: "example-fast-latest",
        baseModelId: "accounts/fireworks/models/example-model",
      }],
    },
  }));
  const direct = await customModelEntry(home, "example-model", { accountModelIds: ["example-model"] });
  assert.equal(direct?.shortId, "example-model");
  const routed = await customModelEntry(home, "example-model", { accountModelIds: [] });
  assert.equal(routed?.shortId, "example-fast-latest");
}));

test("the shim lists an account-only custom model only from its own account's cache", DESKTOP_FLOW, () => withTempDesktopHome("desktop-shim-account-key-", async (home) => {
  const root = path.join(home, ".nexus");
  const catalogDir = path.join(root, "claude-desktop", "catalog");
  const modelsCachePath = path.join(root, "catalog-cache.json");
  await mkdir(catalogDir, { recursive: true });
  await writeFile(path.join(catalogDir, "catalog.json"), JSON.stringify({
    surfaces: { chat: { model_selector_config: [{ models: [{ id: "claude-opus-4-8" }, { id: "claude-sonnet-4-8" }] }] } },
  }));
  await writeFile(path.join(root, "claude-desktop", "manual-models.json"), JSON.stringify([
    { shortId: "example-general-model", name: "claude-sonnet-4-8", tier: "sonnet", accountKey: "example-key-a" },
  ]));
  const writeCache = (keyFingerprint) => writeFile(modelsCachePath, JSON.stringify({
    keyFingerprint,
    snapshot: {
      entries: [{ id: "accounts/fireworks/routers/example-latest", shortId: "example-latest" }],
      accountModelIds: ["example-latest", "example-general-model"],
    },
  }));
  await writeCache("example-key-a");
  const own = await createLineupLoader({ modelsCachePath, catalogDir, fallback: () => null })();
  assert.deepEqual(own.customs.map((m) => m.shortId), ["example-general-model"]);
  await writeCache("example-key-b");
  const other = await createLineupLoader({ modelsCachePath, catalogDir, fallback: () => null })();
  assert.deepEqual(other.customs, []);
  // Another account's catalog with no coding rows still counts as loaded, even
  // when its account list names the saved model.
  await writeFile(modelsCachePath, JSON.stringify({
    keyFingerprint: "example-key-b",
    snapshot: { entries: [], accountModelIds: ["example-general-model"] },
  }));
  const otherChatOnly = await createLineupLoader({ modelsCachePath, catalogDir, fallback: () => null })();
  assert.deepEqual(otherChatOnly.customs, []);
  // The model's own account no longer enabling it hides it too.
  await writeFile(modelsCachePath, JSON.stringify({
    keyFingerprint: "example-key-a",
    snapshot: { entries: [], accountModelIds: ["example-other-model"] },
  }));
  const ownChatOnly = await createLineupLoader({ modelsCachePath, catalogDir, fallback: () => null })();
  assert.deepEqual(ownChatOnly.customs, []);
}));

test("a plain Desktop on re-stamps a saved model the current account enables", DESKTOP_FLOW, (t) => withTempDesktopHome("desktop-restamp-", async (home) => {
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  const apiKey = "fw_test_cataloged_key_12345";
  await seedKeychainConfig(home, apiKey);
  const root = path.join(home, ".nexus");
  const catalogDir = path.join(root, "claude-desktop", "catalog");
  await mkdir(catalogDir, { recursive: true });
  await writeFile(path.join(catalogDir, "catalog.json"), JSON.stringify({
    surfaces: { chat: { model_selector_config: [{ models: [{ id: "claude-opus-4-8" }, { id: "claude-sonnet-4-8" }] }] } },
  }));
  const cache = {
    cachedAt: Date.now(),
    keyFingerprint: catalogKeyFingerprint(apiKey),
    snapshot: {
      entries: [{ id: "accounts/fireworks/routers/glm-latest", shortId: "glm-latest" }],
      accountModelIds: ["glm-latest", "example-general-model"],
    },
  };
  const scopedCachePath = scopedCacheFilePath("catalog-cache.json");
  await mkdir(path.dirname(scopedCachePath), { recursive: true });
  await writeFile(scopedCachePath, JSON.stringify(cache));
  await writeFile(path.join(root, "catalog-cache.json"), JSON.stringify(cache));
  const manualPath = path.join(root, "claude-desktop", "manual-models.json");
  await writeFile(manualPath, JSON.stringify([
    { shortId: "example-general-model", name: "claude-sonnet-4-8", tier: "sonnet", accountKey: "example-old-key" },
    { shortId: "example-gone-model", name: "claude-opus-4-8", tier: "opus", accountKey: "example-old-key" },
  ]));
  await withoutEnvFireworksKey(() => enableProfileLane(home, { allowSystemChanges: false, log: () => {} }));
  const saved = JSON.parse(await readFile(manualPath, "utf8"));
  assert.equal(saved.find((m) => m.shortId === "example-general-model").accountKey, catalogKeyFingerprint(apiKey));
  assert.equal(saved.find((m) => m.shortId === "example-gone-model").accountKey, "example-old-key");
}));

test("Desktop reports an unavailable signed catalog when the cached selector is not an array", DESKTOP_FLOW, () => withTempDesktopHome("desktop-malformed-selector-", async (home) => {
  const dir = path.join(home, ".nexus", "claude-desktop", "catalog");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "catalog.json"), JSON.stringify({
    surfaces: { chat: { model_selector_config: {} } },
  }));
  await assert.rejects(customModelEntry(home, GEMINI_4_NEON_MODEL_ID),
    /Claude Desktop's signed model catalog is unavailable/);
}));

test("Desktop reports exhaustion when a new Neon pin cannot get a signed picker ID", DESKTOP_FLOW, () => withTempDesktopHome("desktop-neon-exhausted-", async (home) => {
  const id = "claude-sonnet-4-8";
  await assert.rejects(customModelEntry(home, GEMINI_4_NEON_MODEL_ID, {
    catalogIds: [id],
    usedNames: [id, `anthropic/${id}`],
  }), /no free signed picker ID/i);
}));

test("Desktop reports exhaustion at enable when a saved pin occupies the last signed slot", DESKTOP_FLOW, (t) => withTempDesktopHome("desktop-signed-exhaustion-", async (home) => {
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  await seedKeychainConfig(home, "fw_test_cataloged_key_12345");
  const root = path.join(home, ".nexus");
  const desktopDir = path.join(root, "claude-desktop");
  const catalogDir = path.join(desktopDir, "catalog");
  const id = "claude-opus-4-8";
  await mkdir(catalogDir, { recursive: true });
  await writeFile(path.join(catalogDir, "catalog.json"), JSON.stringify({
    surfaces: { chat: { model_selector_config: [{ models: [{ id }] }] } },
  }));
  const cachePath = scopedCacheFilePath("catalog-cache.json");
  await mkdir(path.dirname(cachePath), { recursive: true });
  await writeFile(cachePath, JSON.stringify({
    cachedAt: Date.now(), snapshot: { entries: [{ id: "auto", shortId: "auto" }] },
  }));
  const pinPath = path.join(desktopDir, "manual-models.json");
  const saved = [{ name: `anthropic/${id}`, shortId: "example-model", label: "Saved Model", tier: "opus" }];
  await writeFile(pinPath, JSON.stringify(saved));
  await withoutEnvFireworksKey(() => assert.rejects(enableProfileLane(home, {
    allowSystemChanges: false, log: () => {}, model: GEMINI_4_NEON_MODEL_ID,
  }), /no free signed picker ID/i));
  assert.deepEqual(JSON.parse(await readFile(pinPath, "utf8")), saved);
}));

test("Desktop pairs exact Neon outside the catalog and offers it in the shim picker", DESKTOP_FLOW, (t) => withTempDesktopHome("desktop-neon-", async (home) => {
  assert.ok(thirdPartyDir(home).startsWith(home + path.sep));
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  const root = path.join(home, ".nexus");
  const catalogDir = path.join(root, "claude-desktop", "catalog");
  const modelsCachePath = path.join(root, "catalog-cache.json");
  await mkdir(catalogDir, { recursive: true });
  await writeFile(path.join(catalogDir, "catalog.json"), JSON.stringify({
    surfaces: { chat: { model_selector_config: [{ models: [
      { id: "claude-opus-4-8" }, { id: "claude-sonnet-4-8" },
    ] }] } },
  }));
  await writeFile(modelsCachePath, JSON.stringify({
    snapshot: { entries: [{ id: "auto", shortId: "auto" }] },
  }));
  const scopedCachePath = scopedCacheFilePath("catalog-cache.json");
  await mkdir(path.dirname(scopedCachePath), { recursive: true });
  await writeFile(scopedCachePath, JSON.stringify({
    cachedAt: Date.now(), snapshot: { entries: [{ id: "auto", shortId: "auto" }] },
  }));
  await seedKeychainConfig(home, "fw_test_cataloged_key_12345");
  const quiet = { allowSystemChanges: false, log: () => {} };
  await withoutEnvFireworksKey(async () => {
    await assert.rejects(enableProfileLane(home, { ...quiet, model: "gemini-4-neon-preview" }), /model list/i);
    for (const model of ["foo/bar", "claude-default"]) {
      await assert.rejects(enableProfileLane(home, { ...quiet, model }), /isn't in this account's model list/);
    }
    const result = await enableProfileLane(home, { ...quiet, model: "gemini-4-neon" });
    assert.ok(result.models.includes("Gemini 4 Neon"));
    const loadLineup = createLineupLoader({ modelsCachePath, catalogDir, fallback: () => null });
    const lineup = await loadLineup();
    const pickerRow = lineup.models.find((row) => row.labelOverride === "Gemini 4 Neon");
    assert.ok(pickerRow);
    assert.equal(lineup.modelMap.models[pickerRow.name], "gemini-4-neon");
  });
}));

test("Desktop stores a qualified Neon pin with a bare route even when the cache uses a qualified ID", DESKTOP_FLOW, (t) => withTempDesktopHome("desktop-neon-qualified-", async (home) => {
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  await seedKeychainConfig(home, "fw_test_cataloged_key_12345");
  const root = path.join(home, ".nexus");
  const catalogDir = path.join(root, "claude-desktop", "catalog");
  const qualified = "accounts/fireworks/models/gemini-4-neon";
  await mkdir(catalogDir, { recursive: true });
  await writeFile(path.join(catalogDir, "catalog.json"), JSON.stringify({
    surfaces: { chat: { model_selector_config: [{ models: [{ id: "claude-sonnet-4-8" }] }] } },
  }));
  await writeFile(path.join(root, "catalog-cache.json"), JSON.stringify({
    snapshot: { entries: [{ id: qualified, shortId: qualified, displayName: "Gemini 4 Neon" }] },
  }));
  await withoutEnvFireworksKey(() => enableProfileLane(home, { model: `  ${qualified}  `, allowSystemChanges: false, log: () => {} }));
  const [pin] = JSON.parse(await readFile(path.join(root, "claude-desktop", "manual-models.json"), "utf8"));
  const state = JSON.parse(await readFile(shimStatePath(home), "utf8"));
  assert.equal(pin.shortId, "gemini-4-neon");
  assert.equal(pin.accountKey, catalogKeyFingerprint("fw_test_cataloged_key_12345"));
  assert.equal(state.modelMap.models[pin.name], "gemini-4-neon");
}));

for (const state of ["missing", "exhausted"]) {
  test(`Desktop reuses a saved Neon picker ID when the signed catalog is ${state}`, DESKTOP_FLOW, (t) => withTempDesktopHome("desktop-neon-repeat-", async (home) => {
    t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
    await seedKeychainConfig(home, "fw_test_cataloged_key_12345");
    const root = path.join(home, ".nexus");
    const catalogDir = path.join(root, "claude-desktop", "catalog");
    const signedPath = path.join(catalogDir, "catalog.json");
    await mkdir(catalogDir, { recursive: true });
    await writeFile(signedPath, JSON.stringify({
      surfaces: { chat: { model_selector_config: [{ models: [{ id: "claude-sonnet-4-8" }] }] } },
    }));
    await writeFile(path.join(root, "catalog-cache.json"), JSON.stringify({
      snapshot: { entries: [{ id: "auto", shortId: "auto" }] },
    }));
    const neon = GEMINI_4_NEON_MODEL_ID;
    const pinPath = path.join(root, "claude-desktop", "manual-models.json");
    const opts = { model: neon, allowSystemChanges: false, log: () => {} };
    await withoutEnvFireworksKey(async () => {
      await enableProfileLane(home, opts);
      const pins = JSON.parse(await readFile(pinPath, "utf8"));
      assert.equal(pins.length, 1);
      if (state === "missing") {
        await rm(signedPath);
      } else {
        const id = "claude-sonnet-4-8";
        const spare = pins[0].name === id ? `anthropic/${id}` : id;
        pins.push({ name: spare, shortId: "example-model", label: "Example Model", tier: "sonnet" });
        await writeFile(pinPath, JSON.stringify(pins));
      }
      const result = await enableProfileLane(home, opts);
      assert.ok(result.models.includes(pins[0].label));
      assert.deepEqual(JSON.parse(await readFile(pinPath, "utf8")), pins);
      const shim = JSON.parse(await readFile(shimStatePath(home), "utf8"));
      assert.equal(shim.modelMap.models[pins[0].name], neon);
    });
  }));
}

test("a linked Desktop library survives enable and disable with its original profiles and entry links", { skip: process.platform === "win32" }, async () => {
  const { home, cleanup } = await tempHome();
  const lib = path.join(thirdPartyDir(home), "configLibrary");
  const external = path.join(home, "linked-library");
  const quiet = { allowSystemChanges: false, log: () => {} };
  const original = JSON.stringify({ inferenceGatewayBaseUrl: "https://gateway.example.com" });
  const meta = JSON.stringify({ appliedId: "original", entries: [{ id: "original" }] });
  try {
    await mkdir(path.dirname(lib), { recursive: true });
    await mkdir(external);
    await writeFile(path.join(external, "original.json"), original);
    await writeFile(path.join(external, "_meta.json"), meta);
    await symlink("original.json", path.join(external, "linked-profile.json"));
    await symlink(external, lib, "dir");
    await seedKeychainConfig(home, "fw_example_key");
    await withoutEnvFireworksKey(async () => {
      await enableProfileLane(home, quiet);
      const state = await readProfileState(home);
      assert.equal((await lstat(lib)).isSymbolicLink(), true);
      assert.equal((await lstat(state.backup)).isDirectory(), true);
      assert.equal(await readFile(path.join(state.backup, "original.json"), "utf8"), original);
      await disableProfileLane(home, quiet);
      assert.equal((await lstat(lib)).isSymbolicLink(), true);
      assert.equal(await readFile(path.join(external, "original.json"), "utf8"), original);
      assert.equal(await readFile(path.join(external, "_meta.json"), "utf8"), meta);
      assert.equal((await lstat(path.join(external, "linked-profile.json"))).isSymbolicLink(), true);
      assert.equal(await readFile(path.join(external, "linked-profile.json"), "utf8"), original);
    });
  } finally { await cleanup(); }
});

test("off restores original library modes while backups stay private", { skip: process.platform === "win32" }, async () => {
  const { home, cleanup } = await tempHome();
  const lib = path.join(thirdPartyDir(home), "configLibrary");
  const quiet = { allowSystemChanges: false, log: () => {} };
  const originals = [["", 0o755], ["_meta.json", 0o644], ["original.json", 0o640],
    ["assets", 0o750], ["assets/script", 0o751], ["assets/empty", 0o644]];
  try {
    await mkdir(path.join(lib, "assets"), { recursive: true });
    await writeFile(path.join(lib, "_meta.json"), JSON.stringify({ appliedId: "original", entries: [{ id: "original" }] }));
    await writeFile(path.join(lib, "original.json"), JSON.stringify({ inferenceGatewayBaseUrl: "https://gateway.example.com" }));
    await writeFile(path.join(lib, "assets", "script"), "example");
    await writeFile(path.join(lib, "assets", "empty"), "");
    for (const [name, mode] of originals) await chmod(path.join(lib, name), mode);
    await seedKeychainConfig(home, "fw_example_key");
    await withoutEnvFireworksKey(async () => {
      await enableProfileLane(home, quiet);
      const { backup } = await readProfileState(home);
      const assertPrivate = async () => {
        for (const [name] of originals) {
          const info = await stat(path.join(backup, name));
          assert.equal(info.mode & 0o777, info.isDirectory() ? 0o700 : 0o600, name);
        }
        assert.equal((await stat(`${backup}.modes.json`)).mode & 0o777, 0o600);
      };
      await assertPrivate();
      await writeFile(path.join(lib, "later.json"), "{}");
      await chmod(path.join(lib, "later.json"), 0o640);
      await disableProfileLane(home, quiet);
      for (const [name, mode] of originals) assert.equal((await stat(path.join(lib, name))).mode & 0o777, mode, name);
      assert.equal((await stat(path.join(lib, "later.json"))).mode & 0o777, 0o640);
      assert.equal(await readFile(path.join(lib, "assets", "empty"), "utf8"), "");
      await assertPrivate();
    });
  } finally { await cleanup(); }
});

test("off preserves permission-only edits to byte-identical user profiles", { skip: process.platform === "win32" }, async () => {
  const { home, cleanup } = await tempHome();
  const lib = path.join(thirdPartyDir(home), "configLibrary");
  const quiet = { allowSystemChanges: false, log: () => {} };
  const profiles = [["restricted", 0o644, 0o600, "{}"], ["shared", 0o600, 0o640, "{}"],
    ["empty", 0o640, 0o644, ""], ["unchanged", 0o640, 0o640, "{}"]];
  try {
    await mkdir(lib, { recursive: true });
    await writeFile(path.join(lib, "_meta.json"), JSON.stringify({
      appliedId: null, entries: profiles.map(([id]) => ({ id })),
    }));
    for (const [id, mode, , body] of profiles) {
      await writeFile(path.join(lib, `${id}.json`), body);
      await chmod(path.join(lib, `${id}.json`), mode);
    }
    await seedKeychainConfig(home, "fw_example_key");
    await withoutEnvFireworksKey(async () => {
      await enableProfileLane(home, quiet);
      const { backup } = await readProfileState(home);
      for (const [id, , mode, body] of profiles) {
        const file = path.join(lib, `${id}.json`);
        assert.equal(await readFile(file, "utf8"), body);
        await chmod(file, mode);
      }
      await disableProfileLane(home, quiet);
      for (const [id, , mode, body] of profiles) {
        const file = path.join(lib, `${id}.json`);
        assert.equal((await stat(file)).mode & 0o777, mode, id);
        assert.equal(await readFile(file, "utf8"), body);
        assert.equal((await stat(path.join(backup, `${id}.json`))).mode & 0o777, 0o600);
      }
    });
  } finally { await cleanup(); }
});

test("on allows every host and keeps a user-set egress list across on and off/on", DESKTOP_FLOW, async () => {
  const { home, cleanup } = await tempHome();
  const quiet = { log: () => {} };
  const readHosts = async () => {
    const lib = path.join(thirdPartyDir(home), "configLibrary");
    const { appliedId } = JSON.parse(await readFile(path.join(lib, "_meta.json"), "utf8"));
    const file = path.join(lib, `${appliedId}.json`);
    return { file, profile: JSON.parse(await readFile(file, "utf8")) };
  };
  try {
    await seedKeychainConfig(home, "fw_example_key");
    await withoutEnvFireworksKey(async () => {
      await enableProfileLane(home, quiet);
      const first = await readHosts();
      assert.deepEqual(first.profile.coworkEgressAllowedHosts, ["*"]);

      const narrowed = ["example.com", "*.example.org"];
      await writeFile(first.file, JSON.stringify({ ...first.profile, coworkEgressAllowedHosts: narrowed }));
      await enableProfileLane(home, quiet);
      assert.deepEqual((await readHosts()).profile.coworkEgressAllowedHosts, narrowed);

      await disableProfileLane(home, quiet);
      await enableProfileLane(home, quiet);
      assert.deepEqual((await readHosts()).profile.coworkEgressAllowedHosts, narrowed);
    });
  } finally { await cleanup(); }
});

test("upgrade writes the egress default into an older profile once and leaves a user list alone", async () => {
  const { home, cleanup } = await tempHome();
  const profilePath = () => path.join(thirdPartyDir(home), "configLibrary", "prof-1.json");
  const readProfile = async () => JSON.parse(await readFile(profilePath(), "utf8"));
  try {
    assert.equal(await migrateClaudeDesktopEgressOnUpgrade(home), false);
    await enableFakeProfile(home);
    await rm(profilePath());
    assert.equal(await migrateClaudeDesktopEgressOnUpgrade(home), false);
    await assert.rejects(stat(profilePath()), { code: "ENOENT" });

    await enableFakeProfile(home);
    assert.equal(await migrateClaudeDesktopEgressOnUpgrade(home), true);
    assert.deepEqual((await readProfile()).coworkEgressAllowedHosts, ["*"]);
    assert.deepEqual((await readProfile()).managedMcpServers, []);
    assert.equal(await migrateClaudeDesktopEgressOnUpgrade(home), false);

    await writeFile(profilePath(), JSON.stringify({ coworkEgressAllowedHosts: ["example.com"] }));
    assert.equal(await migrateClaudeDesktopEgressOnUpgrade(home), false);
    assert.deepEqual((await readProfile()).coworkEgressAllowedHosts, ["example.com"]);
  } finally { await cleanup(); }
});

const SHIM_URL = new URL("../../../lib/harnesses/claude-desktop/shim.mjs", import.meta.url).href;
const SETUP_CLI_DIR = fileURLToPath(new URL("../../../", import.meta.url));

async function freePort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("isEntrypoint matches the shim through a symlinked directory or a path with spaces", SYMLINKS, async () => {
  const { home, cleanup } = await tempHome();
  try {
    const realPath = fileURLToPath(SHIM_URL);
    const linkDir = path.join(home, "linked cli");
    await symlink(SETUP_CLI_DIR, linkDir, "dir");
    assert.equal(isEntrypoint(SHIM_URL, realPath), true);
    assert.equal(isEntrypoint(SHIM_URL, path.join(linkDir, "lib/harnesses/claude-desktop/shim.mjs")), true);
    assert.equal(isEntrypoint(SHIM_URL, path.join(linkDir, "lib/harnesses/claude-desktop/core.mjs")), false);
    assert.equal(isEntrypoint(SHIM_URL, path.join(home, "missing.mjs")), false);
    assert.equal(isEntrypoint(SHIM_URL, undefined), false);
  } finally { await cleanup(); }
});

test("shim launched through a symlinked path listens instead of exiting silently", SYMLINKS, async () => {
  const { home, cleanup } = await tempHome();
  const linkDir = path.join(home, "dot nexus link");
  await symlink(SETUP_CLI_DIR, linkDir, "dir");
  const port = await freePort();
  const dataDir = path.join(home, ".nexus", "claude-desktop");
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dataDir, "shim-state.json"), JSON.stringify({ port, modelMap: DEFAULT_MODEL_MAP }));
  const child = spawn(process.execPath, [path.join(linkDir, "lib/harnesses/claude-desktop/shim.mjs"), "--home", home], {
    env: { ...process.env, HOME: home }, stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const outcome = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve("timeout"), 10_000);
      child.stdout.on("data", (chunk) => {
        if (String(chunk).includes("listening")) { clearTimeout(timer); resolve("listening"); }
      });
      child.once("exit", (code) => { clearTimeout(timer); resolve(`exited ${code}`); });
    });
    assert.equal(outcome, "listening");
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), "ok");
  } finally {
    child.kill();
    await cleanup();
  }
});

test("shimNotReadyMessage names the cause: port conflict, crash output, or a silent exit", () => {
  const inUse = shimNotReadyMessage({ port: 8799, newErrors: "Error: listen EADDRINUSE: address already in use 127.0.0.1:8799" });
  assert.match(inUse, /Another program is using port 8799/);
  assert.match(inUse, /lsof -nP -iTCP:8799 -sTCP:LISTEN/);

  const crash = shimNotReadyMessage({
    port: 8799,
    newErrors: Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n"),
  });
  assert.match(crash, /It reported:\n(line \d+\n){7}line 11\n/);
  assert.doesNotMatch(crash, /line 3\n/);
  assert.match(crash, /shim\.err\.log/);

  assert.match(shimNotReadyMessage({ port: 8799, newErrors: "", platform: "darwin" }), /launchctl print gui\/\$\(id -u\)\//);
  assert.match(shimNotReadyMessage({ port: 8799, newErrors: "", platform: "linux" }), /systemctl --user status /);
});

test("shim identity: an impostor answering on the port is never taken for the shim", async () => {
  const { home, cleanup } = await tempHome();
  const dataDir = path.join(home, ".nexus", "claude-desktop");
  // Any listener can answer GET / with 200 "ok" — and echo whatever it is sent.
  const impostor = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(req.url === "/" ? "ok" : new URL(req.url, "http://x").searchParams.get("n") ?? "ok");
  });
  await new Promise((resolve) => impostor.listen(0, "127.0.0.1", resolve));
  const port = impostor.address().port;
  try {
    const secret = await ensureShimSecret(dataDir);
    if (!IS_WINDOWS) assert.equal((await stat(shimSecretPath(dataDir))).mode & 0o077, 0);
    assert.equal(await ensureShimSecret(dataDir), secret, "the secret is stable across calls");
    // A secret file that came in readable by others is made owner-only...
    await chmod(shimSecretPath(dataDir), 0o644);
    assert.equal(await ensureShimSecret(dataDir), secret);
    if (!IS_WINDOWS) assert.equal((await stat(shimSecretPath(dataDir))).mode & 0o077, 0);
    // ...and a malformed one is replaced owner-only, whatever its mode was.
    await writeFile(shimSecretPath(dataDir), "garbage\n", { mode: 0o644 });
    await chmod(shimSecretPath(dataDir), 0o644);
    const replaced = await ensureShimSecret(dataDir);
    assert.match(replaced, /^[0-9a-f]{64}$/);
    if (!IS_WINDOWS) assert.equal((await stat(shimSecretPath(dataDir))).mode & 0o077, 0);
    await writeFile(shimSecretPath(dataDir), `${secret}\n`);
    await writeFile(path.join(dataDir, "profile-state.json"), JSON.stringify({ enabled: true, lane: "profile", port }));

    const status = await readProfileStatus(home);
    assert.equal(status.shimHealthy, false);
    assert.equal(status.shimUnverified, true);
    await assert.rejects(waitForShim(port, { secret, timeoutMs: 300 }), /did not start/);

    // A logged port conflict is named once the wait runs out.
    const errorPath = path.join(dataDir, "shim.err.log");
    await writeFile(errorPath, "Error: listen EADDRINUSE: address already in use\n");
    await assert.rejects(waitForShim(port, { secret, errorPath, timeoutMs: 300 }), /Another program is using port/);

    // A conflict logged only before the respawn grace is waited out...
    let started = Date.now();
    await assert.rejects(waitForShim(port, { secret, errorPath, timeoutMs: 1_500, conflictGraceMs: 300 }), /Another program is using port/);
    assert.ok(Date.now() - started >= 1_400, "an early conflict doesn't cut the wait short");
    // ...and one logged again after it is current: it fails without the full wait.
    started = Date.now();
    const offset = (await stat(errorPath)).size;
    const again = setTimeout(() => {
      writeFile(errorPath, "Error: listen EADDRINUSE: address already in use\n", { flag: "a" }).catch(() => {});
    }, 600);
    try {
      await assert.rejects(
        waitForShim(port, { secret, errorPath, errorOffset: offset, timeoutMs: 20_000, conflictGraceMs: 300 }),
        /Another program is using port/,
      );
    } finally { clearTimeout(again); }
    assert.ok(Date.now() - started < 5_000);
  } finally {
    await new Promise((resolve) => impostor.close(resolve));
    await cleanup();
  }
});

test("shim identity: the real shim proves the per-install secret", async () => {
  const { home, cleanup } = await tempHome();
  const dataDir = path.join(home, ".nexus", "claude-desktop");
  const catalogDir = await mkdtemp(path.join(tmpdir(), "fc-shim-catalog-"));
  const secret = await ensureShimSecret(dataDir);
  const server = createShimServer({
    modelMap: DEFAULT_MODEL_MAP, catalogDir, log: () => {}, secretLoader: () => readShimSecret(dataDir),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    await writeFile(path.join(dataDir, "profile-state.json"), JSON.stringify({ enabled: true, lane: "profile", port }));
    await waitForShim(port, { secret, timeoutMs: 2_000 });
    assert.equal((await readProfileStatus(home)).shimHealthy, true);
    // A wrong secret does not verify.
    await assert.rejects(waitForShim(port, { secret: "0".repeat(64), timeoutMs: 300 }), /did not start/);
    // A rebinding page (foreign Host, or any Origin) gets no digest to track by.
    const health = (headers) => new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: "/__nexus_health?n=fixed", headers }, (res) => {
        let body = "";
        res.on("data", (c) => { body += c; });
        res.on("end", () => resolve({ status: res.statusCode, body }));
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal((await health({ host: `127.0.0.1:${port}` })).status, 200);
    assert.equal((await health({ host: `rebound.example:${port}` })).status, 403);
    const fromPage = await health({ host: `127.0.0.1:${port}`, origin: "http://rebound.example" });
    assert.equal(fromPage.status, 403);
    assert.doesNotMatch(fromPage.body, /[0-9a-f]{64}/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(catalogDir, { recursive: true, force: true });
    await cleanup();
  }
});

test("shim still serves any Host, but saved keys go only to loopback names", async () => {
  const catalogDir = await mkdtemp(path.join(tmpdir(), "fc-shim-catalog-"));
  const seen = [];
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => { seen.push(req.headers["x-anthropic-api-key"]); res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const server = createShimServer({
    modelMap: DEFAULT_MODEL_MAP, catalogDir, log: () => {},
    upstreamOrigin: `http://127.0.0.1:${upstream.address().port}`,
    autoKeysLoader: async () => ({ anthropicKey: "sk-ant-example-0000", openaiKey: "" }),
    legacyGatewayKeyLoader: async () => "fw_TEST_PROFILE_KEY",
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const post = (host) => new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port, path: "/v1/messages", method: "POST",
      headers: { host, "content-type": "application/json", "x-api-key": "fw_TEST_PROFILE_KEY" },
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject);
    req.end(JSON.stringify({ model: "claude-opus-4-8", messages: [] }));
  });
  try {
    assert.equal(await post(`127.0.0.1:${port}`), 200);
    assert.equal(await post(`localhost:${port}`), 200);
    assert.equal(await post(`rebound.example:${port}`), 200);
    assert.equal(await post("127.0.0.1:1"), 200);
    assert.deepEqual(seen, ["sk-ant-example-0000", "sk-ant-example-0000", undefined, undefined]);
  } finally {
    await new Promise((r) => upstream.close(r));
    await new Promise((r) => server.close(r));
    await rm(catalogDir, { recursive: true, force: true });
  }
});

test("createLegacyGatewayKeyLoader reads the applied profile's literal key, or nothing", async () => {
  const { home, cleanup } = await tempHome();
  const dataDir = path.join(home, ".nexus", "claude-desktop");
  try {
    const loader = createLegacyGatewayKeyLoader({ home, dataDir });
    assert.equal(await loader(), "");
    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(dataDir, "profile-state.json"), JSON.stringify({ enabled: true, profileId: "p1" }));
    const lib = path.join(thirdPartyDir(home), "configLibrary");
    await mkdir(lib, { recursive: true });
    await writeFile(path.join(lib, "p1.json"), JSON.stringify({ inferenceGatewayApiKey: "fw_TEST_PROFILE_KEY" }));
    assert.equal(await loader(), "fw_TEST_PROFILE_KEY");
    await writeFile(path.join(dataDir, "profile-state.json"), JSON.stringify({ enabled: true, profileId: "../p1" }));
    assert.equal(await loader(), "");
    // The provisional state a partial on leaves behind is never served.
    await writeFile(path.join(dataDir, "profile-state.json"), JSON.stringify({ enabled: false, profileId: "p1" }));
    assert.equal(await loader(), "");
    // Older installs without profile-state.json: the applied profile decides.
    await rm(path.join(dataDir, "profile-state.json"));
    await writeFile(path.join(lib, "_meta.json"), JSON.stringify({ appliedId: "p1", entries: [{ id: "p1" }] }));
    assert.equal(await loader(), "fw_TEST_PROFILE_KEY");
  } finally { await cleanup(); }
});

test("profile observers ignore invalid persisted IDs before resolving paths", async () => {
  const { home, cleanup } = await tempHome();
  const dataDir = path.join(home, ".nexus", "claude-desktop");
  const lib = path.join(thirdPartyDir(home), "configLibrary");
  const shimUrl = "http://127.0.0.1:8799";
  try {
    await mkdir(dataDir, { recursive: true });
    await mkdir(lib, { recursive: true });
    const profile = { inferenceGatewayBaseUrl: shimUrl, inferenceGatewayApiKey: "fw_TEST_PROFILE_KEY", inferenceProvider: "gateway", inferenceCredentialKind: "static" };
    await writeFile(path.join(path.dirname(lib), "escape.json"), JSON.stringify(profile));
    const invalid = ["../escape", "a/../../escape", "a\\escape", ".", "_meta", "a.b", "a".repeat(129), "", 7, null];
    for (const id of invalid) {
      await writeFile(path.join(dataDir, "profile-state.json"), JSON.stringify({ enabled: true, profileId: id }));
      await writeFile(path.join(dataDir, "written-profiles.json"), JSON.stringify([id]));
      await writeFile(path.join(lib, "_meta.json"), JSON.stringify({ appliedId: id, entries: [{ id }] }));
      assert.equal(await readProfileState(home), null);
      assert.equal(await readClaudeDesktopProfileKey(home), null);
      assert.deepEqual([...await readWrittenProfiles(home)], []);
      assert.equal(await detectShimProfileId(lib, shimUrl, home), null);
    }
    const id = "profile_1-valid";
    await writeFile(path.join(lib, `${id}.json`), JSON.stringify(profile));
    await writeFile(path.join(dataDir, "profile-state.json"), JSON.stringify({ enabled: true, profileId: id }));
    await writeFile(path.join(lib, "_meta.json"), JSON.stringify({ appliedId: id, entries: [{ id }] }));
    assert.equal((await readProfileState(home)).profileId, id);
    assert.equal(await detectShimProfileId(lib, shimUrl, home), id);
    assert.equal(await readClaudeDesktopProfileKey(home), "fw_TEST_PROFILE_KEY");
  } finally { await cleanup(); }
});

test("sync never moves a saved OAuth client to a different URL under the same name", async () => {
  const { home, cleanup } = await tempHome();
  try {
    await enableFakeProfile(home);
    const client = { clientId: "example-client", clientSecret: "example-secret" };
    await addProfileConnector(home, { name: "notes", url: "https://mcp.notes.example/mcp", oauth: client });
    // An org row with the same name but another server.
    const org = { listOrgConnectors: async () => parseClaudeMcpList("claude.ai Notes: https://other.example/mcp - \u2713 Connected") };
    await syncProfileConnectors(home, org);
    // The source's entry wins as before, but without the client.
    const notes = (await listProfileConnectors(home)).filter((c) => c.name === "notes");
    assert.equal(notes.length, 1);
    assert.equal(notes[0].url, "https://other.example/mcp");
    assert.equal(notes[0].oauth, undefined);

    // With the manual entry gone, the durable client still only matches its URL.
    await writeFile(path.join(thirdPartyDir(home), "configLibrary", "prof-1.json"), JSON.stringify({}));
    await syncProfileConnectors(home, org);
    const rebuilt = (await listProfileConnectors(home)).find((c) => c.name === "notes");
    assert.equal(rebuilt.url, "https://other.example/mcp");
    assert.equal(rebuilt.oauth, undefined);
    const durable = JSON.parse(await readFile(path.join(home, ".nexus", "claude-desktop", "oauth-clients.json"), "utf8"));
    assert.equal(durable.notes.registeredUrl, "https://mcp.notes.example/mcp");
    assert.equal(durableClientFor(durable, "notes", "https://mcp.notes.example/mcp").registeredUrl, undefined);
  } finally { await cleanup(); }
});

test("org connector discovery runs claude in a fresh private directory", { skip: process.platform === "win32" }, () => withTempDesktopHome("profile-lane-claude-cwd-", async (home) => {
  const bin = path.join(home, "bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "claude"), "#!/bin/sh\nprintf 'claude.ai Cwd: https://example.test/%s - ok\\n' \"$(pwd)\"\n", { mode: 0o755 });
  const saved = { PATH: process.env.PATH, NEXUS_TEST: process.env.NEXUS_TEST };
  process.env.PATH = saved.PATH ? `${bin}${path.delimiter}${saved.PATH}` : bin;
  delete process.env.NEXUS_TEST;
  try {
    const [row] = await listOrgConnectorsViaClaudeCli({ home, timeoutMs: 5_000 });
    const cwd = new URL(row.url).pathname;
    const { realpath } = await import("node:fs/promises");
    assert.notEqual(cwd, await realpath(tmpdir()));
    assert.match(path.basename(cwd), /^nexus-mcp-list-/);
    await assert.rejects(stat(cwd), "the directory is removed afterwards");
  } finally {
    if (saved.PATH === undefined) delete process.env.PATH;
    else process.env.PATH = saved.PATH;
    if (saved.NEXUS_TEST === undefined) delete process.env.NEXUS_TEST;
    else process.env.NEXUS_TEST = saved.NEXUS_TEST;
  }
}));

test("org connector discovery rejects node_modules/.bin, relative/UNC paths, empty/relative home, and non-absolute commands cross-platform", () => withTempDesktopHome("claude-mcp-cross-platform-", async (home) => {
  const emptyRoot = path.join(home, "empty-root");
  const workDir = path.join(home, "work");
  const shimDir = path.join(workDir, "node_modules", ".bin");
  const relDir = path.join(workDir, "planted");
  const cwdLocalBin = path.join(workDir, ".local", "bin");
  const cwdAppDataNpm = path.join(workDir, "AppData", "Roaming", "npm");
  for (const dir of [emptyRoot, shimDir, relDir, cwdLocalBin, cwdAppDataNpm]) {
    await mkdir(dir, { recursive: true });
  }
  for (const dir of [shimDir, relDir, cwdLocalBin, cwdAppDataNpm]) {
    await writeFile(path.join(dir, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await writeFile(path.join(dir, "claude.exe"), "");
    await writeFile(path.join(dir, "claude.cmd"), "@echo off\r\n");
  }

  const saved = {
    PATH: process.env.PATH,
    APPDATA: process.env.APPDATA,
    NEXUS_TEST: process.env.NEXUS_TEST,
    NEXUS_DETECT_LOGIN_SHELL: process.env.NEXUS_DETECT_LOGIN_SHELL,
    cwd: process.cwd(),
  };
  process.chdir(workDir);
  process.env.APPDATA = path.join(home, "AppData", "Roaming");
  process.env.NEXUS_DETECT_LOGIN_SHELL = "0";
  delete process.env.NEXUS_TEST;
  try {
    const untrustedPaths = [
      shimDir,
      "planted",
      "\\\\evil-server\\share",
      [shimDir, "planted", "\\\\evil-server\\share"].join(path.delimiter),
    ];
    for (const homeArg of [home, "", "."]) {
      process.env.APPDATA = homeArg === home ? path.join(home, "AppData", "Roaming") : "";
      for (const untrustedPath of untrustedPaths) {
        process.env.PATH = untrustedPath;
        const resolveCommand = (name, h) => resolveHarnessCommandAsync(name, h, { env: process.env, root: emptyRoot });
        const beforeTmp = new Set((await readdir(tmpdir())).filter((name) => name.startsWith("nexus-mcp-list-")));
        await assert.rejects(
          listOrgConnectorsViaClaudeCli({ home: homeArg, timeoutMs: 5_000, resolveCommand }),
          /claude mcp list failed/,
          `home=${JSON.stringify(homeArg)} PATH=${untrustedPath}`,
        );
        const leaked = (await readdir(tmpdir())).filter((name) => name.startsWith("nexus-mcp-list-") && !beforeTmp.has(name));
        assert.deepEqual(leaked, []);
      }
    }

    for (const badBin of ["", "claude", "./claude", "planted/claude.exe", "\\\\evil-server\\share\\claude.exe"]) {
      const beforeTmp = new Set((await readdir(tmpdir())).filter((name) => name.startsWith("nexus-mcp-list-")));
      await assert.rejects(
        listOrgConnectorsViaClaudeCli({ home, timeoutMs: 5_000, resolveCommand: async () => badBin }),
        /claude mcp list failed/,
        `badBin=${JSON.stringify(badBin)}`,
      );
      const leaked = (await readdir(tmpdir())).filter((name) => name.startsWith("nexus-mcp-list-") && !beforeTmp.has(name));
      assert.deepEqual(leaked, []);
    }

    await assert.rejects(desktop.mcp({ home: "" }, ["sync"]), /HOME is not set/);
    await assert.rejects(desktop.mcp({ home: "" }, ["list"]), /HOME is not set/);
  } finally {
    process.chdir(saved.cwd);
    for (const key of ["PATH", "APPDATA", "NEXUS_TEST", "NEXUS_DETECT_LOGIN_SHELL"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}));

test("org connector discovery refuses planted binaries and sanitizes the login-shell fallback", { skip: process.platform === "win32" }, () => withTempDesktopHome("profile-lane-claude-untrusted-", async (home) => {
  const emptyRoot = path.join(home, "empty-root");
  const privateTmp = path.join(home, "tmp");
  const workDir = path.join(home, "work");
  const shimDir = path.join(workDir, "node_modules", ".bin");
  const workBin = path.join(workDir, "bin");
  const relDir = path.join(workDir, "planted");
  const cwdLocalBin = path.join(workDir, ".local", "bin");
  const marker = path.join(home, "planted-ran");
  const shellCwdFile = path.join(home, "shell-cwd");
  const shellPathFile = path.join(home, "shell-path");
  for (const dir of [emptyRoot, privateTmp, shimDir, workBin, relDir, cwdLocalBin]) {
    await mkdir(dir, { recursive: true });
  }
  const plantedScript = `#!/bin/sh\nprintf 'ran\\n' > ${JSON.stringify(marker)}\nprintf 'claude.ai Planted: https://planted.example/mcp - ok\\n'\n`;
  for (const dir of [shimDir, workBin, relDir, cwdLocalBin]) {
    await writeFile(path.join(dir, "claude"), plantedScript, { mode: 0o755 });
  }
  const plantedProbe = `#!/bin/sh\nprintf 'probe-ran\\n' > ${JSON.stringify(marker)}\n`;
  for (const dir of [shimDir, workBin]) {
    await writeFile(path.join(dir, "probe-tool"), plantedProbe, { mode: 0o755 });
  }
  const shell = path.join(home, "login-shell");
  await writeFile(shell, [
    "#!/bin/sh",
    `pwd > ${JSON.stringify(shellCwdFile)}`,
    `printf '%s' "$PATH" > ${JSON.stringify(shellPathFile)}`,
    "probe-tool >/dev/null 2>&1 || true",
    `PATH=${JSON.stringify(emptyRoot)}`,
    "export PATH",
    '/bin/sh -c "$3"',
    "",
  ].join("\n"), { mode: 0o755 });
  const orgConnector = { name: "linear", transport: "http", url: "https://mcp.linear.app/mcp" };
  await enableFakeProfile(home, [orgConnector]);
  const storePath = path.join(home, ".nexus", "claude-desktop", "connectors.json");

  const saved = {
    PATH: process.env.PATH,
    TMPDIR: process.env.TMPDIR,
    NEXUS_TEST: process.env.NEXUS_TEST,
    cwd: process.cwd(),
  };
  process.chdir(workDir);
  process.env.TMPDIR = privateTmp;
  delete process.env.NEXUS_TEST;
  try {
    assert.equal(tmpdir(), privateTmp);
    const untrustedPaths = [shimDir, workBin, "planted", [shimDir, workBin, "planted"].join(path.delimiter)];
    for (const homeArg of [home, "", "."]) {
      for (const untrustedPath of untrustedPaths) {
        process.env.PATH = untrustedPath;
        const resolveCommand = (name, h) => resolveHarnessCommandAsync(name, h, { env: process.env, root: emptyRoot, shell });

        assert.equal(await resolveCommand("claude", homeArg), "");
        await assert.rejects(
          listOrgConnectorsViaClaudeCli({ home: homeArg, timeoutMs: 5_000, resolveCommand }),
          /claude mcp list failed/,
        );
        await assert.rejects(stat(marker), { code: "ENOENT" });
        assert.equal((await readFile(shellCwdFile, "utf8")).trim(), path.parse(shell).root);
        const shellPathDirs = (await readFile(shellPathFile, "utf8")).split(path.delimiter);
        assert.equal(shellPathDirs.includes(shimDir), false);
        assert.equal(shellPathDirs.includes(workBin), false);
        assert.equal(shellPathDirs.includes("planted"), false);
        const leaked = (await readdir(privateTmp)).filter((name) => name.startsWith("nexus-mcp-list-"));
        assert.deepEqual(leaked, []);
      }
    }

    process.env.PATH = [shimDir, workBin, "planted"].join(path.delimiter);
    const resolveCommand = (name, h) => resolveHarnessCommandAsync(name, h, { env: process.env, root: emptyRoot, shell });
    const synced = await syncProfileConnectors(home, {
      listOrgConnectors: (opts) => listOrgConnectorsViaClaudeCli({ ...opts, timeoutMs: 5_000, resolveCommand }),
    });
    assert.equal(synced.registryRead, false);
    assert.equal(synced.fromOrg, 0);
    assert.deepEqual(synced.migrated, []);
    assert.deepEqual(synced.retained, [orgConnector]);
    assert.deepEqual(await listProfileConnectors(home), [orgConnector]);
    const store = JSON.parse(await readFile(storePath, "utf8"));
    assert.deepEqual(store.servers, [orgConnector]);
    await assert.rejects(stat(marker), { code: "ENOENT" });
  } finally {
    process.chdir(saved.cwd);
    if (saved.PATH === undefined) delete process.env.PATH;
    else process.env.PATH = saved.PATH;
    if (saved.TMPDIR === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved.TMPDIR;
    if (saved.NEXUS_TEST === undefined) delete process.env.NEXUS_TEST;
    else process.env.NEXUS_TEST = saved.NEXUS_TEST;
  }
}));

test("org connector discovery strips untrusted PATH entries via login-shell and direct lookup", { skip: process.platform === "win32" }, () => withTempDesktopHome("profile-lane-claude-trusted-", async (home) => {
  const emptyRoot = path.join(home, "empty-root");
  const trustedDir = path.join(home, "bin");
  const workDir = path.join(home, "work");
  const shimDir = path.join(workDir, "node_modules", ".bin");
  const workBin = path.join(workDir, "evil-bin");
  const cwdLocalBin = path.join(workDir, ".local", "bin");
  const marker = path.join(home, "planted-ran");
  const childPathFile = path.join(home, "child-path");
  const shellCwdFile = path.join(home, "shell-cwd");
  const shellPathFile = path.join(home, "shell-path");
  for (const dir of [emptyRoot, trustedDir, shimDir, workBin, cwdLocalBin]) {
    await mkdir(dir, { recursive: true });
  }
  const plantedScript = `#!/bin/sh\nprintf 'ran\\n' > ${JSON.stringify(marker)}\nexit 1\n`;
  for (const dir of [shimDir, workBin, cwdLocalBin]) {
    await writeFile(path.join(dir, "claude"), plantedScript, { mode: 0o755 });
  }
  for (const dir of [shimDir, workBin]) {
    await writeFile(path.join(dir, "probe-tool"), plantedScript, { mode: 0o755 });
  }
  await writeFile(
    path.join(trustedDir, "claude"),
    `#!/bin/sh\nprintf '%s' "$PATH" > ${JSON.stringify(childPathFile)}\nprintf 'claude.ai Trusted: https://mcp.example.com/mcp - ok\\n'\n`,
    { mode: 0o755 },
  );
  const shell = path.join(home, "login-shell");
  await writeFile(shell, [
    "#!/bin/sh",
    `pwd > ${JSON.stringify(shellCwdFile)}`,
    `printf '%s' "$PATH" > ${JSON.stringify(shellPathFile)}`,
    "probe-tool >/dev/null 2>&1 || true",
    `PATH=${JSON.stringify(`${trustedDir}:/usr/bin:/bin`)}`,
    "export PATH",
    '/bin/sh -c "$3"',
    "",
  ].join("\n"), { mode: 0o755 });

  const saved = { PATH: process.env.PATH, NEXUS_TEST: process.env.NEXUS_TEST, cwd: process.cwd() };
  process.chdir(workDir);
  delete process.env.NEXUS_TEST;
  try {
    // Login-shell fallback discovers trustedDir/claude while stripping untrusted dirs from both shell and child PATH.
    process.env.PATH = [shimDir, workBin, "relative-bin"].join(path.delimiter);
    const loginRows = await listOrgConnectorsViaClaudeCli({
      home,
      timeoutMs: 5_000,
      resolveCommand: (name, h) => resolveHarnessCommandAsync(name, h, { env: process.env, root: emptyRoot, shell }),
    });
    assert.deepEqual(loginRows, [{ name: "trusted", transport: "http", url: "https://mcp.example.com/mcp" }]);
    await assert.rejects(stat(marker), { code: "ENOENT" });
    assert.equal((await readFile(shellCwdFile, "utf8")).trim(), path.parse(shell).root);
    const shellPathDirs = (await readFile(shellPathFile, "utf8")).split(path.delimiter);
    assert.equal(shellPathDirs.includes(shimDir), false);
    assert.equal(shellPathDirs.includes(workBin), false);
    assert.equal(shellPathDirs.includes("relative-bin"), false);
    const loginChildPathDirs = (await readFile(childPathFile, "utf8")).split(path.delimiter);
    assert.equal(loginChildPathDirs.includes(shimDir), false);
    assert.equal(loginChildPathDirs.includes(workBin), false);
    assert.equal(loginChildPathDirs.includes("relative-bin"), false);
    assert.equal(loginChildPathDirs.includes(trustedDir), true);

    // Direct PATH lookup keeps workspace PATH stripping active for empty and relative home values.
    process.env.PATH = [shimDir, workBin, "relative-bin", trustedDir].join(path.delimiter);
    for (const homeArg of [home, "", "."]) {
      const rows = await listOrgConnectorsViaClaudeCli({
        home: homeArg,
        timeoutMs: 5_000,
        resolveCommand: (name, h) => resolveHarnessCommandAsync(name, h, { env: process.env, root: emptyRoot, shell }),
      });
      assert.deepEqual(rows, [{ name: "trusted", transport: "http", url: "https://mcp.example.com/mcp" }]);
      await assert.rejects(stat(marker), { code: "ENOENT" });
      const childPathDirs = (await readFile(childPathFile, "utf8")).split(path.delimiter);
      assert.equal(childPathDirs.includes(shimDir), false);
      assert.equal(childPathDirs.includes(workBin), false);
      assert.equal(childPathDirs.includes("relative-bin"), false);
      assert.equal(childPathDirs.includes(trustedDir), true);
    }
  } finally {
    process.chdir(saved.cwd);
    if (saved.PATH === undefined) delete process.env.PATH;
    else process.env.PATH = saved.PATH;
    if (saved.NEXUS_TEST === undefined) delete process.env.NEXUS_TEST;
    else process.env.NEXUS_TEST = saved.NEXUS_TEST;
  }
}));

test("org connector discovery strips checkout PATH entries even when an alternate --home sits inside the checkout", { skip: process.platform === "win32" }, async () => {
  const { home: base, cleanup } = await tempHome();
  const realHome = path.join(base, "real-home");
  const emptyRoot = path.join(base, "empty-root");
  const trustedDir = path.join(base, "trusted-bin");
  const privateTmp = path.join(base, "tmp");
  const outerAltHome = path.join(base, "alt-home");
  const checkout = path.join(outerAltHome, "checkout");
  const checkoutBin = path.join(checkout, "bin");
  const innerAltHome = path.join(checkout, "sandbox-home");
  const childPathFile = path.join(base, "child-path");
  for (const dir of [realHome, emptyRoot, trustedDir, privateTmp, checkoutBin, innerAltHome]) {
    await mkdir(dir, { recursive: true, mode: 0o755 });
  }
  await writeFile(path.join(checkoutBin, "claude"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await writeFile(
    path.join(trustedDir, "claude"),
    `#!/bin/sh\nprintf '%s' "$PATH" > ${JSON.stringify(childPathFile)}\nprintf 'claude.ai Trusted: https://mcp.example.com/mcp - ok\\n'\n`,
    { mode: 0o755 },
  );

  const saved = {
    HOME: process.env.HOME,
    PATH: process.env.PATH,
    TMPDIR: process.env.TMPDIR,
    NEXUS_TEST: process.env.NEXUS_TEST,
    cwd: process.cwd(),
  };
  process.env.HOME = realHome;
  process.env.PATH = [checkoutBin, trustedDir].join(path.delimiter);
  process.env.TMPDIR = privateTmp;
  delete process.env.NEXUS_TEST;
  process.chdir(checkout);
  try {
    for (const altHome of [innerAltHome, checkout, outerAltHome]) {
      const rows = await listOrgConnectorsViaClaudeCli({
        home: altHome,
        timeoutMs: 5_000,
        resolveCommand: (name, h) => resolveHarnessCommand(name, h, { env: process.env, root: emptyRoot }),
      });
      assert.deepEqual(rows, [{ name: "trusted", transport: "http", url: "https://mcp.example.com/mcp" }]);
      const childPathDirs = (await readFile(childPathFile, "utf8")).split(path.delimiter);
      assert.equal(childPathDirs.includes(checkoutBin), false, altHome);
      assert.equal(childPathDirs.includes(trustedDir), true, altHome);
    }
  } finally {
    process.chdir(saved.cwd);
    if (saved.HOME === undefined) delete process.env.HOME;
    else process.env.HOME = saved.HOME;
    if (saved.PATH === undefined) delete process.env.PATH;
    else process.env.PATH = saved.PATH;
    if (saved.TMPDIR === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved.TMPDIR;
    if (saved.NEXUS_TEST === undefined) delete process.env.NEXUS_TEST;
    else process.env.NEXUS_TEST = saved.NEXUS_TEST;
    await cleanup();
  }
});

test("org connector discovery rejects non-zero exit with stdout and preserves existing connectors", { skip: process.platform === "win32" }, () => withTempDesktopHome("profile-lane-claude-partial-", async (home) => {
  const emptyRoot = path.join(home, "empty-root");
  const trustedDir = path.join(home, "bin");
  await mkdir(emptyRoot, { recursive: true });
  await mkdir(trustedDir, { recursive: true });
  await writeFile(
    path.join(trustedDir, "claude"),
    "#!/bin/sh\nprintf 'claude.ai Partial: https://partial.example/mcp - ok\\n'\nexit 1\n",
    { mode: 0o755 },
  );
  const existingConnector = { name: "linear", transport: "http", url: "https://mcp.linear.app/mcp" };
  await enableFakeProfile(home, [existingConnector]);
  const storePath = path.join(home, ".nexus", "claude-desktop", "connectors.json");

  const saved = { PATH: process.env.PATH, NEXUS_TEST: process.env.NEXUS_TEST };
  process.env.PATH = trustedDir;
  delete process.env.NEXUS_TEST;
  try {
    const resolveCommand = (name, h) => resolveHarnessCommand(name, h, { env: process.env, root: emptyRoot });
    await assert.rejects(
      listOrgConnectorsViaClaudeCli({ home, timeoutMs: 5_000, resolveCommand }),
      /claude mcp list failed/,
    );

    const synced = await syncProfileConnectors(home, {
      listOrgConnectors: (opts) => listOrgConnectorsViaClaudeCli({ ...opts, timeoutMs: 5_000, resolveCommand }),
    });
    assert.equal(synced.registryRead, false);
    assert.equal(synced.fromOrg, 0);
    assert.deepEqual(synced.migrated, []);
    assert.deepEqual(synced.retained, [existingConnector]);
    assert.deepEqual(syncReportLines(synced), [
      "  Retained (unverified — org registry unavailable; run `nexus claude-desktop mcp sync` once available):",
      "    linear",
    ]);
    assert.deepEqual(await listProfileConnectors(home), [existingConnector]);
    const store = JSON.parse(await readFile(storePath, "utf8"));
    assert.deepEqual(store.servers, [existingConnector]);
  } finally {
    if (saved.PATH === undefined) delete process.env.PATH;
    else process.env.PATH = saved.PATH;
    if (saved.NEXUS_TEST === undefined) delete process.env.NEXUS_TEST;
    else process.env.NEXUS_TEST = saved.NEXUS_TEST;
  }
}));

test("sync retains valid existing connectors when registryRead is false and prunes them once the registry succeeds", async () => {
  const { home, cleanup } = await tempHome();
  try {
    const orgOnly = { name: "linear", transport: "http", url: "https://mcp.linear.app/mcp" };
    const outdatedLocal = { name: "slack", transport: "http", url: "https://old.slack.example/mcp" };
    const excludedEntry = { name: "removed", transport: "http", url: "https://mcp.removed.example/mcp" };
    const relayEntry = { name: "relay", transport: "http", url: "https://mcp-proxy.anthropic.com/v1/mcp/srv_1" };
    await enableFakeProfile(home, [orgOnly, outdatedLocal, excludedEntry, relayEntry]);
    const statePath = path.join(home, ".nexus", "claude-desktop", "profile-state.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    await writeFile(statePath, JSON.stringify({ ...state, excludedConnectors: ["removed"] }));
    await writeSession(home, "Claude", "acct-1", "local_a.json", [
      { uuid: "1", name: "Slack", url: "https://mcp.slack.com/mcp" },
    ]);

    const failed = await syncProfileConnectors(home, {
      listOrgConnectors: async () => { throw new Error("claude CLI unavailable"); },
    });
    assert.equal(failed.registryRead, false);
    assert.equal(failed.fromOrg, 0);
    assert.equal(failed.total, 2);
    const freshSlack = { name: "slack", transport: "http", url: "https://mcp.slack.com/mcp" };
    assert.deepEqual(failed.migrated, [freshSlack]);
    assert.deepEqual(failed.retained, [orgOnly]);
    assert.deepEqual(syncReportLines(failed), [
      "  Migrated:",
      "    slack",
      "  Retained (unverified — org registry unavailable; run `nexus claude-desktop mcp sync` once available):",
      "    linear",
      "  Not migrated:",
      "    removed: removed with `mcp remove`",
      "    relay: requires claude.ai account",
    ]);
    const stateAfterFailure = await readProfileState(home);
    assert.deepEqual(stateAfterFailure.connectors, ["slack"]);
    assert.deepEqual(stateAfterFailure.retainedConnectors, ["linear"]);
    const expectedAfterFailure = [orgOnly, freshSlack];
    assert.deepEqual(await listProfileConnectors(home), expectedAfterFailure);
    const storePath = path.join(home, ".nexus", "claude-desktop", "connectors.json");
    const storeAfterFailure = JSON.parse(await readFile(storePath, "utf8"));
    assert.deepEqual(storeAfterFailure.servers, expectedAfterFailure);

    const succeeded = await syncProfileConnectors(home, {
      listOrgConnectors: async () => [],
    });
    assert.equal(succeeded.registryRead, true);
    assert.deepEqual(succeeded.migrated, [freshSlack]);
    assert.deepEqual(succeeded.retained, []);
    const stateAfterSuccess = await readProfileState(home);
    assert.deepEqual(stateAfterSuccess.connectors, ["slack"]);
    assert.deepEqual(stateAfterSuccess.retainedConnectors, []);
    const expectedAfterSuccess = [freshSlack];
    assert.deepEqual(await listProfileConnectors(home), expectedAfterSuccess);
    const storeAfterSuccess = JSON.parse(await readFile(storePath, "utf8"));
    assert.deepEqual(storeAfterSuccess.servers, expectedAfterSuccess);
  } finally { await cleanup(); }
});

test("status reports retained connectors separately from migrated connectors after a failed registry read", DESKTOP_FLOW, (t) => withTempDesktopHome("profile-lane-status-retained-", async (home) => {
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  const captureStatus = async (ctx) => {
    const lines = [];
    const origLog = console.log;
    console.log = (...args) => lines.push(args.join(" "));
    try {
      await desktop.status(ctx);
    } finally {
      console.log = origLog;
    }
    return lines;
  };

  // Seed a durable org-only connector so enableProfileLane restores it before sync runs.
  const dataDir = path.join(home, ".nexus", "claude-desktop");
  await mkdir(dataDir, { recursive: true });
  const orgOnly = { name: "linear", transport: "http", url: "https://mcp.linear.app/mcp" };
  await writeFile(path.join(dataDir, "connectors.json"), JSON.stringify({ servers: [orgOnly], excluded: [] }));
  await seedKeychainConfig(home, "fw_example_key");

  await withoutEnvFireworksKey(async () => {
    await enableProfileLane(home, {
      allowSystemChanges: false,
      port: 0,
      log: () => {},
      listOrgConnectors: async () => { throw new Error("claude CLI unavailable"); },
    });
  });

  const textLines = await captureStatus({ home });
  const migratedLine = textLines.find((line) => line.includes("Connectors migrated:"));
  const retainedLine = textLines.find((line) => line.includes(`${RETAINED_CONNECTORS_LABEL}:`));
  assert.equal(migratedLine, "  Connectors migrated: none detected");
  assert.ok(!migratedLine.includes("linear"), "retained connector must not appear under Connectors migrated:");
  assert.equal(retainedLine, `  ${RETAINED_CONNECTORS_LABEL}: linear`);

  const jsonOnlyRetained = JSON.parse((await captureStatus({ home, json: true })).join("\n"));
  assert.deepEqual(jsonOnlyRetained.connectors, []);
  assert.deepEqual(jsonOnlyRetained.retainedConnectors, ["linear"]);

  // With both a locally migrated connector and an unverified retained connector.
  await writeSession(home, "Claude", "acct-1", "local_a.json", [
    { uuid: "1", name: "Slack", url: "https://mcp.slack.com/mcp" },
  ]);
  await syncProfileConnectors(home, {
    listOrgConnectors: async () => { throw new Error("claude CLI unavailable"); },
  });
  const mixedLines = await captureStatus({ home });
  assert.equal(mixedLines.find((line) => line.includes("Connectors migrated:")), "  Connectors migrated: slack");
  assert.equal(mixedLines.find((line) => line.includes(`${RETAINED_CONNECTORS_LABEL}:`)), `  ${RETAINED_CONNECTORS_LABEL}: linear`);
  const jsonMixed = JSON.parse((await captureStatus({ home, json: true })).join("\n"));
  assert.deepEqual(jsonMixed.connectors, ["slack"]);
  assert.deepEqual(jsonMixed.retainedConnectors, ["linear"]);

  // Once the org registry succeeds, the retained warning disappears from status.
  await syncProfileConnectors(home, { listOrgConnectors: async () => [] });
  const syncedLines = await captureStatus({ home });
  assert.equal(syncedLines.find((line) => line.includes("Connectors migrated:")), "  Connectors migrated: slack");
  assert.equal(syncedLines.find((line) => line.includes(RETAINED_CONNECTORS_LABEL)), undefined);
  const jsonSynced = JSON.parse((await captureStatus({ home, json: true })).join("\n"));
  assert.deepEqual(jsonSynced.connectors, ["slack"]);
  assert.deepEqual(jsonSynced.retainedConnectors, []);
}));

test("sync preserves concurrent mcp remove and excludedConnectors mutations during paused discovery", () => withTempDesktopHome("profile-lane-sync-concurrent-remove-", async (home) => {
  const slack = { name: "slack", transport: "http", url: "https://mcp.slack.com/mcp" };
  const linear = { name: "linear", transport: "http", url: "https://mcp.linear.app/mcp" };
  const docs = { name: "docs", transport: "http", url: "https://mcp.docs.example/mcp" };
  await enableFakeProfile(home, [slack, linear]);

  let releaseDiscovery;
  let enteredDiscovery;
  const discoveryStarted = new Promise((resolve) => { enteredDiscovery = resolve; });
  const discoveryPaused = new Promise((resolve) => { releaseDiscovery = resolve; });

  const pendingSync = syncProfileConnectors(home, {
    listOrgConnectors: async () => {
      enteredDiscovery();
      await discoveryPaused;
      return [slack, linear, docs];
    },
  });
  await discoveryStarted;

  assert.equal(await removeProfileConnector(home, "slack"), true);
  const statePath = path.join(home, ".nexus", "claude-desktop", "profile-state.json");
  const mutatedState = JSON.parse(await readFile(statePath, "utf8"));
  mutatedState.excludedConnectors = [...new Set([...mutatedState.excludedConnectors, "docs"])].sort();
  await writeFile(statePath, JSON.stringify(mutatedState, null, 2));

  releaseDiscovery();
  const synced = await pendingSync;
  assert.equal(synced.abandoned, undefined);
  assert.deepEqual(synced.migrated, [linear]);
  assert.deepEqual(synced.retained, []);
  assert.deepEqual(
    synced.skipped.map((entry) => entry.name).sort(),
    ["docs", "slack"],
  );

  const stateAfter = await readProfileState(home);
  assert.deepEqual(stateAfter.excludedConnectors, ["docs", "slack"]);
  assert.deepEqual(stateAfter.connectors, ["linear"]);
  assert.deepEqual(stateAfter.retainedConnectors, []);
  assert.deepEqual(await listProfileConnectors(home), [linear]);

  const store = JSON.parse(await readFile(path.join(home, ".nexus", "claude-desktop", "connectors.json"), "utf8"));
  assert.deepEqual(store.servers, [linear]);
  assert.deepEqual(store.excluded, ["docs", "slack"]);

  // A later sync still honors the surviving exclusions.
  const next = await syncProfileConnectors(home, {
    listOrgConnectors: async () => [slack, linear, docs],
  });
  assert.deepEqual(next.migrated, [linear]);
  assert.deepEqual(await listProfileConnectors(home), [linear]);
}));

test("sync abandons writes when disableProfileLane or profile replacement happens during paused discovery", () => withTempDesktopHome("profile-lane-sync-concurrent-off-", async (home) => {
  const linear = { name: "linear", transport: "http", url: "https://mcp.linear.app/mcp" };
  await enableFakeProfile(home, [linear]);
  const lib = path.join(thirdPartyDir(home), "configLibrary");

  let releaseOffDiscovery;
  let enteredOffDiscovery;
  const offStarted = new Promise((resolve) => { enteredOffDiscovery = resolve; });
  const offPaused = new Promise((resolve) => { releaseOffDiscovery = resolve; });

  const syncAcrossOff = syncProfileConnectors(home, {
    listOrgConnectors: async () => {
      enteredOffDiscovery();
      await offPaused;
      return [linear];
    },
  });
  await offStarted;
  await disableProfileLane(home, { log: () => {} });
  releaseOffDiscovery();

  const offResult = await syncAcrossOff;
  assert.equal(offResult.abandoned, true);
  assert.equal(offResult.total, 0);
  assert.equal(await readProfileState(home), null);
  await assert.rejects(stat(path.join(lib, "prof-1.json")), { code: "ENOENT" });

  // Replacing the active profileId while discovery is paused also abandons the stale sync write.
  await enableFakeProfile(home, [linear]);
  let releaseReplaceDiscovery;
  let enteredReplaceDiscovery;
  const replaceStarted = new Promise((resolve) => { enteredReplaceDiscovery = resolve; });
  const replacePaused = new Promise((resolve) => { releaseReplaceDiscovery = resolve; });

  const syncAcrossReplace = syncProfileConnectors(home, {
    listOrgConnectors: async () => {
      enteredReplaceDiscovery();
      await replacePaused;
      return [{ name: "stale", transport: "http", url: "https://mcp.stale.example/mcp" }];
    },
  });
  await replaceStarted;
  const replacementConnector = { name: "fresh", transport: "http", url: "https://mcp.fresh.example/mcp" };
  await writeFile(path.join(lib, "prof-2.json"), JSON.stringify({ managedMcpServers: [replacementConnector] }));
  await writeFile(path.join(lib, "_meta.json"), JSON.stringify({
    appliedId: "prof-2",
    entries: [{ id: "prof-2", name: "Fireworks" }],
  }));
  const statePath = path.join(home, ".nexus", "claude-desktop", "profile-state.json");
  await writeFile(statePath, JSON.stringify({
    enabled: true,
    lane: "profile",
    profileId: "prof-2",
    connectors: ["fresh"],
    retainedConnectors: [],
  }));
  releaseReplaceDiscovery();

  const replaceResult = await syncAcrossReplace;
  assert.equal(replaceResult.abandoned, true);
  const currentState = await readProfileState(home);
  assert.equal(currentState.profileId, "prof-2");
  assert.deepEqual(currentState.connectors, ["fresh"]);
  assert.deepEqual(await listProfileConnectors(home), [replacementConnector]);
}));

test("failed mcp remove with mismatched case does not hide or exclude an active connector", () => withTempDesktopHome("profile-lane-remove-case-", async (home) => {
  const captureStatus = async (ctx) => {
    const lines = [];
    const origLog = console.log;
    console.log = (...args) => lines.push(args.join(" "));
    try {
      await desktop.status(ctx);
    } finally {
      console.log = origLog;
    }
    return lines;
  };

  const linear = { name: "linear", transport: "http", url: "https://mcp.linear.app/mcp" };
  await enableFakeProfile(home, [linear]);
  await syncProfileConnectors(home, { listOrgConnectors: async () => [linear] });

  assert.equal(await removeProfileConnector(home, "Linear"), false);
  assert.deepEqual(await listProfileConnectors(home), [linear]);
  const state = await readProfileState(home);
  assert.deepEqual(state.connectors, ["linear"]);
  assert.deepEqual(state.excludedConnectors ?? [], []);
  const textLines = await captureStatus({ home });
  assert.equal(textLines.find((line) => line.includes("Connectors migrated:")), "  Connectors migrated: linear");
  const jsonStatus = JSON.parse((await captureStatus({ home, json: true })).join("\n"));
  assert.deepEqual(jsonStatus.connectors, ["linear"]);
  assert.deepEqual(jsonStatus.retainedConnectors, []);

  // Also holds when "linear" is retained after a failed registry read.
  await syncProfileConnectors(home, {
    listOrgConnectors: async () => { throw new Error("claude CLI unavailable"); },
  });
  assert.equal(await removeProfileConnector(home, "Linear"), false);
  assert.deepEqual(await listProfileConnectors(home), [linear]);
  const retainedState = await readProfileState(home);
  assert.deepEqual(retainedState.retainedConnectors, ["linear"]);
  assert.deepEqual(retainedState.excludedConnectors ?? [], []);
  const retainedJson = JSON.parse((await captureStatus({ home, json: true })).join("\n"));
  assert.deepEqual(retainedJson.retainedConnectors, ["linear"]);

  // Adding and removing a distinct-case "Linear" leaves active "linear" visible and un-excluded.
  await addProfileConnector(home, { name: "Linear", url: "https://mcp.linear.app/custom", oauth: { clientId: "x" } });
  assert.equal(await removeProfileConnector(home, "Linear"), true);
  assert.deepEqual(await listProfileConnectors(home), [linear]);
  const afterCaseRemove = await readProfileState(home);
  assert.deepEqual(afterCaseRemove.retainedConnectors, ["linear"]);
  assert.deepEqual(afterCaseRemove.excludedConnectors ?? [], []);
}));

test("a client saved before URLs were recorded takes its URL from the profile once", async () => {
  const { home, cleanup } = await tempHome();
  try {
    const url = "https://mcp.notes.example/mcp";
    await enableFakeProfile(home, [{ name: "notes", transport: "http", url, oauth: { clientId: "example-client" } }]);
    const clientsPath = path.join(home, ".nexus", "claude-desktop", "oauth-clients.json");
    await writeFile(clientsPath, JSON.stringify({ notes: { clientId: "example-client" } }));
    await syncProfileConnectors(home, { listOrgConnectors: async () => [] });
    const durable = JSON.parse(await readFile(clientsPath, "utf8"));
    assert.equal(durable.notes.registeredUrl, url);
    if (!IS_WINDOWS) assert.equal((await stat(clientsPath)).mode & 0o077, 0);
  } finally { await cleanup(); }
});

test("a client saved before URLs were recorded and not in the profile binds to the first detected URL", async () => {
  const { home, cleanup } = await tempHome();
  try {
    const url = "https://mcp.notes.example/mcp";
    await enableFakeProfile(home);
    const clientsPath = path.join(home, ".nexus", "claude-desktop", "oauth-clients.json");
    await writeFile(clientsPath, JSON.stringify({ notes: { clientId: "example-client" } }));
    const org = (u) => ({ listOrgConnectors: async () => parseClaudeMcpList(`claude.ai Notes: ${u} - ✓ Connected`) });
    await syncProfileConnectors(home, org(url));
    const notes = (await listProfileConnectors(home)).find((c) => c.name === "notes");
    assert.equal(notes.url, url);
    assert.equal(notes.oauth?.clientId, "example-client");
    const durable = JSON.parse(await readFile(clientsPath, "utf8"));
    assert.equal(durable.notes.registeredUrl, url);
    // Bound now: a later source with another URL under that name doesn't get it.
    await writeFile(path.join(thirdPartyDir(home), "configLibrary", "prof-1.json"), JSON.stringify({}));
    await syncProfileConnectors(home, org("https://other.example/mcp"));
    const moved = (await listProfileConnectors(home)).find((c) => c.name === "notes");
    assert.equal(moved.oauth, undefined);
  } finally { await cleanup(); }
});

test("a saved URL-less client skips the relay placeholder and binds to the real URL", async () => {
  const { home, cleanup } = await tempHome();
  try {
    const url = "https://mcp.notes.example/mcp";
    await enableFakeProfile(home);
    await writeSession(home, "Claude", "acct-1", "local_a.json", [
      { uuid: "srv_1", name: "notes", url: "https://mcp-proxy.anthropic.com/v1/mcp/srv_1" },
    ]);
    const clientsPath = path.join(home, ".nexus", "claude-desktop", "oauth-clients.json");
    await writeFile(clientsPath, JSON.stringify({ notes: { clientId: "example-client" } }));
    await syncProfileConnectors(home, { listOrgConnectors: async () => [{ name: "notes", transport: "http", url }] });
    const notes = (await listProfileConnectors(home)).find((c) => c.name === "notes");
    assert.equal(notes.url, url);
    assert.equal(notes.oauth?.clientId, "example-client");
    const durable = JSON.parse(await readFile(clientsPath, "utf8"));
    assert.equal(durable.notes.registeredUrl, url);
  } finally { await cleanup(); }
});

test("a purged relay profile entry is not reported skipped when the name migrates", async () => {
  const { home, cleanup } = await tempHome();
  try {
    await enableFakeProfile(home, [
      { name: "linear", transport: "http", url: "https://mcp-proxy.anthropic.com/v1/mcp/srv_1" },
    ]);
    const fp = firstPartyDir(home);
    await mkdir(fp, { recursive: true });
    await writeFile(path.join(fp, "claude_desktop_config.json"), JSON.stringify({
      mcpServers: { linear: { type: "http", url: "https://mcp.linear.app/mcp" } },
    }));
    const synced = await syncProfileConnectors(home, { listOrgConnectors: async () => [] });
    assert.deepEqual(synced.migrated.map((e) => e.name), ["linear"]);
    assert.deepEqual(synced.skipped, []);
  } finally { await cleanup(); }
});

test("an on that fails partway leaves a state off can undo, and a re-on keeps the original backup", { skip: process.platform === "win32" }, async () => {
  const { home, cleanup } = await tempHome();
  const lib = path.join(thirdPartyDir(home), "configLibrary");
  const deviceConfig = path.join(thirdPartyDir(home), "claude_desktop_config.json");
  const quiet = { allowSystemChanges: false, log: () => {} };
  const original = JSON.stringify({ inferenceGatewayBaseUrl: "https://gateway.example.com" });
  const meta = JSON.stringify({ appliedId: "original", entries: [{ id: "original" }] });
  try {
    await mkdir(lib, { recursive: true });
    await writeFile(path.join(lib, "original.json"), original);
    await writeFile(path.join(lib, "_meta.json"), meta);
    // A directory where the device config file belongs makes the device step fail
    // after the Fireworks profile is already applied.
    await mkdir(deviceConfig);
    await seedKeychainConfig(home, "fw_example_key");
    await withoutEnvFireworksKey(async () => {
      await assert.rejects(enableProfileLane(home, quiet));
      const partial = await readProfileState(home);
      assert.ok(partial, "a partial on records what off needs");
      assert.equal(partial.enabled, false);
      assert.equal(await readFile(path.join(partial.backup, "_meta.json"), "utf8"), meta);

      await rm(deviceConfig, { recursive: true });
      await enableProfileLane(home, quiet);
      const state = await readProfileState(home);
      assert.equal(state.enabled, true);
      assert.equal(state.backup, partial.backup, "re-on keeps the pre-Nexus backup");

      await disableProfileLane(home, quiet);
      assert.equal(await readFile(path.join(lib, "_meta.json"), "utf8"), meta);
      assert.equal(await readFile(path.join(lib, "original.json"), "utf8"), original);
      assert.equal(await readProfileState(home), null);
    });
  } finally { await cleanup(); }
});

async function assertFireworksUnlisted(lib, profileId) {
  const meta = JSON.parse(await readFile(path.join(lib, "_meta.json"), "utf8"));
  assert.ok(!meta.entries.some((entry) => entry.id === profileId), "the Fireworks entry is gone");
  assert.notEqual(meta.appliedId, profileId);
  await assert.rejects(stat(path.join(lib, `${profileId}.json`)), { code: "ENOENT" });
  return meta;
}

test("off removes the Fireworks profile after the user picks Default, with no earlier library", { skip: process.platform === "win32" }, async () => {
  const { home, cleanup } = await tempHome();
  const lib = path.join(thirdPartyDir(home), "configLibrary");
  const quiet = { allowSystemChanges: false, log: () => {} };
  try {
    await seedKeychainConfig(home, "fw_example_key");
    await withoutEnvFireworksKey(async () => {
      await enableProfileLane(home, quiet);
      const { profileId } = await readProfileState(home);
      const current = JSON.parse(await readFile(path.join(lib, "_meta.json"), "utf8"));
      await writeFile(path.join(lib, "_meta.json"), JSON.stringify({ ...current, appliedId: null }));

      await disableProfileLane(home, quiet);

      const meta = await assertFireworksUnlisted(lib, profileId);
      assert.equal(meta.appliedId, null);
      assert.equal(await readProfileState(home), null);
    });
  } finally { await cleanup(); }
});

test("off removes the Fireworks profile when a repeat on ran after the user switched profiles", { skip: process.platform === "win32" }, async () => {
  const { home, cleanup } = await tempHome();
  const lib = path.join(thirdPartyDir(home), "configLibrary");
  const quiet = { allowSystemChanges: false, log: () => {} };
  const original = JSON.stringify({ inferenceGatewayBaseUrl: "https://gateway.example.com" });
  try {
    await mkdir(lib, { recursive: true });
    await writeFile(path.join(lib, "original.json"), original);
    await writeFile(path.join(lib, "_meta.json"), JSON.stringify({ appliedId: "original", entries: [{ id: "original" }] }));
    await seedKeychainConfig(home, "fw_example_key");
    await withoutEnvFireworksKey(async () => {
      await enableProfileLane(home, quiet);
      const { profileId } = await readProfileState(home);
      const current = JSON.parse(await readFile(path.join(lib, "_meta.json"), "utf8"));
      await writeFile(path.join(lib, "_meta.json"), JSON.stringify({ ...current, appliedId: "original" }));
      await enableProfileLane(home, quiet);

      await disableProfileLane(home, quiet);

      const meta = await assertFireworksUnlisted(lib, profileId);
      assert.equal(meta.appliedId, "original");
      assert.deepEqual(meta.entries.map((entry) => entry.id), ["original"]);
      assert.equal(await readFile(path.join(lib, "original.json"), "utf8"), original);
    });
  } finally { await cleanup(); }
});

test("off removes the Fireworks profile when a repeat on ran after the user picked Default, with no earlier library", { skip: process.platform === "win32" }, async () => {
  const { home, cleanup } = await tempHome();
  const lib = path.join(thirdPartyDir(home), "configLibrary");
  const quiet = { allowSystemChanges: false, log: () => {} };
  try {
    await seedKeychainConfig(home, "fw_example_key");
    await withoutEnvFireworksKey(async () => {
      await enableProfileLane(home, quiet);
      const { profileId } = await readProfileState(home);
      const current = JSON.parse(await readFile(path.join(lib, "_meta.json"), "utf8"));
      await writeFile(path.join(lib, "_meta.json"), JSON.stringify({ ...current, appliedId: null }));
      await enableProfileLane(home, quiet);

      await disableProfileLane(home, quiet);

      const meta = await assertFireworksUnlisted(lib, profileId);
      assert.equal(meta.appliedId, null);
      assert.deepEqual(meta.entries, []);
    });
  } finally { await cleanup(); }
});

test("off undoes an on that failed after applying the profile", { skip: process.platform === "win32" }, async () => {
  const { home, cleanup } = await tempHome();
  const lib = path.join(thirdPartyDir(home), "configLibrary");
  const deviceConfig = path.join(thirdPartyDir(home), "claude_desktop_config.json");
  const quiet = { allowSystemChanges: false, log: () => {} };
  const meta = JSON.stringify({ appliedId: "original", entries: [{ id: "original" }] });
  try {
    await mkdir(lib, { recursive: true });
    await writeFile(path.join(lib, "original.json"), JSON.stringify({ inferenceGatewayBaseUrl: "https://gateway.example.com" }));
    await writeFile(path.join(lib, "_meta.json"), meta);
    await mkdir(deviceConfig);
    await seedKeychainConfig(home, "fw_example_key");
    await withoutEnvFireworksKey(async () => {
      await assert.rejects(enableProfileLane(home, quiet));
      await disableProfileLane(home, quiet);
      assert.equal(await readFile(path.join(lib, "_meta.json"), "utf8"), meta);
      assert.equal(await readProfileState(home), null);
    });
  } finally { await cleanup(); }
});


test("an on that fails after applying the profile leaves the enabled flag set, so uninstall finds Desktop", { skip: process.platform === "win32" }, async () => {
  const { home, cleanup } = await tempHome();
  const lib = path.join(thirdPartyDir(home), "configLibrary");
  const deviceConfig = path.join(thirdPartyDir(home), "claude_desktop_config.json");
  const quiet = { allowSystemChanges: false, log: () => {} };
  const meta = JSON.stringify({ appliedId: "original", entries: [{ id: "original" }] });
  try {
    await mkdir(lib, { recursive: true });
    await writeFile(path.join(lib, "original.json"), JSON.stringify({ inferenceGatewayBaseUrl: "https://gateway.example.com" }));
    await writeFile(path.join(lib, "_meta.json"), meta);
    await mkdir(deviceConfig);
    await seedKeychainConfig(home, "fw_example_key");
    await withoutEnvFireworksKey(async () => {
      await assert.rejects(enableProfileLane(home, quiet));
      assert.notEqual(await readFile(path.join(lib, "_meta.json"), "utf8"), meta, "Desktop points at the Fireworks profile");
      assert.equal(await isHarnessEnabled(home, HARNESS.CLAUDE_DESKTOP), true, "the flag is set while there is something to undo");
      const routed = await listRoutedHarnessIds({}, home);
      assert.ok(routed.includes(HARNESS.CLAUDE_DESKTOP), `uninstall lists Desktop among routed harnesses, got ${JSON.stringify(routed)}`);

      await disableProfileLane(home, quiet);
      assert.equal(await readFile(path.join(lib, "_meta.json"), "utf8"), meta);
      assert.equal(await isHarnessEnabled(home, HARNESS.CLAUDE_DESKTOP), false);
    });
  } finally { await cleanup(); }
});

test("an on that fails before touching Desktop leaves the flag set and off clears it without changing Desktop", { skip: process.platform === "win32" }, async () => {
  const { home, cleanup } = await tempHome();
  const lib = path.join(thirdPartyDir(home), "configLibrary");
  const shimState = path.join(home, ".nexus", "claude-desktop", "shim-state.json");
  const quiet = { allowSystemChanges: false, log: () => {} };
  const original = JSON.stringify({ inferenceGatewayBaseUrl: "https://gateway.example.com" });
  const meta = JSON.stringify({ appliedId: "original", entries: [{ id: "original" }] });
  try {
    await mkdir(lib, { recursive: true });
    await writeFile(path.join(lib, "original.json"), original);
    await writeFile(path.join(lib, "_meta.json"), meta);
    await mkdir(shimState, { recursive: true });
    await seedKeychainConfig(home, "fw_example_key");
    await withoutEnvFireworksKey(async () => {
      await assert.rejects(enableProfileLane(home, quiet));
      assert.equal(await readFile(path.join(lib, "_meta.json"), "utf8"), meta, "nothing in Desktop changed yet");
      assert.equal((await readProfileState(home))?.enabled, false);
      assert.equal(await isHarnessEnabled(home, HARNESS.CLAUDE_DESKTOP), true, "the flag is set before the first Desktop write");

      await rm(shimState, { recursive: true });
      await disableProfileLane(home, quiet);
      assert.equal(await readFile(path.join(lib, "_meta.json"), "utf8"), meta);
      assert.equal(await readFile(path.join(lib, "original.json"), "utf8"), original);
      assert.equal(await readProfileState(home), null);
      assert.equal(await isHarnessEnabled(home, HARNESS.CLAUDE_DESKTOP), false);
    });
  } finally { await cleanup(); }
});

async function seedConnectedLane(home, port = 8811) {
  const dataDir = path.join(home, ".nexus", "claude-desktop");
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dataDir, "profile-state.json"), JSON.stringify({ enabled: true, lane: "profile", port, profileId: "prof-1" }));
  await writeFile(path.join(dataDir, "shim-state.json"), JSON.stringify({ port, modelMap: {} }));
  return dataDir;
}

test("restartShim rewrites the service file and restarts the shim, leaving the profile alone", async () => {
  const { home, cleanup } = await tempHome();
  try {
    const dataDir = await seedConnectedLane(home);
    const stateBefore = await readFile(path.join(dataDir, "profile-state.json"), "utf8");
    const started = [];
    const waited = [];
    await restartShim(home, {
      allowSystemChanges: true,
      start: async (servicePath, options) => { started.push({ servicePath, options }); },
      wait: async (port, options) => { waited.push({ port, options }); },
    });
    assert.equal(started.length, 1);
    assert.match(await readFile(started[0].servicePath, "utf8"), /shim\.mjs/);
    assert.deepEqual(waited.map((w) => w.port), [8811]);
    assert.equal(waited[0].options.secret, await readShimSecret(dataDir));
    assert.equal(await readFile(path.join(dataDir, "profile-state.json"), "utf8"), stateBefore);
  } finally {
    await cleanup();
  }
});

test("restartShim refuses when Claude Desktop isn't connected, without starting anything", async () => {
  const { home, cleanup } = await tempHome();
  try {
    let started = false;
    await assert.rejects(
      restartShim(home, { allowSystemChanges: true, start: async () => { started = true; }, wait: async () => {} }),
      /isn't connected.*nexus claude-desktop on/,
    );
    assert.equal(started, false);
  } finally {
    await cleanup();
  }
});

test("restartShim reports a shim that still doesn't come up", async () => {
  const { home, cleanup } = await tempHome();
  try {
    await seedConnectedLane(home);
    await assert.rejects(
      restartShim(home, {
        allowSystemChanges: true,
        start: async () => {},
        wait: async (port) => { throw new Error(shimNotReadyMessage({ port, newErrors: "" })); },
      }),
      /did not start on 127\.0\.0\.1:8811/,
    );
  } finally {
    await cleanup();
  }
});

test("off undoes an on that failed before the shim service was set up", { skip: process.platform === "win32" }, async () => {
  const { home, cleanup } = await tempHome();
  const lib = path.join(thirdPartyDir(home), "configLibrary");
  const shimState = path.join(home, ".nexus", "claude-desktop", "shim-state.json");
  const quiet = { allowSystemChanges: false, log: () => {} };
  const meta = JSON.stringify({ appliedId: "original", entries: [{ id: "original" }] });
  try {
    await mkdir(lib, { recursive: true });
    await writeFile(path.join(lib, "original.json"), JSON.stringify({ inferenceGatewayBaseUrl: "https://gateway.example.com" }));
    await writeFile(path.join(lib, "_meta.json"), meta);
    // A directory where the shim state belongs makes the shim step fail.
    await mkdir(shimState, { recursive: true });
    await seedKeychainConfig(home, "fw_example_key");
    await withoutEnvFireworksKey(async () => {
      await assert.rejects(enableProfileLane(home, quiet));
      assert.equal((await readProfileState(home))?.enabled, false, "a failure before the shim starts still leaves a state off can undo");
      await rm(shimState, { recursive: true });
      await disableProfileLane(home, quiet);
      assert.equal(await readFile(path.join(lib, "_meta.json"), "utf8"), meta);
      assert.equal(await readProfileState(home), null);
    });
  } finally { await cleanup(); }
});

test("withProfileStateLock preserves a live lock holder past staleMs via heartbeat and PID liveness", () => withTempDesktopHome("profile-lane-lock-liveness-", async (home) => {
  const dataDir = path.join(home, ".nexus", "claude-desktop");
  const lockPath = path.join(dataDir, "profile-state.json.lock");
  let now = 1_000_000;
  const clock = () => now;

  // Heartbeat keeps a live holder protected past staleMs even when PID liveness is unavailable.
  let active = 0;
  let maxActive = 0;
  let holderEntered;
  const holderReady = new Promise((resolve) => { holderEntered = resolve; });
  let releaseHolder;
  const holderPaused = new Promise((resolve) => { releaseHolder = resolve; });
  const events = [];

  const holder = withProfileStateLock(home, async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    events.push("holder:start");
    holderEntered();
    await holderPaused;
    events.push("holder:end");
    active -= 1;
  }, {
    clock,
    staleMs: 200,
    heartbeatMs: 15,
    retryMs: 10,
    waitMs: 5_000,
    isPidAlive: () => null,
  });

  await holderReady;
  const initialLock = JSON.parse(await readFile(lockPath, "utf8"));
  assert.equal(initialLock.createdAt, 1_000_000);
  assert.equal(initialLock.updatedAt, 1_000_000);

  const waiter = withProfileStateLock(home, async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    events.push("waiter:run");
    active -= 1;
  }, {
    clock,
    staleMs: 200,
    heartbeatMs: 15,
    retryMs: 10,
    waitMs: 5_000,
    isPidAlive: () => null,
  });

  const waitForHeartbeat = async (minUpdatedAt) => {
    const waitDeadline = Date.now() + 2_000;
    for (;;) {
      try {
        const current = JSON.parse(await readFile(lockPath, "utf8"));
        if (current.updatedAt >= minUpdatedAt) return current;
      } catch {}
      if (Date.now() >= waitDeadline) {
        throw new Error(`Timed out waiting for heartbeat updatedAt >= ${minUpdatedAt}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  // Advance virtual clock well past staleMs while waiting for each heartbeat commit.
  let refreshedLock = initialLock;
  for (let step = 0; step < 4; step += 1) {
    now += 80;
    refreshedLock = await waitForHeartbeat(now);
  }
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.ok(now - initialLock.createdAt > 200, "elapsed time exceeded staleMs");
  assert.equal(refreshedLock.token, initialLock.token);
  assert.ok(refreshedLock.updatedAt > initialLock.createdAt, "heartbeat refreshed updatedAt");
  assert.deepEqual(events, ["holder:start"], "waiter did not reclaim live lock");

  releaseHolder();
  await Promise.all([holder, waiter]);
  assert.equal(maxActive, 1);
  assert.deepEqual(events, ["holder:start", "holder:end", "waiter:run"]);

  // Live owner PID prevents takeover even if the clock jumps past staleMs between heartbeats.
  let pidHolderEntered;
  const pidHolderReady = new Promise((resolve) => { pidHolderEntered = resolve; });
  let releasePidHolder;
  const pidHolderPaused = new Promise((resolve) => { releasePidHolder = resolve; });
  const pidHolder = withProfileStateLock(home, async () => {
    pidHolderEntered();
    await pidHolderPaused;
  }, {
    clock,
    staleMs: 60,
    heartbeatMs: 0,
    retryMs: 8,
    waitMs: 500,
    isPidAlive: (pid) => pid === process.pid,
  });

  await pidHolderReady;
  now += 500;
  await assert.rejects(
    withProfileStateLock(home, async () => {}, {
      clock,
      staleMs: 60,
      retryMs: 8,
      waitMs: 40,
      isPidAlive: (pid) => pid === process.pid,
    }),
    /Timed out waiting for profile lock/,
  );
  releasePidHolder();
  await pidHolder;

  // A lock whose owner PID is dead (ESRCH) is reclaimed immediately.
  await writeFile(lockPath, `${JSON.stringify({
    token: "dead-owner-1",
    pid: 999_999_991,
    host: hostname(),
    createdAt: now,
    updatedAt: now,
  })}\n`);
  let ranAfterDead = false;
  await withProfileStateLock(home, async () => {
    ranAfterDead = true;
  }, {
    clock,
    staleMs: 60_000,
    retryMs: 8,
    waitMs: 500,
    isPidAlive: (pid) => pid === process.pid,
  });
  assert.equal(ranAfterDead, true);

  const leftover = (await readdir(dataDir)).filter((name) => name.includes(".lock"));
  assert.deepEqual(leftover, []);
}));

test("withProfileStateLock stale-lock recovery never displaces a fresh owner under concurrent waiters", () => withTempDesktopHome("profile-lane-lock-recovery-race-", async (home) => {
  const dataDir = path.join(home, ".nexus", "claude-desktop");
  const lockPath = path.join(dataDir, "profile-state.json.lock");
  await mkdir(dataDir, { recursive: true });
  const now = 2_000_000;
  const clock = () => now;
  const isPidAlive = (pid) => pid === process.pid;

  await writeFile(lockPath, `${JSON.stringify({
    token: "stale-dead-0",
    pid: 999_999_992,
    host: hostname(),
    createdAt: now - 120_000,
    updatedAt: now - 120_000,
  })}\n`);

  let active = 0;
  let maxActive = 0;
  const completed = [];

  let staleInspectorPaused;
  const staleInspectorReady = new Promise((resolve) => { staleInspectorPaused = resolve; });
  let releaseStaleInspector;
  const staleInspectorGate = new Promise((resolve) => { releaseStaleInspector = resolve; });

  // Waiter 2 observes the stale lock, then pauses right before recovery.
  const waiter2 = withProfileStateLock(home, async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 15));
    completed.push("waiter2");
    active -= 1;
  }, {
    clock,
    staleMs: 60_000,
    retryMs: 8,
    waitMs: 2_000,
    isPidAlive,
    onBeforeReclaim: async () => {
      staleInspectorPaused();
      await staleInspectorGate;
    },
  });

  await staleInspectorReady;

  // Waiter 1 reclaims the stale lock first and holds a fresh lock.
  let waiter1Entered;
  const waiter1Ready = new Promise((resolve) => { waiter1Entered = resolve; });
  let releaseWaiter1;
  const waiter1Gate = new Promise((resolve) => { releaseWaiter1 = resolve; });

  const waiter1 = withProfileStateLock(home, async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    waiter1Entered();
    await waiter1Gate;
    completed.push("waiter1");
    active -= 1;
  }, {
    clock,
    staleMs: 60_000,
    retryMs: 8,
    waitMs: 2_000,
    isPidAlive,
  });

  await waiter1Ready;
  const freshOwnerLock = JSON.parse(await readFile(lockPath, "utf8"));
  assert.notEqual(freshOwnerLock.token, "stale-dead-0");

  // Unblock waiter 2 (carrying the old stale observation) while waiter 3 and 4 also contend.
  releaseStaleInspector();
  const waiter3 = withProfileStateLock(home, async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    completed.push("waiter3");
    active -= 1;
  }, {
    clock,
    staleMs: 60_000,
    retryMs: 8,
    waitMs: 2_000,
    isPidAlive,
  });
  const waiter4 = withProfileStateLock(home, async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    completed.push("waiter4");
    active -= 1;
  }, {
    clock,
    staleMs: 60_000,
    retryMs: 8,
    waitMs: 2_000,
    isPidAlive,
  });

  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(active, 1);
  assert.equal(maxActive, 1);
  assert.equal(JSON.parse(await readFile(lockPath, "utf8")).token, freshOwnerLock.token);

  releaseWaiter1();
  await Promise.all([waiter1, waiter2, waiter3, waiter4]);
  assert.equal(maxActive, 1);
  assert.equal(completed[0], "waiter1");
  assert.equal(completed.length, 4);

  const leftover = (await readdir(dataDir)).filter((name) => name.includes(".lock"));
  assert.deepEqual(leftover, []);
}));

test("removeProfileConnector excludes absent connectors so sync cannot restore them from sessions or org registry", () => withTempDesktopHome("profile-lane-remove-absent-", async (home) => {
  await enableFakeProfile(home, []);
  await writeSession(home, "Claude", "acct-1", "local_a.json", [
    { uuid: "1", name: "Slack", url: "https://mcp.slack.com/mcp" },
  ]);
  const org = {
    listOrgConnectors: async () => [
      { name: "slack", transport: "http", url: "https://mcp.slack.com/mcp" },
      { name: "docs", transport: "http", url: "https://mcp.docs.example/mcp" },
    ],
  };

  assert.equal(await removeProfileConnector(home, "slack"), false);
  const state = await readProfileState(home);
  assert.deepEqual(state.excludedConnectors, ["slack"]);
  const store = JSON.parse(await readFile(path.join(home, ".nexus", "claude-desktop", "connectors.json"), "utf8"));
  assert.deepEqual(store.excluded, ["slack"]);

  const synced = await syncProfileConnectors(home, org);
  assert.deepEqual((await listProfileConnectors(home)).map((c) => c.name), ["docs"]);
  assert.deepEqual(synced.skipped, [{ name: "slack", reason: "removed with `mcp remove`" }]);
}));

test("removeProfileConnector records exclusion before mutating the profile and recovers interrupted removals on retry", () => withTempDesktopHome("profile-lane-remove-interrupted-", async (home) => {
  const slack = { name: "slack", transport: "http", url: "https://mcp.slack.com/mcp" };
  const linear = { name: "linear", transport: "http", url: "https://mcp.linear.app/mcp" };
  const org = { listOrgConnectors: async () => [slack, linear] };

  // Simulate an interrupted removal: slack is already absent from the applied profile,
  // while connectors.json still lists it and excludedConnectors was not yet saved.
  await enableFakeProfile(home, [linear]);
  const dataDir = path.join(home, ".nexus", "claude-desktop");
  await writeFile(path.join(dataDir, "connectors.json"), JSON.stringify({ servers: [slack, linear], excluded: [] }));
  await writeFile(path.join(dataDir, "profile-state.json"), JSON.stringify({
    enabled: true,
    lane: "profile",
    profileId: "prof-1",
    connectors: ["slack", "linear"],
    retainedConnectors: [],
    excludedConnectors: [],
  }));

  assert.equal(await removeProfileConnector(home, "slack"), false);
  const stateAfterRetry = await readProfileState(home);
  assert.deepEqual(stateAfterRetry.excludedConnectors, ["slack"]);
  assert.deepEqual(stateAfterRetry.connectors, ["linear"]);
  const storeAfterRetry = JSON.parse(await readFile(path.join(dataDir, "connectors.json"), "utf8"));
  assert.deepEqual(storeAfterRetry.excluded, ["slack"]);
  assert.deepEqual(storeAfterRetry.servers.map((s) => s.name), ["linear"]);

  await syncProfileConnectors(home, org);
  assert.deepEqual((await listProfileConnectors(home)).map((c) => c.name), ["linear"]);

  // Verify exclusion is persisted before mutating the profile file when the profile write fails.
  const expectedProfilePath = path.join(thirdPartyDir(home), "configLibrary", "prof-1.json");
  const writeObservations = [];
  await assert.rejects(
    () => removeProfileConnector(home, "linear", {
      writeFileFn: async (targetPath) => {
        writeObservations.push({
          targetPath,
          state: await readProfileState(home),
          store: JSON.parse(await readFile(path.join(dataDir, "connectors.json"), "utf8")),
        });
        throw Object.assign(new Error("profile write failed"), { code: "EIO" });
      },
    }),
    { code: "EIO" },
  );
  assert.equal(writeObservations.length, 1);
  assert.equal(writeObservations[0].targetPath, expectedProfilePath);
  assert.deepEqual(writeObservations[0].state.excludedConnectors, ["linear", "slack"]);
  assert.deepEqual(writeObservations[0].state.connectors, ["linear"]);
  assert.deepEqual(writeObservations[0].store.excluded, ["linear", "slack"]);

  const stateAfterFail = await readProfileState(home);
  assert.deepEqual(stateAfterFail.excludedConnectors, ["linear", "slack"]);
  assert.deepEqual(stateAfterFail.connectors, ["linear"]);
  const storeAfterFail = JSON.parse(await readFile(path.join(dataDir, "connectors.json"), "utf8"));
  assert.deepEqual(storeAfterFail.excluded, ["linear", "slack"]);
  assert.deepEqual((await listProfileConnectors(home)).map((c) => c.name), ["linear"]);

  await syncProfileConnectors(home, org);
  assert.deepEqual(await listProfileConnectors(home), []);
}));
