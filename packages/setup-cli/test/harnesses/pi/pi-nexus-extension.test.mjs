import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, describe, it } from "node:test";

import { piSettingsPath } from "../../../lib/harnesses/pi/core.mjs";
import {
  arePiExtensionParentsPrivate,
  installPiExtension,
  isPiExtensionStale,
  piExtensionDir,
  removePiExtension,
} from "../../../lib/harnesses/pi/nexus-extension.mjs";
import { OWNED_MARKER } from "../../../lib/harness/owned-asset-dir.mjs";
import fireworksNexus, {
  STATUS_KEY,
  ULTRAFAST_STATUS_KEY,
  createUltrafastBadge,
  fireworksKey,
  servedModelStatus,
  styleServedModel,
  styleUltrafastBadge,
} from "../../../lib/harnesses/pi/nexus-extension/index.js";
import * as rewards from "../../../mods/ultrafast-fireworks/hooks/rewards.mjs";
import * as ultrafast from "../../../lib/harnesses/opencode/nexus-plugin/ultrafast.mjs";
import { migratePiExtensionOnUpgrade } from "../../../lib/harnesses/pi/upgrade-migrations.mjs";
import { runFireconnect } from "../../helpers.mjs";

const KEY = "fw_test_key_12345";
const AUTO = { provider: "fireworks", id: "auto" };
const answer = (fields) => ({ role: "assistant", provider: "fireworks", model: "auto", stopReason: "stop", ...fields });

describe("Pi served-model status", () => {
  it("names the model that answered the selected router", () => {
    assert.equal(servedModelStatus(AUTO, [answer({ responseModel: "example-model" })]), "Nexus Auto → example-model");
    const router = { provider: "fireworks", id: "accounts/fireworks/routers/auto" };
    assert.equal(
      servedModelStatus(router, [{ ...answer({ responseModel: "accounts/fireworks/models/example-model" }), model: router.id }]),
      "Nexus Auto → example-model",
    );
  });

  it("names Nexus Auto by its product name and any other router by its short id", () => {
    const other = { provider: "fireworks", id: "accounts/fireworks/routers/example-router" };
    assert.equal(
      servedModelStatus(other, [{ ...answer({ responseModel: "example-model" }), model: other.id }]),
      "example-router → example-model",
    );
  });

  it("shows nothing for a pinned model or a Fast / Ultra-fast router serving its own model", () => {
    const pinned = { provider: "fireworks", id: "accounts/fireworks/models/example-model" };
    assert.equal(servedModelStatus(pinned, [{ ...answer({ responseModel: "accounts/fireworks/models/example-model" }), model: pinned.id }]), undefined);
    for (const mode of ["fast", "ultrafast", "turbo"]) {
      const router = { provider: "fireworks", id: `accounts/fireworks/routers/example-model-${mode}` };
      assert.equal(
        servedModelStatus(router, [{ ...answer({ responseModel: "example-model" }), model: router.id }]),
        undefined,
        mode,
      );
    }
    const router = { provider: "fireworks", id: "accounts/fireworks/routers/example-model-ultrafast" };
    assert.equal(
      servedModelStatus(router, [{ ...answer({ responseModel: "other-model" }), model: router.id }]),
      "example-model-ultrafast → other-model",
      "a mode router that served a different model still says so",
    );
  });

  it("drops control and format characters from a served model id", () => {
    assert.equal(servedModelStatus(AUTO, [answer({ responseModel: "ex\u001b[2Jample" })]), "Nexus Auto → ex[2Jample");
    // Bidi marks, overrides and isolates, zero-width characters and line separators can't reorder or split the footer.
    for (const format of ["\u202e", "\u2066", "\u200f", "\u200b", "\ufeff", "\u2028", "\u2029"]) {
      assert.equal(servedModelStatus(AUTO, [answer({ responseModel: `exa${format}mple` })]), "Nexus Auto → example", JSON.stringify(format));
    }
  });

  it("shows nothing for another provider, an unanswered session, or a model that served itself", () => {
    assert.equal(servedModelStatus({ provider: "anthropic", id: "auto" }, [answer({ responseModel: "x" })]), undefined);
    assert.equal(servedModelStatus(AUTO, []), undefined);
    assert.equal(servedModelStatus(AUTO, [answer({})]), undefined);
    const glm = { provider: "fireworks", id: "accounts/fireworks/models/example-model" };
    assert.equal(servedModelStatus(glm, [{ ...answer({ responseModel: "example-model" }), model: glm.id }]), undefined);
  });

  it("shows nothing when the newest answer came from another model, and skips failed requests", () => {
    const other = { ...answer({}), model: "accounts/fireworks/models/example-model" };
    assert.equal(servedModelStatus(AUTO, [answer({ responseModel: "a" }), other]), undefined);
    assert.equal(
      servedModelStatus(AUTO, [answer({ responseModel: "a" }), { role: "user" }, answer({ stopReason: "error" })]),
      "Nexus Auto → a",
    );
    const otherFailed = { ...answer({ stopReason: "error" }), model: "accounts/fireworks/models/example-model" };
    assert.equal(servedModelStatus(AUTO, [answer({ responseModel: "a" }), otherFailed]), "Nexus Auto → a");
  });

  it("colors the line with the Pi theme, and falls back to plain text", () => {
    const pair = { chosen: "auto", label: "Nexus Auto", served: "example-model" };
    const theme = { fg: (token, text) => `<${token}>${text}</${token}>` };
    assert.equal(styleServedModel(pair, theme), "<muted>Nexus Auto → </muted><accent>example-model</accent>");
    assert.equal(styleServedModel(pair, undefined), "Nexus Auto → example-model");
    assert.equal(styleServedModel(pair, { fg: () => { throw new Error("unknown token"); } }), "Nexus Auto → example-model");
    assert.equal(styleServedModel(undefined, theme), undefined);
  });

  it("the extension sets and clears the footer status, and never throws", () => {
    const handlers = {};
    fireworksNexus({ on: (name, fn) => { handlers[name] = fn; } });
    const statuses = [];
    const branch = [];
    const ctx = {
      model: AUTO,
      ui: { setStatus: (key, text) => statuses.push([key, text]), theme: { fg: (token, text) => `<${token}>${text}` } },
      sessionManager: { getBranch: () => branch },
    };
    handlers.session_start({}, ctx);
    handlers.message_update({ message: answer({ responseModel: "example-model" }) }, ctx);
    handlers.message_end({ message: answer({ responseModel: "example-model" }) }, ctx);
    branch.push({ type: "message", message: answer({ responseModel: "example-model" }) });
    handlers.model_select({ model: { provider: "anthropic", id: "x" } }, ctx);
    assert.deepEqual(statuses, [
      [STATUS_KEY, undefined],
      [STATUS_KEY, "<muted>Nexus Auto → <accent>example-model"],
      [STATUS_KEY, undefined],
    ]);
    assert.doesNotThrow(() => handlers.session_start({}, { model: AUTO, sessionManager: { getBranch: () => { throw new Error("boom"); } } }));
  });
});

const BOOST_NOW = Date.parse("2026-11-20T18:00:00Z");
const BOOST_STATUS = {
  featureAvailable: true,
  readTime: "2026-11-20T18:00:00Z",
  activeWindow: {
    windowId: "window-a1",
    source: "DAILY_DROP",
    sourceId: "drop-1",
    startTime: "2026-11-20T16:00:00Z",
    endTime: "2026-11-20T21:00:00Z",
  },
};

/** A stand-in Fireworks gateway: records each request, answers the key check and the status. */
function boostGateway(status = BOOST_STATUS) {
  const requests = [];
  const fetch = async (url, init = {}) => {
    const { pathname } = new URL(url);
    requests.push({ url, auth: init.headers?.Authorization });
    if (pathname === "/verifyApiKey") {
      return new Response("", { status: 200, headers: { "x-fireworks-account-id": "example-account" } });
    }
    if (pathname.endsWith("/nexusUltrafastStatus")) return new Response(JSON.stringify(status), { status: 200 });
    return new Response("{}", { status: 404 });
  };
  return { fetch, requests };
}

/** Run a badge's first check to completion and return what it drew last. */
async function badgeAfterCheck({ key, env = {}, status } = {}) {
  const { fetch, requests } = boostGateway(status);
  const drawn = [];
  const badge = createUltrafastBadge({
    modules: { rewards, ultrafast },
    getKey: async () => key,
    fetch,
    env,
    now: () => BOOST_NOW,
    onParts: (parts) => drawn.push(parts),
  });
  badge.tick();
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  return { parts: drawn.at(-1), requests };
}

describe("Pi Ultra-fast badge", () => {
  it("words and colors the badge like OpenCode's, and falls back to plain text", () => {
    const theme = { fg: (token, text) => `<${token}>${text}`, bold: (text) => `*${text}*` };
    assert.equal(styleUltrafastBadge({ share: "60%", left: "3h 00m" }, theme), "<warning>*ϟ Ultra-fast* 60%, 3h 00m left");
    assert.equal(styleUltrafastBadge({ share: "", left: "45m" }, undefined), "ϟ Ultra-fast 45m left");
    assert.equal(styleUltrafastBadge({ share: "", left: "45m" }, { fg: () => { throw new Error("x"); } }), "ϟ Ultra-fast 45m left");
    assert.equal(styleUltrafastBadge(null, theme), undefined);
  });

  it("only ever sends a Fireworks key", () => {
    assert.equal(fireworksKey(" fw_example "), "fw_example");
    for (const value of ["sk-example", "", undefined, 42]) assert.equal(fireworksKey(value), "");
  });

  it("shows the running boost from Pi's Fireworks key, sent only to the gateway", async () => {
    const { parts, requests } = await badgeAfterCheck({ key: "fw_test_key" });
    assert.deepEqual(parts, { share: "60%", left: "3h 00m" });
    assert.ok(requests.length >= 2);
    for (const request of requests) {
      assert.equal(new URL(request.url).origin, "https://api.fireworks.ai");
      assert.equal(request.auth, "Bearer fw_test_key");
    }
  });

  it("shows nothing and asks nothing without a Fireworks key, with no boost, or with checks off", async () => {
    for (const key of [undefined, "sk-not-fireworks"]) {
      const { parts, requests } = await badgeAfterCheck({ key });
      assert.equal(parts, null, String(key));
      assert.equal(requests.length, 0, String(key));
    }
    assert.equal((await badgeAfterCheck({ key: "fw_test_key", status: { ...BOOST_STATUS, activeWindow: undefined } })).parts, null);
    for (const env of [{ NEXUS_ULTRAFAST_STATUS: "0" }, { NEXUS_TEST: "1" }]) {
      const { parts, requests } = await badgeAfterCheck({ key: "fw_test_key", env });
      assert.equal(parts, null);
      assert.equal(requests.length, 0);
    }
  });

  it("sends a loopback mock the placeholder key, never Pi's", async () => {
    const { requests } = await badgeAfterCheck({ key: "fw_test_key", env: { NEXUS_ULTRAFAST_MOCK_URL: "http://127.0.0.1:8799" } });
    assert.ok(requests.length >= 1);
    for (const request of requests) {
      assert.equal(new URL(request.url).origin, "http://127.0.0.1:8799");
      assert.equal(request.auth, `Bearer ${rewards.MOCK_API_KEY}`);
    }
  });

  it("starts no check outside Pi's interactive UI", async () => {
    const handlers = {};
    fireworksNexus({ on: (name, fn) => { handlers[name] = fn; } });
    const statuses = [];
    let keyAsked = false;
    for (const ctx of [{ mode: "print", hasUI: false }, { mode: "rpc", hasUI: true }, { hasUI: false }]) {
      handlers.session_start({}, {
        ...ctx,
        model: AUTO,
        ui: { setStatus: (key, text) => statuses.push([key, text]) },
        modelRegistry: { getApiKeyForProvider: () => { keyAsked = true; return "fw_test_key"; } },
        sessionManager: { getBranch: () => [] },
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(keyAsked, false);
    assert.ok(!statuses.some(([key]) => key === ULTRAFAST_STATUS_KEY));
    assert.doesNotThrow(() => handlers.session_shutdown({}, {}));
  });

  it("clears an earlier session's badge when a new interactive session shows none", async () => {
    const handlers = {};
    fireworksNexus({ on: (name, fn) => { handlers[name] = fn; } });
    const statuses = [];
    const saved = process.env.NEXUS_ULTRAFAST_STATUS;
    process.env.NEXUS_ULTRAFAST_STATUS = "0";
    try {
      handlers.session_start({}, {
        mode: "tui",
        model: AUTO,
        ui: { setStatus: (key, text) => statuses.push([key, text]) },
        sessionManager: { getBranch: () => [] },
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      if (saved === undefined) delete process.env.NEXUS_ULTRAFAST_STATUS;
      else process.env.NEXUS_ULTRAFAST_STATUS = saved;
      handlers.session_shutdown({}, {});
    }
    assert.deepEqual(statuses.filter(([key]) => key === ULTRAFAST_STATUS_KEY), [[ULTRAFAST_STATUS_KEY, undefined]]);
  });
});

/** A fresh copy of the extension as `pi on` installs it, loaded from its folder the way Pi loads it. */
async function installedExtension() {
  const { home, settingsPath } = await seedHome();
  // On Windows the privacy check accepts folders inside the user profile, and
  // os.homedir() reads USERPROFILE (HOME does not count there). Point it at the
  // sandbox home for the install call, then restore.
  const savedUserProfile = process.env.USERPROFILE;
  process.env.USERPROFILE = home;
  try {
    assert.equal(await installPiExtension(settingsPath), true);
  } finally {
    if (savedUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedUserProfile;
  }
  const { default: extension } = await import(pathToFileURL(path.join(piExtensionDir(settingsPath), "index.js")).href);
  const handlers = {};
  extension({ on: (name, fn) => { handlers[name] = fn; } });
  return handlers;
}

describe("Pi Ultra-fast badge, installed copy", () => {
  it("clears an earlier session's badge when checks are off", async () => {
    const handlers = await installedExtension();
    const statuses = [];
    handlers.session_start({}, {
      mode: "tui",
      model: AUTO,
      ui: { setStatus: (key, text) => statuses.push([key, text]) },
      sessionManager: { getBranch: () => [] },
    });
    for (let i = 0; i < 200 && !statuses.some(([k]) => k === ULTRAFAST_STATUS_KEY); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    handlers.session_shutdown({}, {});
    assert.equal(process.env.NEXUS_TEST, "1");
    assert.deepEqual(statuses.filter(([key]) => key === ULTRAFAST_STATUS_KEY), [[ULTRAFAST_STATUS_KEY, undefined]]);
  });

  it("drops a boost that arrives after the session ended", async () => {
    const handlers = await installedExtension();
    const now = Date.now();
    const { fetch, requests } = boostGateway({
      ...BOOST_STATUS,
      readTime: new Date(now).toISOString(),
      activeWindow: { ...BOOST_STATUS.activeWindow, startTime: new Date(now - 3_600_000).toISOString(), endTime: new Date(now + 3_600_000).toISOString() },
    });
    const statuses = [];
    let giveKey;
    const key = new Promise((resolve) => { giveKey = resolve; });
    const saved = { fetch: globalThis.fetch, test: process.env.NEXUS_TEST };
    globalThis.fetch = fetch;
    delete process.env.NEXUS_TEST;
    try {
      handlers.session_start({}, {
        mode: "tui",
        model: AUTO,
        ui: { setStatus: (statusKey, text) => statuses.push([statusKey, text]) },
        modelRegistry: { getApiKeyForProvider: () => key },
        sessionManager: { getBranch: () => [] },
      });
      for (let i = 0; i < 200 && !statuses.some(([k]) => k === ULTRAFAST_STATUS_KEY); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      handlers.session_shutdown({}, {});
      const before = statuses.length;
      giveKey("fw_test_key");
      for (let i = 0; i < 50 && requests.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.ok(requests.length >= 2, "the check finished");
      assert.deepEqual(statuses.slice(before).filter(([k]) => k === ULTRAFAST_STATUS_KEY), []);
    } finally {
      globalThis.fetch = saved.fetch;
      process.env.NEXUS_TEST = saved.test;
    }
  });
});

// Harnesses must not talk to the live gateway. mock-gateway.mjs is a
// standalone server that prints "URL=http://127.0.0.1:<port>" when ready;
// spawn it once and point every child CLI run at it via NEXUS_GATEWAY_URL.
let mockGateway;
let mockGatewayChild;
function ensureMockGateway() {
  if (!mockGateway) {
    const entry = fileURLToPath(new URL("../../mock-gateway.mjs", import.meta.url));
    mockGateway = new Promise((resolve, reject) => {
      mockGatewayChild = spawn(process.execPath, [entry], { stdio: ["ignore", "pipe", "pipe"] });
      let buffer = "";
      mockGatewayChild.stdout.setEncoding("utf8");
      mockGatewayChild.stdout.on("data", (chunk) => {
        buffer += chunk;
        const match = buffer.match(/URL=(\S+)/);
        if (match) resolve(match[1]);
      });
      mockGatewayChild.stderr.resume();
      mockGatewayChild.on("error", reject);
      mockGatewayChild.on("exit", (code) => {
        if (code !== 0) reject(new Error(`mock gateway exited with code ${code}`));
      });
    });
  }
  return mockGateway;
}

after(() => {
  mockGatewayChild?.kill();
});

async function run(args, env) {
  const gatewayUrl = await ensureMockGateway();
  const result = await runFireconnect(args, { ...env, NEXUS_GATEWAY_URL: gatewayUrl });
  assert.equal(result.code, 0, `${args.join(" ")}: ${result.stderr}`);
  return result;
}

async function seedHome() {
  const home = await mkdtemp(path.join(os.tmpdir(), "fc-pi-ext-"));
  const settingsPath = piSettingsPath(home);
  await mkdir(path.dirname(settingsPath), { recursive: true });
  const original = `${JSON.stringify({ theme: "dark" }, null, 2)}\n`;
  await writeFile(settingsPath, original);
  return { home, settingsPath, original, env: { HOME: home, FIREWORKS_API_KEY: "" } };
}

describe("Pi Nexus extension install", () => {
  it("`on` installs it, `off` removes it and restores settings.json byte-for-byte", async () => {
    const { settingsPath, original, env } = await seedHome();
    await run(["login", "--api-key", KEY], env);
    await run(["pi", "on"], env);
    const dir = piExtensionDir(settingsPath);
    assert.equal(dir, path.join(path.dirname(settingsPath), "extensions", "fireworks-nexus"));
    assert.match(await readFile(path.join(dir, "index.js"), "utf8"), /servedModelStatus/);
    for (const name of ["rewards.mjs", "attribution.mjs", "ultrafast.mjs"]) {
      assert.equal(existsSync(path.join(dir, name)), true, name);
    }
    // The installed copies load from the folder itself, as Pi's import of index.js will.
    const installed = await import(pathToFileURL(path.join(dir, "ultrafast.mjs")).href);
    assert.equal(typeof installed.badgeParts, "function");
    assert.equal(isPiExtensionStale(settingsPath), false);

    await run(["pi", "off"], env);
    assert.equal(existsSync(dir), false);
    assert.equal(await readFile(settingsPath, "utf8"), original);
  });

  it("switching to Azure removes it", async () => {
    const { settingsPath, env } = await seedHome();
    await run(["login", "--api-key", KEY], env);
    await run(["pi", "on"], env);
    assert.equal(existsSync(piExtensionDir(settingsPath)), true);
    await run(["configure", "--provider", "azure", "--base-url", "https://example-resource.services.ai.azure.com", "--api-key", "azure-test-key-1234567890"], env);
    await run(["pi", "on", "--azure", "--model", "FW-MiniMax-M2.5"], env);
    assert.equal(existsSync(piExtensionDir(settingsPath)), false, "Azure traffic doesn't go through Nexus Auto");
  });

  it("leaves a folder of the same name Nexus didn't create", async () => {
    const { settingsPath, env } = await seedHome();
    const dir = piExtensionDir(settingsPath);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "index.js"), "export default () => {};\n");
    await run(["login", "--api-key", KEY], env);
    await run(["pi", "on"], env);
    await run(["pi", "off"], env);
    assert.equal(await readFile(path.join(dir, "index.js"), "utf8"), "export default () => {};\n");
  });

  it("removePiExtension skips an extension folder missing .nexus-owned and logs under NEXUS_DEBUG=1", async () => {
    const { home, settingsPath } = await seedHome();
    try {
      assert.equal(await installPiExtension(settingsPath), true);
      const dir = piExtensionDir(settingsPath);
      await rm(path.join(dir, OWNED_MARKER));

      const writes = [];
      const originalWrite = process.stderr.write;
      const previousDebug = process.env.NEXUS_DEBUG;
      process.stderr.write = (chunk) => { writes.push(String(chunk)); return true; };
      try {
        delete process.env.NEXUS_DEBUG;
        assert.equal(await removePiExtension(settingsPath), false);
        assert.equal(writes.length, 0, "silent without NEXUS_DEBUG=1");

        process.env.NEXUS_DEBUG = "1";
        assert.equal(await removePiExtension(settingsPath), false);
      } finally {
        process.stderr.write = originalWrite;
        if (previousDebug === undefined) delete process.env.NEXUS_DEBUG;
        else process.env.NEXUS_DEBUG = previousDebug;
      }
      const output = writes.join("");
      assert.ok(output.includes(`skipped removing ${dir}`), `expected debug line naming ${dir}, got: ${output}`);
      assert.match(output, /missing \.nexus-owned and not recognized as Nexus-owned/);
      assert.equal(existsSync(path.join(dir, "index.js")), true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("upgrade adds it for a routed Pi only, once", async () => {
    const { home, settingsPath, env } = await seedHome();
    assert.equal(await migratePiExtensionOnUpgrade(home), false, "not routed");
    await run(["login", "--api-key", KEY], env);
    await run(["pi", "on"], env);
    const dir = piExtensionDir(settingsPath);
    await writeFile(path.join(dir, "index.js"), "// an older release\n");
    assert.equal(isPiExtensionStale(settingsPath), true);
    assert.equal(await migratePiExtensionOnUpgrade(home), true);
    assert.equal(isPiExtensionStale(settingsPath), false);
    assert.equal(await migratePiExtensionOnUpgrade(home), false);
  });

  it("upgrade adds it for a Pi routed before the extension shipped", async () => {
    const { home, settingsPath, env } = await seedHome();
    await run(["login", "--api-key", KEY], env);
    await run(["pi", "on"], env);
    await rm(piExtensionDir(settingsPath), { recursive: true });
    assert.equal(await migratePiExtensionOnUpgrade(home), true);
    assert.match(await readFile(path.join(piExtensionDir(settingsPath), "index.js"), "utf8"), /servedModelStatus/);
  });

  it("installs owner-only under a group-writable umask, and tightens an existing folder", { skip: process.platform === "win32" }, async () => {
    const { settingsPath } = await seedHome();
    const dir = piExtensionDir(settingsPath);
    const previous = process.umask(0o002);
    try {
      assert.equal(await installPiExtension(settingsPath), true);
    } finally {
      process.umask(previous);
    }
    assert.equal(lstatSync(dir).mode & 0o777, 0o700);
    assert.equal(lstatSync(path.dirname(dir)).mode & 0o777, 0o700, "the extensions folder Nexus created");
    await chmod(dir, 0o775);
    assert.equal(isPiExtensionStale(settingsPath), true, "a loosened folder is refreshed");
    assert.equal(await installPiExtension(settingsPath), true);
    assert.equal(lstatSync(dir).mode & 0o777, 0o700);
    assert.equal(isPiExtensionStale(settingsPath), false);
  });

  it("treats a FIFO, symlink or oversized index.js as stale without blocking or reading it", { skip: process.platform === "win32" }, async () => {
    const { settingsPath } = await seedHome();
    const dir = piExtensionDir(settingsPath);
    const entry = path.join(dir, "index.js");
    const cases = [
      ["FIFO", () => execFileSync("mkfifo", [entry])],
      ["symlink", async () => {
        const target = path.join(path.dirname(settingsPath), "elsewhere.js");
        await writeFile(target, await readFile(new URL("../../../lib/harnesses/pi/nexus-extension/index.js", import.meta.url)));
        execFileSync("ln", ["-s", target, entry]);
      }],
      ["oversized", () => writeFile(entry, Buffer.alloc(2 * 1024 * 1024, 0x20))],
    ];
    for (const [label, plant] of cases) {
      assert.equal(await installPiExtension(settingsPath), true);
      await rm(entry);
      await plant();
      assert.equal(isPiExtensionStale(settingsPath), true, label);
      assert.equal(await installPiExtension(settingsPath), true, label);
      assert.equal(lstatSync(entry).isFile(), true, label);
      assert.equal(isPiExtensionStale(settingsPath), false, label);
    }
  });

  it("upgrade adds it for a recorded --settings-path config while the default is unrouted", async () => {
    const { home, settingsPath, env } = await seedHome();
    const customSettings = path.join(home, "work", "pi", "settings.json");
    await mkdir(path.dirname(customSettings), { recursive: true });
    await writeFile(customSettings, "{}\n");
    await run(["login", "--api-key", KEY], env);
    await run(["pi", "on", "--settings-path", customSettings], env);
    const customDir = piExtensionDir(customSettings);
    assert.equal(existsSync(customDir), true);
    await rm(customDir, { recursive: true });

    assert.equal(await migratePiExtensionOnUpgrade(home), true);
    assert.equal(isPiExtensionStale(customSettings), false);
    assert.equal(existsSync(piExtensionDir(settingsPath)), false, "the unrouted default gets none");
    assert.equal(await migratePiExtensionOnUpgrade(home), false);

    await run(["pi", "off", "--settings-path", customSettings], env);
    assert.equal(existsSync(customDir), false);
  });

  it("upgrade still adds it for a routed config when a sibling config sharing its folder is unreadable", async () => {
    const { home, settingsPath, env } = await seedHome();
    const siblingSettings = path.join(path.dirname(settingsPath), "work-settings.json");
    await writeFile(siblingSettings, "{}\n");
    await run(["login", "--api-key", KEY], env);
    await run(["pi", "on"], env);
    await run(["pi", "on", "--settings-path", siblingSettings], env);
    const dir = piExtensionDir(settingsPath);
    assert.equal(piExtensionDir(siblingSettings), dir);
    await rm(dir, { recursive: true });
    await rm(settingsPath);
    await mkdir(settingsPath);

    assert.equal(await migratePiExtensionOnUpgrade(home), true);
    assert.equal(isPiExtensionStale(siblingSettings), false);
  });

  it("installs nothing below a folder others can write to, and an upgrade skips it quietly", { skip: process.platform === "win32" }, async () => {
    const { home, settingsPath, env } = await seedHome();
    const extensions = path.dirname(piExtensionDir(settingsPath));
    await mkdir(extensions, { recursive: true });
    await chmod(extensions, 0o775);
    assert.equal(arePiExtensionParentsPrivate(settingsPath), false);
    await run(["login", "--api-key", KEY], env);
    const on = await run(["pi", "on"], env);
    assert.equal(existsSync(piExtensionDir(settingsPath)), false, "`on` still succeeds, without the extension");
    assert.match(on.stderr, /Skipped Pi's footer extension: .* isn't in a folder only you can change\./);
    assert.equal(isPiExtensionStale(settingsPath), false);
    assert.equal(await migratePiExtensionOnUpgrade(home), false, "no failure notice on every upgrade");

    await chmod(path.dirname(settingsPath), 0o777);
    await chmod(extensions, 0o755);
    assert.equal(arePiExtensionParentsPrivate(settingsPath), false, "the settings folder counts too");
    await chmod(path.dirname(settingsPath), 0o755);
    assert.equal(arePiExtensionParentsPrivate(settingsPath), true);
    assert.equal(await migratePiExtensionOnUpgrade(home), true);
    assert.equal(lstatSync(piExtensionDir(settingsPath)).mode & 0o777, 0o700);
  });

  it("checks every folder up to the root, not just the two below the settings", { skip: process.platform === "win32" }, async () => {
    const { home } = await seedHome();
    const shared = path.join(home, "shared");
    const settings = path.join(shared, "team", "pi", "settings.json");
    await mkdir(path.dirname(settings), { recursive: true });
    assert.equal(arePiExtensionParentsPrivate(settings), true);
    await chmod(shared, 0o777);
    assert.equal(arePiExtensionParentsPrivate(settings), false, "a higher folder others can write to");
    assert.equal(await installPiExtension(settings), false);
    assert.equal(existsSync(piExtensionDir(settings)), false);
    await chmod(shared, 0o1777);
    assert.equal(arePiExtensionParentsPrivate(settings), true, "sticky, like /tmp: others can't move what they don't own");
    await chmod(shared, 0o755);
    // As root the folders are root-owned, which counts as trusted for any user.
    if (process.getuid() !== 0) {
      assert.equal(arePiExtensionParentsPrivate(settings, { uid: process.getuid() + 12345 }), false, "owned by someone else");
    }
  });

  it("refuses a sticky folder others can write to as the deepest existing one", { skip: process.platform === "win32" }, async () => {
    const { home } = await seedHome();
    const agent = path.join(home, "sticky-agent");
    await mkdir(agent, { recursive: true });
    await chmod(agent, 0o1777);
    try {
      assert.equal(arePiExtensionParentsPrivate(path.join(agent, "settings.json")), false, "another user could create extensions/ first");
      await mkdir(path.join(agent, "extensions"), { mode: 0o700 });
      assert.equal(arePiExtensionParentsPrivate(path.join(agent, "settings.json")), true, "sticky is fine above the deepest folder");
    } finally {
      await chmod(agent, 0o755);
    }
  });

  it("resolves a relative symlink from the real folder that holds it", { skip: process.platform === "win32" }, async () => {
    const { home } = await seedHome();
    const base = path.join(home, "base");
    await mkdir(path.join(base, "sub"), { recursive: true });
    await mkdir(path.join(base, "hop"), { recursive: true });
    execFileSync("ln", ["-s", path.join(base, "sub"), path.join(home, "a")]);
    execFileSync("ln", ["-s", "../hop", path.join(base, "sub", "b")]);
    const settings = path.join(home, "a", "b", "settings.json");
    assert.equal(arePiExtensionParentsPrivate(settings), true, "b leads to base/hop; home/hop doesn't exist");
    await chmod(path.join(base, "hop"), 0o777);
    assert.equal(arePiExtensionParentsPrivate(settings), false, "base/hop is the folder others can write to");
    await chmod(path.join(base, "hop"), 0o755);
  });

  it("allows a sticky folder reached through a symlink above the deepest folder", { skip: process.platform === "win32" }, async () => {
    const { home } = await seedHome();
    const sticky = path.join(home, "sticky-real");
    await mkdir(path.join(sticky, "mine"), { recursive: true, mode: 0o700 });
    await chmod(sticky, 0o1777);
    execFileSync("ln", ["-s", sticky, path.join(home, "sticky-link")]);
    try {
      assert.equal(arePiExtensionParentsPrivate(path.join(home, "sticky-link", "mine", "settings.json")), true, "like macOS /tmp -> private/tmp");
      assert.equal(arePiExtensionParentsPrivate(path.join(home, "sticky-link", "settings.json")), false, "but not as the deepest folder");
      execFileSync("ln", ["-s", "..", path.join(sticky, "mine", "up")]);
      execFileSync("ln", ["-s", ".", path.join(sticky, "here")]);
      assert.equal(arePiExtensionParentsPrivate(path.join(sticky, "mine", "up", "settings.json")), false, "nor through a link ending in ..");
      assert.equal(arePiExtensionParentsPrivate(path.join(sticky, "here", "settings.json")), false, "nor through a link to .");
    } finally {
      await chmod(sticky, 0o755);
    }
  });

  it("refuses a dangling symlink on the path, which mkdir would follow", { skip: process.platform === "win32" }, async () => {
    const { home } = await seedHome();
    const agent = path.join(home, "agent");
    await mkdir(agent, { recursive: true });
    execFileSync("ln", ["-s", path.join(home, "nowhere"), path.join(agent, "extensions")]);
    const settings = path.join(agent, "settings.json");
    assert.equal(arePiExtensionParentsPrivate(settings), false);
    assert.equal(await installPiExtension(settings), false);
    assert.equal(existsSync(path.join(home, "nowhere")), false);
  });

  it("on Windows, installs only inside the user's own profile", async () => {
    const { home } = await seedHome();
    const outside = await mkdtemp(path.join(os.tmpdir(), "fc-pi-ext-outside-"));
    const win32 = { platform: "win32", home };
    assert.equal(arePiExtensionParentsPrivate(path.join(home, ".pi", "agent", "settings.json"), win32), true);
    assert.equal(arePiExtensionParentsPrivate(path.join(home, "settings.json"), win32), true);
    assert.equal(arePiExtensionParentsPrivate(path.join(outside, "pi", "settings.json"), win32), false);
    assert.equal(arePiExtensionParentsPrivate(path.join(`${home}-sibling`, "settings.json"), win32), false, "a sibling sharing the prefix");
    await mkdir(path.join(home, "..dots"), { recursive: true });
    assert.equal(arePiExtensionParentsPrivate(path.join(home, "..dots", "settings.json"), win32), true, "a folder named ..dots is inside");
    if (process.platform !== "win32") {
      const link = path.join(outside, "into-profile");
      execFileSync("ln", ["-s", home, link]);
      assert.equal(arePiExtensionParentsPrivate(path.join(link, "settings.json"), win32), false, "a link outside the profile could be retargeted");
      const linkHome = `${home}-via-link`;
      execFileSync("ln", ["-s", home, linkHome]);
      assert.equal(arePiExtensionParentsPrivate(path.join(linkHome, ".pi", "agent", "settings.json"), { platform: "win32", home: linkHome }), true, "profile reached through a link");
      execFileSync("ln", ["-s", outside, path.join(home, "out")]);
      assert.equal(arePiExtensionParentsPrivate(path.join(home, "out", "settings.json"), win32), false, "a link inside the profile pointing out");
    }
  });

  it("follows a symlinked settings folder to check where it points", { skip: process.platform === "win32" }, async () => {
    const { home } = await seedHome();
    const real = path.join(home, "dotfiles", "pi-agent");
    await mkdir(real, { recursive: true });
    await chmod(real, 0o755);
    const linked = path.join(home, "linked-agent");
    execFileSync("ln", ["-s", real, linked]);
    const settings = path.join(linked, "settings.json");
    assert.equal(arePiExtensionParentsPrivate(settings), true);
    assert.equal(await installPiExtension(settings), true);
    await chmod(real, 0o775);
    assert.equal(arePiExtensionParentsPrivate(settings), false);
  });
});
