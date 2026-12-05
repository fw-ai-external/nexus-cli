import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import {
  disablePiFireworks,
  enablePiFireworks,
  piAuthPath,
  piDataDir,
  piModelsPath,
  piSettingsPath,
} from "../../../lib/harnesses/pi/core.mjs";
import {
  OWNED_MARKER,
  isNexusOwnedDir,
  removeOwnedDir,
} from "../../../lib/harness/owned-asset-dir.mjs";
import { piExtensionDir } from "../../../lib/harnesses/pi/nexus-extension.mjs";
import fireworksNexus, {
  handlePiRateCommand,
  rateArgumentCompletions,
  resolvePiRateCommandName,
} from "../../../lib/harnesses/pi/nexus-extension/index.js";
import * as rateCore from "../../../lib/ratings/rate-core.mjs";
import { withIsolatedProfileEnv, withTempHome } from "../../helpers.mjs";

describe("Pi native /rate command inside fireworks-nexus extension", () => {
  it("provides good/bad tab completions and registers /rate without breaking older Pi or throwing on registration errors", () => {
    assert.deepEqual(rateArgumentCompletions("").map((o) => o.value), ["good", "bad"]);
    assert.deepEqual(rateArgumentCompletions("g").map((o) => o.value), ["good"]);
    assert.deepEqual(rateArgumentCompletions("BA").map((o) => o.value), ["bad"]);
    assert.equal(rateArgumentCompletions("good reason"), null);

    const registered = [];
    fireworksNexus({
      on() {},
      registerCommand(name, spec) {
        registered.push({ name, spec });
      },
    });
    assert.equal(registered.length, 1);
    assert.equal(registered[0].name, "rate");
    assert.equal(typeof registered[0].spec.handler, "function");
    assert.equal(typeof registered[0].spec.getArgumentCompletions, "function");

    // Older Pi without registerCommand does not throw.
    assert.doesNotThrow(() => fireworksNexus({ on() {} }));

    // Throwing registerCommand keeps initialization working and only logs under NEXUS_DEBUG=1.
    const events = [];
    const stderrWrites = [];
    const origWrite = process.stderr.write;
    const prevDebug = process.env.NEXUS_DEBUG;
    process.stderr.write = (chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    };
    try {
      delete process.env.NEXUS_DEBUG;
      fireworksNexus({
        on(name) { events.push(name); },
        registerCommand() { throw new Error("command /rate already registered"); },
      });
      assert.ok(events.includes("session_start"), "event listeners still registered");
      assert.equal(stderrWrites.length, 0, "silent without NEXUS_DEBUG=1");

      process.env.NEXUS_DEBUG = "1";
      fireworksNexus({
        on() {},
        registerCommand() { throw new Error("command /rate already registered"); },
      });
      assert.equal(stderrWrites.length, 1);
      assert.match(stderrWrites[0], /could not register Pi \/rate command: command \/rate already registered/);
    } finally {
      process.stderr.write = origWrite;
      if (prevDebug === undefined) delete process.env.NEXUS_DEBUG;
      else process.env.NEXUS_DEBUG = prevDebug;
    }
  });

  it("submits stateless /rate signals directly, caches accountId in memory, and notifies Pi UI", async () => {
    const calls = [];
    const notifications = [];
    const fetchFn = async (url, init) => {
      calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
      if (url.endsWith("/verifyApiKey")) {
        return {
          ok: true,
          status: 200,
          headers: { get: (k) => (k.toLowerCase() === "x-fireworks-account-id" ? "accounts/example-account" : null) },
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          signals: [{ signal_name: "user_rating" }, { signal_name: "user_rating_reason" }],
        }),
      };
    };

    const ctx = {
      sessionManager: { getSessionId: () => "pi-session-42" },
      modelRegistry: { getApiKeyForProvider: async (p) => (p === "fireworks" ? "fw_pi_test_key_123" : "") },
      ui: { notify: (msg, level) => notifications.push({ msg, level }) },
    };
    const cache = {};
    const env = { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" };

    const first = await handlePiRateCommand("good clean refactor", ctx, {
      fetchFn,
      env,
      cache,
      loadRateCore: async () => rateCore,
    });
    assert.equal(first.ok, true);
    assert.match(first.message, /Rating and feedback recorded/);
    assert.equal(notifications[0].level, "info");
    assert.equal(calls.length, 2, "first call verifies key then submits signal");
    assert.equal(calls[1].url, "http://127.0.0.1:9999/v1/accounts/example-account/signals:batch");
    assert.equal(calls[1].body.signals[0].session_id, "pi-session-42");
    assert.equal(calls[1].body.signals[0].grade, "good");
    assert.equal(calls[1].body.signals[0].reason, "clean refactor");

    // Second call in the same Pi session reuses cached accountId (skips /verifyApiKey).
    const second = await handlePiRateCommand("bad", ctx, {
      fetchFn,
      env,
      cache,
      loadRateCore: async () => rateCore,
    });
    assert.equal(second.ok, true);
    assert.equal(calls.length, 3, "second call skips /verifyApiKey");
    assert.equal(calls[2].body.signals[0].grade, "bad");

    // NEXUS_RATINGS=0 disables rating cleanly.
    const disabled = await handlePiRateCommand("good", ctx, {
      fetchFn,
      env: { ...env, NEXUS_RATINGS: "0" },
      cache,
      loadRateCore: async () => rateCore,
    });
    assert.equal(disabled.ok, false);
    assert.match(disabled.message, /disabled/i);
  });

  it("preserves { ok: true } and never rejects when ctx.ui.notify throws", async () => {
    const fetchFn = async (url) => {
      if (url.endsWith("/verifyApiKey")) {
        return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "acct-notify" }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ signals: [{ signal_name: "user_rating" }] }) };
    };
    const throwingUiCtx = {
      sessionManager: { getSessionId: () => "pi-notify-1" },
      modelRegistry: { getApiKeyForProvider: async () => "fw_pi_notify_key_123" },
      ui: {
        notify() {
          throw new Error("UI shutting down");
        },
      },
    };
    const res = await handlePiRateCommand("good", throwingUiCtx, {
      fetchFn,
      env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
      cache: {},
      loadRateCore: async () => rateCore,
    });
    assert.equal(res.ok, true);
    assert.match(res.message, /Rating recorded/);

    // Also resolves cleanly without rejecting when both loadRateCore and notify throw.
    const failedRes = await handlePiRateCommand("good", throwingUiCtx, {
      env: {},
      loadRateCore: async () => { throw new Error("module load failed"); },
    });
    assert.equal(failedRes.ok, false);
    assert.match(failedRes.message, /Could not send rating right now/);
  });

  it("checks NEXUS_RATINGS=0 and invalid args before credential lookup, bounds hanging lookups, and ignores shell FIREWORKS_API_KEY fallback", async () => {
    let keyLookups = 0;
    const rejectingCtx = {
      sessionManager: { getSessionId: () => "pi-guard-1" },
      modelRegistry: {
        getApiKeyForProvider: async () => {
          keyLookups += 1;
          throw new Error("keychain locked");
        },
      },
      ui: { notify() {} },
    };

    const disabled = await handlePiRateCommand("good", rejectingCtx, {
      env: { NEXUS_RATINGS: "0" },
      loadRateCore: async () => rateCore,
    });
    assert.equal(disabled.ok, false);
    assert.match(disabled.message, /NEXUS_RATINGS=0/);
    assert.equal(keyLookups, 0);

    const invalidArgs = await handlePiRateCommand("maybe", rejectingCtx, {
      env: {},
      loadRateCore: async () => rateCore,
    });
    assert.equal(invalidArgs.ok, false);
    assert.match(invalidArgs.message, /Usage: \/rate good/);
    assert.equal(keyLookups, 0);

    // Rejecting lookup on a valid rating falls back to missing-key message without falling back to env.FIREWORKS_API_KEY.
    let fetchCalled = false;
    const rejectedKey = await handlePiRateCommand("good", rejectingCtx, {
      env: { FIREWORKS_API_KEY: "fw_shell_should_not_be_used_999" },
      fetchFn: async () => { fetchCalled = true; throw new Error("must not call fetch"); },
      loadRateCore: async () => rateCore,
    });
    assert.equal(rejectedKey.ok, false);
    assert.match(rejectedKey.message, /no Fireworks API key found/);
    assert.equal(fetchCalled, false);
    assert.equal(keyLookups, 1);

    // Empty provider key also does NOT fall back to shell env.FIREWORKS_API_KEY.
    const emptyProviderCtx = {
      sessionManager: { getSessionId: () => "pi-guard-2" },
      modelRegistry: { getApiKeyForProvider: async () => "" },
      ui: { notify() {} },
    };
    const noFallback = await handlePiRateCommand("good", emptyProviderCtx, {
      env: { FIREWORKS_API_KEY: "fw_shell_should_not_be_used_999" },
      fetchFn: async () => { fetchCalled = true; throw new Error("must not call fetch"); },
      loadRateCore: async () => rateCore,
    });
    assert.equal(noFallback.ok, false);
    assert.match(noFallback.message, /no Fireworks API key found/);
    assert.equal(fetchCalled, false);

    // Hanging credential lookup is bounded by timeoutMs and resolves cleanly.
    const hangingCtx = {
      sessionManager: { getSessionId: () => "pi-guard-3" },
      modelRegistry: { getApiKeyForProvider: () => new Promise(() => {}) },
      ui: { notify() {} },
    };
    const start = Date.now();
    const timedOut = await handlePiRateCommand("good", hangingCtx, {
      env: {},
      timeoutMs: 60,
      loadRateCore: async () => rateCore,
    });
    assert.equal(timedOut.ok, false);
    assert.match(timedOut.message, /Could not send rating right now/);
    assert.ok(Date.now() - start < 1_000, "hanging key lookup must respect timeout budget");
  });

  it("handles offline/unreachable gateway and cancels oversized streaming responses early", async () => {
    const notifications = [];
    const ctx = {
      sessionManager: { getSessionId: () => "pi-offline-1" },
      modelRegistry: { getApiKeyForProvider: async () => "fw_pi_offline_key_123" },
      ui: { notify: (msg, level) => notifications.push({ msg, level }) },
    };
    const env = { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" };

    const offline = await handlePiRateCommand("good offline", ctx, {
      fetchFn: async () => { throw new Error("ECONNREFUSED"); },
      env,
      cache: {},
      loadRateCore: async () => rateCore,
    });
    assert.equal(offline.ok, false);
    assert.match(offline.message, /Could not verify your Fireworks account right now/);
    assert.equal(notifications.at(-1).level, "warning");

    // Large streaming response (> 64 KiB) is cancelled early without calling text().
    let chunksPulled = 0;
    let streamCancelled = false;
    const chunkBytes = 16 * 1024;
    const stream = new ReadableStream(
      {
        pull(controller) {
          if (chunksPulled >= 20) {
            controller.close();
            return;
          }
          chunksPulled += 1;
          controller.enqueue(new Uint8Array(chunkBytes).fill(65));
        },
        cancel() {
          streamCancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const largeRes = await handlePiRateCommand("good fast", ctx, {
      fetchFn: async (url) => {
        if (url.endsWith("/verifyApiKey")) {
          return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "acct-stream" }) };
        }
        return {
          ok: true,
          status: 200,
          body: stream,
          text: async () => { throw new Error("must stream via body.getReader()"); },
        };
      },
      env,
      cache: {},
      loadRateCore: async () => rateCore,
    });
    assert.equal(largeRes.ok, true);
    assert.equal(streamCancelled, true);
    assert.equal(chunksPulled, Math.floor(rateCore.MAX_SIGNALS_RESPONSE_BYTES / chunkBytes) + 1);
  });

  it("installs rate-core.mjs alongside index.js on `pi on` so the installed copy runs standalone, and deletes on `off`", async () => {
    await withTempHome("pi-rate-install", (home) => withIsolatedProfileEnv(home, async () => {
      const settingsPath = piSettingsPath(home);
      const authPath = piAuthPath(home);
      const modelsPath = piModelsPath(home);
      const dataDir = piDataDir(home);
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, "{}\n");

      await enablePiFireworks({
        settingsPath,
        authPath,
        modelsPath,
        dataDir,
        apiKey: "fw_pi_install_key_999",
        modelId: "auto",
        catalogModelIds: ["auto"],
      });
      const extDir = piExtensionDir(settingsPath);
      assert.equal(existsSync(path.join(extDir, "rate-core.mjs")), true);
      assert.equal(existsSync(path.join(extDir, "index.js")), true);

      // Import the installed copy directly to prove `./rate-core.mjs` resolves standalone.
      const installedMod = await import(`${pathToFileURL(path.join(extDir, "index.js")).href}?t=${Date.now()}`);
      const res = await installedMod.handlePiRateCommand(
        "invalid-arg",
        {
          sessionManager: { getSessionId: () => "pi-s1" },
          modelRegistry: { getApiKeyForProvider: async () => "fw_pi_install_key_999" },
          ui: { notify() {} },
        },
        { env: {} },
      );
      assert.equal(res.ok, false);
      assert.match(res.message, /Usage: \/rate good/);

      await disablePiFireworks({ settingsPath, authPath, modelsPath, dataDir, wasEnabled: true });
      assert.equal(existsSync(extDir), false);
    }));
  });

  it("keeps .nexus-owned intact across interrupted extension removal so a retried `pi off` finishes cleanup", async () => {
    await withTempHome("pi-rate-partial-off", (home) => withIsolatedProfileEnv(home, async () => {
      const settingsPath = piSettingsPath(home);
      const authPath = piAuthPath(home);
      const modelsPath = piModelsPath(home);
      const dataDir = piDataDir(home);
      await mkdir(path.dirname(settingsPath), { recursive: true });
      const originalSettings = '{"theme":"dark"}\n';
      await writeFile(settingsPath, originalSettings);

      await enablePiFireworks({
        settingsPath,
        authPath,
        modelsPath,
        dataDir,
        apiKey: "fw_pi_partial_key_999",
        modelId: "auto",
        catalogModelIds: ["auto"],
      });
      const extDir = piExtensionDir(settingsPath);
      assert.equal(existsSync(path.join(extDir, OWNED_MARKER)), true);
      assert.equal(existsSync(path.join(extDir, "rate-core.mjs")), true);

      // Deterministic partial-removal failure (cross-platform): failing on rate-core.mjs
      // leaves .nexus-owned in place so `disablePiFireworks` still recognizes and removes extDir.
      await assert.rejects(
        removeOwnedDir(extDir, {
          removeEntry: async (target, options) => {
            if (path.basename(target) === "rate-core.mjs") throw new Error("interrupted on rate-core.mjs");
            return rm(target, options);
          },
        }),
        /interrupted on rate-core\.mjs/,
      );
      assert.equal(existsSync(path.join(extDir, OWNED_MARKER)), true);
      assert.equal(existsSync(path.join(extDir, "rate-core.mjs")), true);
      assert.equal(isNexusOwnedDir(extDir), true);

      // On POSIX (non-root), also exercise a real filesystem EACCES inside disablePiFireworks:
      // the first off fails before restoring settings.json while keeping .nexus-owned intact.
      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        const lockedDir = path.join(extDir, "zzz-locked");
        await mkdir(lockedDir, { recursive: true });
        await writeFile(path.join(lockedDir, "stub"), "locked");
        await chmod(lockedDir, 0o500);
        try {
          await assert.rejects(
            disablePiFireworks({ settingsPath, authPath, modelsPath, dataDir, home }),
          );
          assert.equal(existsSync(path.join(extDir, OWNED_MARKER)), true, "marker survives real EACCES mid-rm");
          assert.equal(isNexusOwnedDir(extDir), true);
          assert.equal(JSON.parse(await readFile(settingsPath, "utf8")).defaultProvider, "fireworks", "Pi stays routed when extension removal fails");
        } finally {
          await chmod(lockedDir, 0o700);
        }
      }

      await disablePiFireworks({ settingsPath, authPath, modelsPath, dataDir, home });
      assert.equal(existsSync(extDir), false);
      assert.equal(await readFile(settingsPath, "utf8"), originalSettings);
    }));
  });

  it("skips Pi credential lookup in NEXUS_TEST=1 test mode and respects wall-clock deadline after synchronous lookup", async () => {
    let keyLookups = 0;
    const liveCredCtx = {
      sessionManager: { getSessionId: () => "pi-test-mode-1" },
      modelRegistry: {
        getApiKeyForProvider: async () => {
          keyLookups += 1;
          throw new Error("must not query Pi credential store under NEXUS_TEST=1");
        },
      },
      ui: { notify() {} },
    };

    // Default globalThis.fetch + NEXUS_TEST=1 must return early before touching modelRegistry.
    const testModeRes = await handlePiRateCommand("good", liveCredCtx, {
      env: { NEXUS_TEST: "1" },
      loadRateCore: async () => rateCore,
    });
    assert.equal(testModeRes.ok, false);
    assert.equal(keyLookups, 0, "NEXUS_TEST=1 must not call getApiKeyForProvider");

    // Synchronous throw in getApiKeyForProvider is caught cleanly without escaping.
    const syncThrowCtx = {
      sessionManager: { getSessionId: () => "pi-sync-throw" },
      modelRegistry: {
        getApiKeyForProvider() {
          throw new Error("sync credential helper failed");
        },
      },
      ui: { notify() {} },
    };
    const syncThrowRes = await handlePiRateCommand("good", syncThrowCtx, {
      env: {},
      fetchFn: async () => { throw new Error("must not call fetch"); },
      loadRateCore: async () => rateCore,
    });
    assert.equal(syncThrowRes.ok, false);
    assert.match(syncThrowRes.message, /no Fireworks API key found/);

    // If a slow synchronous getApiKeyForProvider consumes the full timeoutMs budget,
    // handlePiRateCommand aborts before making any network calls.
    let fetchCalled = false;
    const slowSyncCtx = {
      sessionManager: { getSessionId: () => "pi-sync-budget" },
      modelRegistry: {
        getApiKeyForProvider() {
          const until = Date.now() + 25;
          while (Date.now() < until) { /* simulate synchronous subprocess wait */ }
          return "fw_test_key_000000000001";
        },
      },
      ui: { notify() {} },
    };
    const budgetExceeded = await handlePiRateCommand("good", slowSyncCtx, {
      env: {},
      timeoutMs: 10,
      fetchFn: async () => { fetchCalled = true; throw new Error("must not call fetch after budget exhausted"); },
      loadRateCore: async () => rateCore,
    });
    assert.equal(budgetExceeded.ok, false);
    assert.equal(fetchCalled, false, "must not call fetch once wall-clock budget is exhausted");
    assert.match(budgetExceeded.message, /Could not send rating right now/);
  });

  it("uses Pi's suffixed invocation name from pi.getCommands() in usage and retry copy on command collisions", async () => {
    const collidingCommands = [
      {
        name: "rate:1",
        source: "extension",
        description: "Another extension's rate command",
        sourceInfo: { path: "/other/extension/index.js" },
      },
      {
        name: "rate:2",
        source: "extension",
        description: "Rate this Pi session (good [reason] or bad [reason], $0 tokens)",
        sourceInfo: { path: "/home/user/.pi/agent/extensions/fireworks-nexus/index.js" },
      },
    ];
    let registeredSpec;
    const pi = {
      on() {},
      getCommands: () => collidingCommands,
      registerCommand(_name, spec) {
        registeredSpec = spec;
      },
    };
    assert.equal(resolvePiRateCommandName(pi), "/rate:2");

    const notifications = [];
    const ctx = {
      sessionManager: { getSessionId: () => "pi-collision-1" },
      modelRegistry: { getApiKeyForProvider: async () => "fw_test_key_000000000002" },
      ui: { notify: (msg, level) => notifications.push({ msg, level }) },
    };

    // Usage message references /rate:2 instead of plain /rate.
    const usageRes = await handlePiRateCommand("invalid", ctx, {
      env: {},
      commandName: resolvePiRateCommandName(pi),
      loadRateCore: async () => rateCore,
    });
    assert.equal(usageRes.ok, false);
    assert.match(usageRes.message, /Usage: \/rate:2 good \[reason\] or \/rate:2 bad \[reason\]/);

    // Retry message also references /rate:2.
    const retryRes = await handlePiRateCommand("good", ctx, {
      env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
      fetchFn: async () => { throw new Error("ECONNREFUSED"); },
      commandName: resolvePiRateCommandName(pi),
      loadRateCore: async () => rateCore,
    });
    assert.equal(retryRes.ok, false);
    assert.match(retryRes.message, /please try \/rate:2 again\./);

    // End-to-end via installed extension's fireworksNexus(pi) handler (with rate-core.mjs beside index.js).
    await withTempHome("pi-rate-collision-install", (home) => withIsolatedProfileEnv(home, async () => {
      const settingsPath = piSettingsPath(home);
      const authPath = piAuthPath(home);
      const modelsPath = piModelsPath(home);
      const dataDir = piDataDir(home);
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, "{}\n");
      await enablePiFireworks({
        settingsPath,
        authPath,
        modelsPath,
        dataDir,
        apiKey: "fw_test_key_000000000002",
        modelId: "auto",
        catalogModelIds: ["auto"],
      });
      const extDir = piExtensionDir(settingsPath);
      const installedIndex = path.join(extDir, "index.js");
      const installedMod = await import(`${pathToFileURL(installedIndex).href}?t=${Date.now()}`);
      const installedPi = {
        on() {},
        getCommands: () => [
          {
            name: "rate:1",
            source: "extension",
            description: "Other extension",
            sourceInfo: { path: "/other/extension/index.js" },
          },
          {
            name: "rate:2",
            source: "extension",
            description: "Other description (matched by sourceInfo.path)",
            sourceInfo: { path: installedIndex },
          },
        ],
        registerCommand(_name, spec) {
          registeredSpec = spec;
        },
      };
      installedMod.default(installedPi);
      assert.ok(registeredSpec, "installed extension registered rate command");
      const prevRatings = process.env.NEXUS_RATINGS;
      delete process.env.NEXUS_RATINGS;
      try {
        await registeredSpec.handler("invalid", ctx);
      } finally {
        if (prevRatings === undefined) delete process.env.NEXUS_RATINGS;
        else process.env.NEXUS_RATINGS = prevRatings;
      }
      assert.match(notifications.at(-1).msg, /Usage: \/rate:2 good \[reason\] or \/rate:2 bad \[reason\]/);
    }));
  });

  it("distinguishes colliding /rate commands whose paths differ only by case instead of picking an earlier case-folded match", async () => {
    await withTempHome("pi-rate-case-path", (home) => withIsolatedProfileEnv(home, async () => {
      const settingsPath = piSettingsPath(home);
      const authPath = piAuthPath(home);
      const modelsPath = piModelsPath(home);
      const dataDir = piDataDir(home);
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, "{}\n");
      await enablePiFireworks({
        settingsPath,
        authPath,
        modelsPath,
        dataDir,
        apiKey: "fw_test_key_000000000004",
        modelId: "auto",
        catalogModelIds: ["auto"],
      });
      const extDir = piExtensionDir(settingsPath);
      const installedIndex = path.join(extDir, "index.js");
      const otherCaseIndex = installedIndex.replace("fireworks-nexus", "Fireworks-Nexus");
      assert.notEqual(otherCaseIndex, installedIndex);
      const installedMod = await import(`${pathToFileURL(installedIndex).href}?t=${Date.now()}`);

      const pi = {
        getCommands: () => [
          {
            name: "rate:1",
            source: "extension",
            description: "Another extension whose path differs only by case",
            sourceInfo: { path: otherCaseIndex },
          },
          {
            name: "rate:2",
            source: "extension",
            description: "Rate this Pi session (good [reason] or bad [reason], $0 tokens)",
            sourceInfo: { path: installedIndex },
          },
        ],
      };
      assert.equal(installedMod.resolvePiRateCommandName(pi), "/rate:2");

      // Even when only the description distinguishes them (e.g. exact path isn't listed),
      // an earlier case-differing path with another description must not beat description match.
      const piCaseDiffBeforeDesc = {
        getCommands: () => [
          {
            name: "rate:1",
            source: "extension",
            description: "Another extension whose path differs only by case",
            sourceInfo: { path: otherCaseIndex },
          },
          {
            name: "rate:2",
            source: "extension",
            description: "Rate this Pi session (good [reason] or bad [reason], $0 tokens)",
            sourceInfo: { path: "/unrelated/symlink/index.js" },
          },
        ],
      };
      assert.equal(installedMod.resolvePiRateCommandName(piCaseDiffBeforeDesc), "/rate:2");
    }));
  });

  it("keeps the pre-formatUsageMessage fallback identical to rate-core.formatUsageMessage and blocks non-gateway Fireworks hosts", async () => {
    const ctx = {
      sessionManager: { getSessionId: () => "pi-parity-1" },
      modelRegistry: { getApiKeyForProvider: async () => "fw_pi_parity_key_123" },
      ui: { notify() {} },
    };
    const legacyRateCore = { ...rateCore, formatUsageMessage: undefined };
    for (const commandName of ["/rate", "rate", "", "/rate:1", "rate:1", "  /rate:1  "]) {
      const res = await handlePiRateCommand("invalid", ctx, {
        env: {},
        commandName,
        loadRateCore: async () => legacyRateCore,
      });
      assert.equal(res.ok, false);
      assert.equal(res.message, rateCore.formatUsageMessage(commandName), `fallback matches for ${JSON.stringify(commandName)}`);
    }

    let fetchCalled = false;
    const blocked = await handlePiRateCommand("good", ctx, {
      env: { NEXUS_GATEWAY_URL: "https://docs.fireworks.ai" },
      fetchFn: async () => {
        fetchCalled = true;
        throw new Error("must not send Pi API key to docs.fireworks.ai");
      },
      cache: {},
      loadRateCore: async () => rateCore,
    });
    assert.equal(blocked.ok, false);
    assert.match(blocked.message, /invalid Fireworks gateway URL.*HTTPS.*\*\.api\.fireworks\.ai.*default port 443/);
    assert.equal(fetchCalled, false);
  });

  it("restores Pi settings on `pi off` when the extensions parent directory denies traversal (EACCES)", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
    await withTempHome("pi-rate-eacces-parent", (home) => withIsolatedProfileEnv(home, async () => {
      const settingsPath = piSettingsPath(home);
      const authPath = piAuthPath(home);
      const modelsPath = piModelsPath(home);
      const dataDir = piDataDir(home);
      const extParent = path.dirname(piExtensionDir(settingsPath));
      const originalSettings = '{"theme":"dark"}\n';
      await mkdir(extParent, { recursive: true });
      await writeFile(settingsPath, originalSettings);

      // Deny traversal on extensions/ before `on` so extension install is skipped, then run `off`.
      await chmod(extParent, 0o000);
      try {
        await enablePiFireworks({
          settingsPath,
          authPath,
          modelsPath,
          dataDir,
          apiKey: "fw_test_key_000000000003",
          modelId: "auto",
          catalogModelIds: ["auto"],
        });
        assert.equal(JSON.parse(await readFile(settingsPath, "utf8")).defaultProvider, "fireworks");

        await disablePiFireworks({ settingsPath, authPath, modelsPath, dataDir, home, wasEnabled: true });
        assert.equal(await readFile(settingsPath, "utf8"), originalSettings, "settings restored even when extensions parent denies traversal");
      } finally {
        await chmod(extParent, 0o700);
      }
    }));
  });
});
