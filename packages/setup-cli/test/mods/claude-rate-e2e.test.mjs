import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { harnessCommandEnv, resolveHarnessCommand } from "../../lib/harness/detect.mjs";
import { CLAUDE_CODE_MODS_MIN_VERSION, withClaudeMods } from "../../lib/harnesses/claude/mods.mjs";
import {
  claudeRateHookCommand,
  installClaudeRateCommandWithStatus,
  withClaudeRateHook,
} from "../../lib/harnesses/claude/rate-hook.mjs";
import { compareVersions } from "../../lib/system/release-notes.mjs";
import { MOCK_API_KEY } from "../../mods/ultrafast-fireworks/hooks/rewards.mjs";
import { isolatedProfileEnv, withTempHome } from "../helpers.mjs";
import { MAX_MOD_VALIDATE_REPORT_BYTES, runBoundedCommand } from "./validate-report.mjs";

const execFileAsync = promisify(execFile);

const MOD_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../mods/ultrafast-fireworks");
const PASSTHROUGH_ENV = [
  "PATH",
  "Path",
  "PATHEXT",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "USER",
  "LOGNAME",
];

let tmuxSocketSeq = 0;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cleanHostEnv(home) {
  const base = {};
  for (const key of PASSTHROUGH_ENV) {
    if (process.env[key] !== undefined) base[key] = process.env[key];
  }
  return { ...base, ...isolatedProfileEnv(home), TERM: "xterm-256color" };
}

function shellEscape(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function lastComposerLine(screen) {
  const lines = screen.replaceAll("\u00a0", " ").split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (/^❯(?:\s|$)/.test(lines[i])) {
      return lines[i].trimEnd();
    }
  }
  return "";
}

async function readSentinelPayloads(sentinelLogPath) {
  let raw;
  try {
    raw = await readFile(sentinelLogPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  return raw.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

async function waitForCondition(check, { timeoutMs = 15_000, intervalMs = 150 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await check();
    if (last?.ok) return last;
    await sleep(intervalMs);
  }
  return last;
}

async function resolveInteractivePrerequisites(home) {
  if (process.platform === "win32") {
    return { skip: "tmux interactive E2E requires POSIX" };
  }
  const profileEnv = cleanHostEnv(home);
  const claudeBin = resolveHarnessCommand("claude", home, { env: profileEnv });
  if (!claudeBin) {
    return { skip: "claude CLI not available on PATH" };
  }
  const env = harnessCommandEnv(claudeBin, profileEnv);
  const runOpts = {
    env,
    timeoutMs: 12_000,
    killAfterMs: 2_000,
    maxBytes: MAX_MOD_VALIDATE_REPORT_BYTES,
  };
  const ver = await runBoundedCommand(claudeBin, ["--version"], runOpts);
  if (ver.error || ver.timedOut || ver.status !== 0) {
    return { skip: "claude CLI not executable" };
  }
  const version = /(\d+\.\d+\.\d+)/.exec(`${ver.stdout.toString("utf8")}\n${ver.stderr}`)?.[1] ?? "";
  if (!version || compareVersions(version, CLAUDE_CODE_MODS_MIN_VERSION) < 0) {
    return { skip: `claude ${version || "unknown"} is older than ${CLAUDE_CODE_MODS_MIN_VERSION}` };
  }
  const tmuxCheck = await runBoundedCommand("tmux", ["-V"], runOpts);
  if (tmuxCheck.error || tmuxCheck.timedOut || tmuxCheck.status !== 0) {
    return { skip: "tmux not available on PATH" };
  }
  return { claudeBin, claudeVersion: version, env };
}

async function startMockGateway() {
  const state = {
    signalMode: "ok",
    requests: [],
    signalRequests: [],
    unexpectedLlmRequests: [],
  };
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let body = null;
      if (rawBody) {
        try {
          body = JSON.parse(rawBody);
        } catch {
          body = null;
        }
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const entry = { method: req.method, path: url.pathname, headers: req.headers, body };
      state.requests.push(entry);

      if (req.method === "GET" && url.pathname === "/verifyApiKey") {
        res.writeHead(200, {
          "content-type": "application/json",
          "x-fireworks-account-id": "accounts/example-account",
        });
        res.end("{}");
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/accounts/example-account/signals:batch") {
        state.signalRequests.push(entry);
        const item = body?.signals?.[0] ?? {};
        if (state.signalMode === "reject-reason-400" && item.reason) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ message: "reason unsupported" }));
          return;
        }
        const signals = [{ signalName: "user_rating" }];
        if (item.reason && state.signalMode !== "ignore-reason-200") {
          signals.push({ signalName: "user_rating_reason" });
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ signals }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/accounts/example-account/policySettings") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ nexusFeedbackMode: "DEFAULT_ON" }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/accounts/example-account/nexusUltrafastStatus") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ featureAvailable: true, bankedDuration: "0s" }));
        return;
      }
      if (url.pathname.includes("/messages")) {
        state.unexpectedLlmRequests.push(entry);
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "unexpected llm request in /rate e2e test" } }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  const mockUrl = `http://127.0.0.1:${addr.port}`;
  return {
    mockUrl,
    state,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function withClaudeTmuxSession(
  {
    home,
    claudeBin,
    claudeVersion,
    baseEnv,
    mockUrl,
    enableMod = true,
    extraEnv = {},
    customUserRateMd = null,
    sentinelBlockMessage = null,
  },
  fn,
) {
  const workDir = path.join(home, "work");
  const claudeDir = path.join(home, ".claude");
  const settingsPath = path.join(claudeDir, "settings.json");
  const sentinelLogPath = path.join(home, "user-prompt-submit.log");
  const sentinelScriptPath = path.join(home, "sentinel-hook.mjs");
  const socketName = `nexus-rate-e2e-${process.pid}-${++tmuxSocketSeq}`;
  const sessionName = "claude";

  await mkdir(workDir, { recursive: true });
  await mkdir(claudeDir, { recursive: true });

  const sentinelSource = [
    `import { appendFileSync } from "node:fs";`,
    `let data = "";`,
    `process.stdin.on("data", (chunk) => { data += chunk; });`,
    `process.stdin.on("end", () => {`,
    `  appendFileSync(${JSON.stringify(sentinelLogPath)}, data.trim() + "\\n");`,
    sentinelBlockMessage
      ? `  process.stdout.write(JSON.stringify({ decision: "block", reason: ${JSON.stringify(sentinelBlockMessage)} }) + "\\n");`
      : "",
    `});`,
  ].join("\n");
  await writeFile(sentinelScriptPath, sentinelSource, "utf8");

  await writeFile(
    path.join(home, ".claude.json"),
    JSON.stringify({
      hasCompletedOnboarding: true,
      lastOnboardingVersion: claudeVersion,
      projects: {
        [workDir]: {
          hasTrustDialogAccepted: true,
          hasCompletedProjectOnboarding: true,
        },
      },
    }),
    "utf8",
  );

  let settings = {
    model: "auto",
    env: {
      ANTHROPIC_BASE_URL: mockUrl,
      ANTHROPIC_AUTH_TOKEN: "fw_synthetic_test_key_000000000000",
      // NEXUS_TEST=1 is required for onRateCommand to honor loopback NEXUS_ULTRAFAST_MOCK_URL.
      NEXUS_TEST: "1",
      NEXUS_ULTRAFAST_MOCK_URL: mockUrl,
      // Loopback gateway URL is rejected by claude-rate-hook.mjs without hitting api.fireworks.ai.
      NEXUS_GATEWAY_URL: mockUrl,
      ...extraEnv,
    },
  };
  settings = withClaudeMods(settings, { enabled: enableMod, modDir: MOD_DIR });
  settings = withClaudeRateHook(settings, { command: claudeRateHookCommand({ settingsPath }) });
  settings.hooks.UserPromptSubmit.unshift({
    hooks: [{ type: "command", command: `${shellEscape(process.execPath)} ${shellEscape(sentinelScriptPath)}`, timeout: 5 }],
  });
  await writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");

  if (customUserRateMd !== null) {
    const ratePath = path.join(claudeDir, "commands", "rate.md");
    await mkdir(path.dirname(ratePath), { recursive: true });
    await writeFile(ratePath, customUserRateMd, "utf8");
  } else {
    const installed = await installClaudeRateCommandWithStatus(settingsPath, { home, env: baseEnv });
    assert.equal(installed.managed, true);
  }

  const runTmux = (args) => execFileAsync("tmux", ["-L", socketName, ...args], {
    env: baseEnv,
    timeout: 10_000,
  });
  const capture = async () => (await runTmux(["capture-pane", "-t", sessionName, "-p", "-S", "-80"])).stdout;

  const childEnvAssignments = [
    `HOME=${shellEscape(home)}`,
    `TERM=xterm-256color`,
    `DISABLE_AUTOUPDATER=1`,
    `DISABLE_TELEMETRY=1`,
    `DISABLE_ERROR_REPORTING=1`,
    `DO_NOT_TRACK=1`,
    `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`,
    ...(enableMod ? [`CLAUDE_CODE_PLUGIN_DIRS=${shellEscape(MOD_DIR)}`] : []),
    `NEXUS_TEST=1`,
    `NEXUS_ULTRAFAST_MOCK_URL=${shellEscape(mockUrl)}`,
    `NEXUS_GATEWAY_URL=${shellEscape(mockUrl)}`,
    ...Object.entries(extraEnv).map(([key, value]) => `${key}=${shellEscape(value)}`),
  ];
  const launchCmd = [
    "env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT -u CLAUDE_CONFIG_DIR -u CLAUDE_CODE_PLUGIN_DIRS -u FIREWORKS_API_KEY -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_CUSTOM_HEADERS -u ANTHROPIC_BASE_URL",
    ...childEnvAssignments,
    `${shellEscape(claudeBin)} --model auto`,
  ].join(" ");

  try {
    await runTmux(["new-session", "-d", "-s", sessionName, "-x", "120", "-y", "36", "-c", workDir, launchCmd]);

    const ready = await waitForCondition(async () => {
      const screen = await capture();
      if (/Yes, I trust this folder|trust this folder/i.test(screen)) {
        await runTmux(["send-keys", "-t", sessionName, "Enter"]);
        return { ok: false, screen };
      }
      return {
        ok: lastComposerLine(screen) === "❯" && !/Yes, I trust/i.test(screen),
        screen,
      };
    }, { timeoutMs: 20_000, intervalMs: 200 });
    assert.equal(ready?.ok, true, `Claude Code did not reach interactive prompt:\n${ready?.screen ?? ""}`);

    await fn({
      capture,
      readSentinelPayloads: () => readSentinelPayloads(sentinelLogPath),
      sendLiteral: (text) => runTmux(["send-keys", "-t", sessionName, "-l", text]),
      sendKey: (key) => runTmux(["send-keys", "-t", sessionName, key]),
      waitForModLoaded: async () => {
        await runTmux(["send-keys", "-t", sessionName, "-l", "/ultrafast-demo stop"]);
        await sleep(150);
        await runTmux(["send-keys", "-t", sessionName, "Enter"]);
        const loaded = await waitForCondition(async () => {
          const screen = await capture();
          return { ok: screen.includes("Stopped.") && lastComposerLine(screen) === "❯", screen };
        }, { timeoutMs: 10_000, intervalMs: 150 });
        assert.equal(loaded?.ok, true, `ultrafast-fireworks mod did not finish session.start:\n${loaded?.screen ?? ""}`);
      },
      clearComposer: async () => {
        await runTmux(["send-keys", "-t", sessionName, "C-u"]);
        const cleared = await waitForCondition(async () => {
          const screen = await capture();
          return { ok: lastComposerLine(screen) === "❯", screen };
        }, { timeoutMs: 4_000, intervalMs: 100 });
        assert.equal(cleared?.ok, true, `Failed to clear composer:\n${cleared?.screen ?? ""}`);
      },
    });
  } finally {
    await runTmux(["kill-server"]).catch(() => {});
  }
}

describe("Claude Code interactive /rate E2E through ultrafast-fireworks command.run", () => {
  it("submits /rate with reason, handles bare /rate usage, retries without reason on 400, and always leaves the composer empty", async (t) => {
    await withTempHome("mod-claude-rate-e2e-main-", async (home) => {
      const prereq = await resolveInteractivePrerequisites(home);
      if (prereq.skip) {
        t.skip(prereq.skip);
        return;
      }
      const gateway = await startMockGateway();
      try {
        await withClaudeTmuxSession(
          {
            home,
            claudeBin: prereq.claudeBin,
            claudeVersion: prereq.claudeVersion,
            baseEnv: prereq.env,
            mockUrl: gateway.mockUrl,
          },
          async (tui) => {
            await tui.waitForModLoaded();

            // 1. /rate good with reason: single POST, clean transcript output, empty composer.
            await tui.sendLiteral("/rate good fast and clean");
            await sleep(150);
            await tui.sendKey("Enter");

            const afterGood = await waitForCondition(async () => {
              const screen = await tui.capture();
              return {
                ok: gateway.state.signalRequests.length >= 1
                  && screen.includes("Rating and feedback recorded ($0 tokens)."),
                screen,
              };
            }, { timeoutMs: 10_000, intervalMs: 150 });
            assert.equal(afterGood?.ok, true, `Expected /rate good confirmation:\n${afterGood?.screen ?? ""}`);
            assert.doesNotMatch(afterGood.screen, /UserPromptSubmit operation blocked by hook/);
            assert.equal(gateway.state.signalRequests.length, 1);
            assert.equal(gateway.state.signalRequests[0].headers["x-api-key"], MOCK_API_KEY);
            const firstSignal = gateway.state.signalRequests[0].body.signals[0];
            assert.equal(firstSignal.grade, "good");
            assert.equal(firstSignal.reason, "fast and clean");
            assert.match(firstSignal.session_id, /^[A-Za-z0-9._:-]+$/);
            assert.equal((await tui.readSentinelPayloads()).length, 0);
            assert.equal(gateway.state.unexpectedLlmRequests.length, 0);

            // Typing into the composer after /rate must NOT append to a restored "/rate good ...".
            await sleep(350);
            await tui.sendLiteral("NEXT_ONE");
            const typedOne = await waitForCondition(async () => {
              const screen = await tui.capture();
              return { ok: lastComposerLine(screen) === "❯ NEXT_ONE", screen };
            }, { timeoutMs: 4_000, intervalMs: 100 });
            assert.equal(
              typedOne?.ok,
              true,
              `Composer was not empty after /rate good; got "${lastComposerLine(typedOne?.screen ?? "")}"\n${typedOne?.screen ?? ""}`,
            );

            // Under NEXUS_TEST=1 (required for loopback mock routing), onRateCommand skips disk persistence;
            // production feedback-state.json persistence is covered in test/mods/ultrafast-feedback.test.mjs.
            await tui.clearComposer();

            // 2. Bare /rate: returns usage without hitting signals:batch or UserPromptSubmit, leaves composer empty.
            await tui.sendLiteral("/rate");
            await sleep(150);
            await tui.sendKey("Enter");
            const afterBare = await waitForCondition(async () => {
              const screen = await tui.capture();
              return {
                ok: screen.includes("Usage: /rate good [reason] or /rate bad [reason]"),
                screen,
              };
            }, { timeoutMs: 8_000, intervalMs: 150 });
            assert.equal(afterBare?.ok, true, `Expected /rate usage output:\n${afterBare?.screen ?? ""}`);
            assert.equal(gateway.state.signalRequests.length, 1);
            assert.equal((await tui.readSentinelPayloads()).length, 0);
            assert.equal(gateway.state.unexpectedLlmRequests.length, 0);

            await sleep(350);
            await tui.sendLiteral("NEXT_TWO");
            const typedTwo = await waitForCondition(async () => {
              const screen = await tui.capture();
              return { ok: lastComposerLine(screen) === "❯ NEXT_TWO", screen };
            }, { timeoutMs: 4_000, intervalMs: 100 });
            assert.equal(
              typedTwo?.ok,
              true,
              `Composer was not empty after bare /rate; got "${lastComposerLine(typedTwo?.screen ?? "")}"`,
            );
            await tui.clearComposer();

            // 3. /rate bad with reason rejected (400): retries without reason using same external_event_id, leaves composer empty.
            gateway.state.signalMode = "reject-reason-400";
            await tui.sendLiteral("/rate bad needs work");
            await sleep(150);
            await tui.sendKey("Enter");
            const afterFallback = await waitForCondition(async () => {
              const screen = await tui.capture();
              return {
                ok: gateway.state.signalRequests.length >= 3
                  && screen.includes("feedback text is not enabled for this account"),
                screen,
              };
            }, { timeoutMs: 10_000, intervalMs: 150 });
            assert.equal(afterFallback?.ok, true, `Expected fallback confirmation:\n${afterFallback?.screen ?? ""}`);
            assert.equal(gateway.state.signalRequests.length, 3);
            const attempt1 = gateway.state.signalRequests[1].body.signals[0];
            const attempt2 = gateway.state.signalRequests[2].body.signals[0];
            assert.equal(attempt1.grade, "bad");
            assert.equal(attempt1.reason, "needs work");
            assert.equal(attempt2.grade, "bad");
            assert.equal(attempt2.reason, undefined);
            assert.equal(typeof attempt1.external_event_id, "string");
            assert.ok(attempt1.external_event_id.length > 0);
            assert.equal(attempt1.external_event_id, attempt2.external_event_id);
            assert.equal((await tui.readSentinelPayloads()).length, 0);
            assert.equal(gateway.state.unexpectedLlmRequests.length, 0);

            await sleep(350);
            await tui.sendLiteral("NEXT_THREE");
            const typedThree = await waitForCondition(async () => {
              const screen = await tui.capture();
              return { ok: lastComposerLine(screen) === "❯ NEXT_THREE", screen };
            }, { timeoutMs: 4_000, intervalMs: 100 });
            assert.equal(
              typedThree?.ok,
              true,
              `Composer was not empty after /rate bad fallback; got "${lastComposerLine(typedThree?.screen ?? "")}"`,
            );
            await tui.clearComposer();

            // 4. Autocomplete /rat + Tab -> /rate  + "good" + Enter also clears the composer cleanly.
            gateway.state.signalMode = "ok";
            await tui.sendLiteral("/rat");
            await sleep(200);
            await tui.sendKey("Tab");
            const completed = await waitForCondition(async () => {
              const screen = await tui.capture();
              return { ok: /^❯ \/rate\b/.test(lastComposerLine(screen)), screen };
            }, { timeoutMs: 4_000, intervalMs: 100 });
            assert.equal(completed?.ok, true, `Expected /rat Tab autocomplete to fill /rate:\n${completed?.screen ?? ""}`);
            const completedLine = lastComposerLine(completed.screen);
            await tui.sendLiteral(completedLine.endsWith(" ") ? "good" : " good");
            await sleep(150);
            await tui.sendKey("Enter");
            const afterTab = await waitForCondition(async () => {
              const screen = await tui.capture();
              return { ok: gateway.state.signalRequests.length >= 4, screen };
            }, { timeoutMs: 10_000, intervalMs: 150 });
            assert.equal(afterTab?.ok, true, `Expected /rate good after Tab autocomplete:\n${afterTab?.screen ?? ""}`);
            assert.equal(gateway.state.signalRequests[3].body.signals[0].grade, "good");
            assert.equal((await tui.readSentinelPayloads()).length, 0);
            await sleep(350);
            await tui.sendLiteral("NEXT_FOUR");
            const typedFour = await waitForCondition(async () => {
              const screen = await tui.capture();
              return { ok: lastComposerLine(screen) === "❯ NEXT_FOUR", screen };
            }, { timeoutMs: 4_000, intervalMs: 100 });
            assert.equal(
              typedFour?.ok,
              true,
              `Composer was not empty after Tab-completed /rate; got "${lastComposerLine(typedFour?.screen ?? "")}"`,
            );
          },
        );
      } finally {
        await gateway.close();
      }
    });
  });

  it("keeps bin/claude-rate-hook.mjs working as fallback when the ultrafast-fireworks mod is not loaded", async (t) => {
    await withTempHome("mod-claude-rate-e2e-fallback-", async (home) => {
      const prereq = await resolveInteractivePrerequisites(home);
      if (prereq.skip) {
        t.skip(prereq.skip);
        return;
      }
      const gateway = await startMockGateway();
      try {
        await withClaudeTmuxSession(
          {
            home,
            claudeBin: prereq.claudeBin,
            claudeVersion: prereq.claudeVersion,
            baseEnv: prereq.env,
            mockUrl: gateway.mockUrl,
            enableMod: false,
          },
          async (tui) => {
            await sleep(400);
            await tui.sendLiteral("/rate");
            await sleep(150);
            await tui.sendKey("Enter");
            const fallbackBlocked = await waitForCondition(async () => {
              const payloads = await tui.readSentinelPayloads();
              const screen = await tui.capture();
              return {
                ok: payloads.length >= 1
                  && screen.includes("Usage: /rate good [reason] or /rate bad [reason]"),
                screen,
              };
            }, { timeoutMs: 10_000, intervalMs: 150 });
            assert.equal(
              fallbackBlocked?.ok,
              true,
              `Expected fallback claude-rate-hook.mjs to handle /rate when mod is disabled:\n${fallbackBlocked?.screen ?? ""}`,
            );
            assert.equal(gateway.state.unexpectedLlmRequests.length, 0);
          },
        );
      } finally {
        await gateway.close();
      }
    });
  });

  it("passes /rate through untouched when commands/rate.md is user-owned or NEXUS_RATINGS=0", async (t) => {
    await withTempHome("mod-claude-rate-e2e-override-", async (home) => {
      const prereq = await resolveInteractivePrerequisites(home);
      if (prereq.skip) {
        t.skip(prereq.skip);
        return;
      }
      const gateway = await startMockGateway();
      try {
        // 1. User-owned ~/.claude/commands/rate.md without Nexus marker -> mod calls next(e).
        await withClaudeTmuxSession(
          {
            home,
            claudeBin: prereq.claudeBin,
            claudeVersion: prereq.claudeVersion,
            baseEnv: prereq.env,
            mockUrl: gateway.mockUrl,
            customUserRateMd: "---\ndescription: Custom user rate\n---\nCUSTOM_USER_RATE_BODY $ARGUMENTS\n",
            sentinelBlockMessage: "SENTINEL_SAW_CUSTOM_RATE",
          },
          async (tui) => {
            await tui.waitForModLoaded();
            await tui.sendLiteral("/rate custom-arg");
            await sleep(150);
            await tui.sendKey("Enter");
            const passedThrough = await waitForCondition(async () => {
              const payloads = await tui.readSentinelPayloads();
              const screen = await tui.capture();
              return { ok: payloads.length >= 1 && screen.includes("SENTINEL_SAW_CUSTOM_RATE"), screen, payloads };
            }, { timeoutMs: 10_000, intervalMs: 150 });
            assert.equal(passedThrough?.ok, true, `Expected user-owned /rate pass-through:\n${passedThrough?.screen ?? ""}`);
            assert.equal(gateway.state.signalRequests.length, 0);
          },
        );
      } finally {
        await gateway.close();
      }
    });

    await withTempHome("mod-claude-rate-e2e-disabled-", async (home) => {
      const prereq = await resolveInteractivePrerequisites(home);
      if (prereq.skip) {
        t.skip(prereq.skip);
        return;
      }
      const gateway = await startMockGateway();
      try {
        // 2. NEXUS_RATINGS=0 -> mod calls next(e) and submits no rating.
        await withClaudeTmuxSession(
          {
            home,
            claudeBin: prereq.claudeBin,
            claudeVersion: prereq.claudeVersion,
            baseEnv: prereq.env,
            mockUrl: gateway.mockUrl,
            extraEnv: { NEXUS_RATINGS: "0" },
            sentinelBlockMessage: "SENTINEL_SAW_DISABLED_RATE",
          },
          async (tui) => {
            await tui.waitForModLoaded();
            await tui.sendLiteral("/rate good");
            await sleep(150);
            await tui.sendKey("Enter");
            const passedThrough = await waitForCondition(async () => {
              const payloads = await tui.readSentinelPayloads();
              const screen = await tui.capture();
              return { ok: payloads.length >= 1 && screen.includes("SENTINEL_SAW_DISABLED_RATE"), screen, payloads };
            }, { timeoutMs: 10_000, intervalMs: 150 });
            assert.equal(passedThrough?.ok, true, `Expected NEXUS_RATINGS=0 pass-through:\n${passedThrough?.screen ?? ""}`);
            assert.equal(gateway.state.signalRequests.length, 0);
          },
        );
      } finally {
        await gateway.close();
      }
    });
  });

  it("readSentinelPayloads returns [] only on ENOENT and throws on malformed JSON or non-ENOENT read errors", async () => {
    await withTempHome("mod-claude-rate-e2e-sentinel-", async (home) => {
      const missingPath = path.join(home, "missing.log");
      assert.deepEqual(await readSentinelPayloads(missingPath), []);

      const validPath = path.join(home, "valid.log");
      await writeFile(validPath, `${JSON.stringify({ prompt: "/rate good" })}\n\n${JSON.stringify({ prompt: "/rate bad" })}\n`, "utf8");
      assert.deepEqual(await readSentinelPayloads(validPath), [
        { prompt: "/rate good" },
        { prompt: "/rate bad" },
      ]);

      const malformedPath = path.join(home, "malformed.log");
      await writeFile(malformedPath, `${JSON.stringify({ prompt: "/rate good" })}\n{"prompt":\n`, "utf8");
      await assert.rejects(() => readSentinelPayloads(malformedPath), SyntaxError);

      await assert.rejects(() => readSentinelPayloads(home), { code: "EISDIR" });
    });
  });
});
