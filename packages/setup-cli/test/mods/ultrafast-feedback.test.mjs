import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import * as nodeModule from "node:module";
import path from "node:path";
import process from "node:process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { GLOBAL_CONFIG_MAX_BYTES, globalConfigPath, writeGlobalConfig } from "../../lib/config/global-config.mjs";
import { loadAccountFeedback } from "../../lib/fireworks/account-policy.mjs";
import { RESIDENCY_INFERENCE_ORIGINS } from "../../lib/fireworks/residency-regions.mjs";
import { claudeKeyHelperCommand } from "../../lib/harnesses/claude/key-helper.mjs";
import { writeMintedKeyState } from "../../lib/keys/mint-api-key.mjs";
import { plaintextSecretPath } from "../../lib/keys/plaintext-secret-store.mjs";
import { writeKeyStorageCache } from "../../lib/keys/storage-cache.mjs";
import {
  feedbackStateLockPath,
  loadFeedbackMode,
  readFeedbackState,
  recordClaudeSessionRated,
  withFeedbackStateLock,
} from "../../lib/ratings/feedback-store.mjs";
import { isolatedProfileEnv, withTempHome } from "../helpers.mjs";
import {
  FEEDBACK_BANNER_HEADLINE,
  FEEDBACK_HOTKEY_PAUSE_MS,
  FEEDBACK_PROMPT_HINT,
  FEEDBACK_RATED_FLASH_MS,
  FEEDBACK_STATE_FILE,
  FEEDBACK_STATE_LOCK_STALE_MS,
  FEEDBACK_SUBMIT_TIMEOUT_MS,
  FEEDBACK_WATCH_INTERVAL_MS,
  FEEDBACK_WATCH_MAX_MS,
  MAX_FEEDBACK_CONFIG_BYTES,
  RATE_COMMAND_MARKER,
  applyActiveFeedbackNudge,
  applyFeedbackDismissed,
  applyFeedbackRated,
  bumpFeedbackGeneration,
  claimAndPersistFeedbackPrompt,
  evaluateActiveFeedbackNudge,
  feedbackConversationSeen,
  feedbackSessionEnded,
  formatFeedbackRatedNotice,
  formatFeedbackSubmitError,
  isCountableFeedbackTurn,
  isFeedbackBannerSuppressed,
  isModFsNotFoundError,
  isNexusRateCommandActive,
  isRatePromptText,
  newFeedbackLifecycle,
  newFeedbackSession,
  normalizeFeedbackGatewayUrl,
  normalizeFeedbackState,
  parseFeedbackHotkeyAction,
  persistModFeedbackDismissed,
  persistModFeedbackRated,
  pickFeedbackTurnTarget,
  readModFeedbackSettings,
  readModFeedbackState,
  recordAbovePromptRender,
  refreshModFeedbackNudgePublishedAt,
  resetFeedbackSurveyCounter,
  resolveFeedbackActionHint,
  resolveFeedbackModelIsAuto,
  shouldClearBannerOnPromptSubmit,
  showsFeedbackPrompt,
  submitFeedbackRating,
  writeModFeedbackStateAtomic,
} from "../../mods/ultrafast-fireworks/hooks/feedback.mjs";
import * as feedbackMod from "../../mods/ultrafast-fireworks/hooks/feedback.mjs";
import { feedbackPolicyScope } from "../../mods/ultrafast-fireworks/hooks/feedback-policy.mjs";
import { createFeedbackHooks } from "../../mods/ultrafast-fireworks/hooks/feedback-hooks.mjs";
import * as framesMod from "../../mods/ultrafast-fireworks/hooks/frames.mjs";
import * as rewardsMod from "../../mods/ultrafast-fireworks/hooks/rewards.mjs";
import { fireworksKeyFromEnv } from "../../mods/ultrafast-fireworks/hooks/rewards.mjs";
import * as sessionMod from "../../mods/ultrafast-fireworks/hooks/session.mjs";
import { sessionModel } from "../../mods/ultrafast-fireworks/hooks/session.mjs";

const REGISTER_TSX_URL = new URL("../../mods/ultrafast-fireworks/hooks/register.tsx", import.meta.url);
const ULTRAFAST_MOD_DIR = fileURLToPath(new URL("../../mods/ultrafast-fireworks", import.meta.url));
const execFileAsync = promisify(execFile);

function createJsxNode(type, props, ...children) {
  const flatChildren = [];
  const pushChild = (child) => {
    if (child === null || child === undefined || typeof child === "boolean") return;
    if (Array.isArray(child)) {
      for (const item of child) pushChild(item);
      return;
    }
    flatChildren.push(child);
  };
  for (const child of children) pushChild(child);
  return { type, props: props ?? {}, children: flatChildren };
}

function cleanJsxText(raw) {
  const lines = raw.split(/\r\n|\n|\r/);
  const cleaned = [];
  for (let idx = 0; idx < lines.length; idx += 1) {
    let line = lines[idx].replace(/\t/g, " ");
    if (idx > 0) line = line.trimStart();
    if (idx < lines.length - 1) line = line.trimEnd();
    if (line.length > 0) cleaned.push(line);
  }
  return cleaned.join(" ");
}

function isJsxElementStart(source, pos, prevNonWs, prevTwoNonWs, prevWord) {
  if (source[pos] !== "<") return false;
  if (!/^<[A-Z][A-Za-z0-9]*(?=[\s>/])/.test(source.slice(pos))) return false;
  if (prevNonWs === "" || "([,?:=&|!;{".includes(prevNonWs) || prevTwoNonWs === "=>") return true;
  return prevWord === "return";
}

function scanJsUntilCloseBrace(source, startIdx) {
  let out = "";
  let i = startIdx;
  let prevNonWs = "";
  let prevTwoNonWs = "";
  let prevWord = "";
  let afterWs = false;
  const recordToken = (ch) => {
    if (/\s/.test(ch)) {
      afterWs = true;
      return;
    }
    prevTwoNonWs = (prevNonWs + ch).slice(-2);
    prevNonWs = ch;
    if (/[A-Za-z0-9_$]/.test(ch)) {
      prevWord = afterWs ? ch : prevWord + ch;
    } else {
      prevWord = "";
    }
    afterWs = false;
  };
  while (i < source.length) {
    const ch = source[i];
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < source.length) {
        const c = source[i];
        out += c;
        i += 1;
        if (c === "\\" && i < source.length) {
          out += source[i];
          i += 1;
        } else if (c === quote) {
          break;
        }
      }
      prevNonWs = quote;
      prevTwoNonWs = quote;
      prevWord = "";
      afterWs = false;
      continue;
    }
    if (ch === "`") {
      out += ch;
      i += 1;
      while (i < source.length) {
        const c = source[i];
        if (c === "\\" && i + 1 < source.length) {
          out += source.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (c === "$" && source[i + 1] === "{") {
          out += "${";
          const nested = scanJsUntilCloseBrace(source, i + 2);
          out += `${nested.code}}`;
          i = nested.end;
          continue;
        }
        out += c;
        i += 1;
        if (c === "`") break;
      }
      prevNonWs = "`";
      prevTwoNonWs = "`";
      prevWord = "";
      afterWs = false;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      const nl = source.indexOf("\n", i);
      const end = nl < 0 ? source.length : nl + 1;
      out += source.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const close = source.indexOf("*/", i + 2);
      if (close < 0) throw new Error("Unterminated block comment in JSX expression");
      out += source.slice(i, close + 2);
      i = close + 2;
      continue;
    }
    if (ch === "{") {
      const nested = scanJsUntilCloseBrace(source, i + 1);
      out += `{${nested.code}}`;
      i = nested.end;
      prevNonWs = "}";
      prevTwoNonWs = "}";
      prevWord = "";
      afterWs = false;
      continue;
    }
    if (ch === "}") {
      return { code: out, end: i + 1 };
    }
    if (ch === "<" && isJsxElementStart(source, i, prevNonWs, prevTwoNonWs, prevWord)) {
      const elem = parseJsxElement(source, i);
      out += elem.code;
      i = elem.end;
      prevNonWs = ")";
      prevTwoNonWs = ")";
      prevWord = "";
      afterWs = false;
      continue;
    }
    out += ch;
    recordToken(ch);
    i += 1;
  }
  throw new Error("Unterminated JSX expression in register.tsx");
}

function parseJsxElement(source, startIdx) {
  const openMatch = /^<([A-Z][A-Za-z0-9]*)(?=[\s>/])/.exec(source.slice(startIdx));
  if (!openMatch) {
    throw new Error(`Expected JSX opening tag at index ${startIdx}`);
  }
  const tag = openMatch[1];
  let i = startIdx + openMatch[0].length;
  const propEntries = [];
  let selfClosing = false;

  while (i < source.length) {
    while (i < source.length && /\s/.test(source[i])) i += 1;
    if (source[i] === "/" && source[i + 1] === ">") {
      selfClosing = true;
      i += 2;
      break;
    }
    if (source[i] === ">") {
      i += 1;
      break;
    }
    const attrMatch = /^([A-Za-z_][A-Za-z0-9_-]*)/.exec(source.slice(i));
    if (!attrMatch) {
      throw new Error(`Unexpected token in <${tag}> props at index ${i}`);
    }
    const attrName = attrMatch[1];
    i += attrMatch[0].length;
    while (i < source.length && /\s/.test(source[i])) i += 1;
    if (source[i] !== "=") {
      propEntries.push(`${JSON.stringify(attrName)}: true`);
      continue;
    }
    i += 1;
    while (i < source.length && /\s/.test(source[i])) i += 1;
    if (source[i] === '"' || source[i] === "'") {
      const quote = source[i];
      const endQuote = source.indexOf(quote, i + 1);
      if (endQuote < 0) throw new Error(`Unterminated string prop ${attrName} on <${tag}>`);
      propEntries.push(`${JSON.stringify(attrName)}: ${JSON.stringify(source.slice(i + 1, endQuote))}`);
      i = endQuote + 1;
    } else if (source[i] === "{") {
      const expr = scanJsUntilCloseBrace(source, i + 1);
      propEntries.push(`${JSON.stringify(attrName)}: (${expr.code})`);
      i = expr.end;
    } else {
      throw new Error(`Unsupported prop value for ${attrName} on <${tag}>`);
    }
  }

  const propsCode = propEntries.length > 0 ? `{ ${propEntries.join(", ")} }` : "null";
  if (selfClosing) {
    return { code: `__h(${tag}, ${propsCode})`, end: i };
  }

  const childCodes = [];
  let textStart = i;
  const flushText = (textEnd) => {
    if (textEnd <= textStart) return;
    const text = cleanJsxText(source.slice(textStart, textEnd));
    if (text.length > 0) childCodes.push(JSON.stringify(text));
  };

  while (i < source.length) {
    if (source[i] === "<" && source[i + 1] === "/") {
      flushText(i);
      const closeMatch = /^<\/([A-Z][A-Za-z0-9]*)\s*>/.exec(source.slice(i));
      if (!closeMatch || closeMatch[1] !== tag) {
        throw new Error(`Mismatched closing tag for <${tag}> at index ${i}`);
      }
      i += closeMatch[0].length;
      const args = [tag, propsCode, ...childCodes];
      return { code: `__h(${args.join(", ")})`, end: i };
    }
    if (source[i] === "<") {
      flushText(i);
      const child = parseJsxElement(source, i);
      childCodes.push(child.code);
      i = child.end;
      textStart = i;
      continue;
    }
    if (source[i] === "{") {
      flushText(i);
      const expr = scanJsUntilCloseBrace(source, i + 1);
      const stripped = expr.code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "").trim();
      if (stripped.length > 0) childCodes.push(`(${expr.code})`);
      i = expr.end;
      textStart = i;
      continue;
    }
    i += 1;
  }
  throw new Error(`Unclosed <${tag}> JSX element in register.tsx`);
}

function compileRegisterJsxReturnBlocks(source) {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const match = /\breturn\s*(?:\(\s*)?<Box(?=\s|[>/])/.exec(source.slice(i));
    if (!match) {
      out += source.slice(i);
      break;
    }
    const tagStart = i + match.index + match[0].lastIndexOf("<Box");
    out += source.slice(i, tagStart);
    const compiled = parseJsxElement(source, tagStart);
    out += compiled.code;
    i = compiled.end;
  }
  return out;
}

function renderJsxText(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object" || !Array.isArray(node.children)) return "";
  return node.children.map(renderJsxText).join("");
}

async function loadRegisterModule({
  atom,
  read,
  update,
  createFeedbackHooks: createFeedbackHooksImpl,
  overrides = {},
}) {
  assert.equal(
    typeof nodeModule.stripTypeScriptTypes,
    "function",
    "Node stripTypeScriptTypes is required to load register.tsx",
  );
  const raw = await readFile(REGISTER_TSX_URL, "utf8");
  const withoutImports = raw.replace(/^import\b[\s\S]*?\bfrom\s+['"][^'"]+['"];?\s*$/gm, "");
  const withoutExport = withoutImports.replace(/^export\s+const\s+register\b/m, "const register");
  const compiledJsx = compileRegisterJsxReturnBlocks(withoutExport);
  const js = nodeModule.stripTypeScriptTypes(compiledJsx);
  const bindings = {
    __h: createJsxNode,
    atom,
    read,
    update,
    createFeedbackHooks: createFeedbackHooksImpl,
    ...framesMod,
    ...feedbackMod,
    ...rewardsMod,
    ...sessionMod,
    ...overrides,
  };
  const keys = Object.keys(bindings);
  const values = keys.map((key) => bindings[key]);
  const factory = new Function(...keys, `${js}\nreturn { register, feedbackHost };`);
  return factory(...values);
}

const NOW = new Date(2026, 5, 15, 9, 0, 0, 0).getTime();

function makeDiskModFs() {
  let nextVersion = 2;
  const versions = new Map();
  return {
    async read(filePath) {
      return readFile(filePath, "utf8");
    },
    async stat(filePath) {
      try {
        const info = await lstat(filePath);
        return {
          kind: info.isDirectory() ? "dir" : info.isFile() ? "file" : "other",
          size: info.size,
          mtimeMs: info.mtimeMs,
          isLink: info.isSymbolicLink(),
          version: versions.get(filePath) ?? 1,
        };
      } catch (error) {
        if (error?.code === "ENOENT") {
          const rpcErr = new Error(`nexus-ultrafast: $.fs.stat(${filePath}) failed: ENOENT`);
          rpcErr.name = "HooksError";
          throw rpcErr;
        }
        throw error;
      }
    },
    async exists(filePath) {
      try {
        await lstat(filePath);
        return true;
      } catch (error) {
        if (error?.code === "ENOENT") return false;
        throw error;
      }
    },
    async write(filePath, data, options) {
      await mkdir(path.dirname(filePath), { recursive: true });
      if (options?.ifVersion === 0) {
        try {
          const handle = await open(
            filePath,
            fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
            0o600,
          );
          try {
            await handle.writeFile(data, "utf8");
          } finally {
            await handle.close();
          }
          const version = nextVersion++;
          versions.set(filePath, version);
          return { isSet: true, version };
        } catch (error) {
          if (error?.code === "EEXIST") {
            return { isSet: false, version: versions.get(filePath) ?? 1 };
          }
          throw error;
        }
      }
      if (options?.ifVersion !== undefined) {
        let current = versions.get(filePath) ?? 0;
        if (current === 0) {
          try {
            await lstat(filePath);
            current = 1;
          } catch {}
        }
        if (current !== options.ifVersion) {
          return { isSet: false, version: current };
        }
      }
      await writeFile(filePath, data, "utf8");
      const version = nextVersion++;
      versions.set(filePath, version);
      return { isSet: true, version };
    },
    async rename(from, to) {
      await mkdir(path.dirname(to), { recursive: true });
      await rename(from, to);
      versions.delete(from);
      versions.set(to, nextVersion++);
    },
    async remove(filePath, options) {
      if (options?.ifVersion !== undefined) {
        let current = versions.get(filePath) ?? 0;
        if (current === 0) {
          try {
            await lstat(filePath);
            current = 1;
          } catch {}
        }
        if (current !== options.ifVersion) {
          return { isDeleted: false, version: current };
        }
      }
      try {
        await unlink(filePath);
        versions.delete(filePath);
        return { isDeleted: true, version: 0 };
      } catch (error) {
        if (error?.code === "ENOENT") return { isDeleted: false, version: 0 };
        throw error;
      }
    },
  };
}

function createFakeFeedbackEngine({
  home,
  now = NOW,
  sessionId = "sess-1",
  model = "auto",
  env = {},
  settings = {},
  fetchImpl = async () => ({ ok: true, status: 200, headers: new Headers() }),
  atoms = new Map(),
  bannerTimerActive = () => false,
  omitFsStat = false,
  omitFsRename = false,
  omitFsRemove = false,
  omitFsExists = false,
  sessionModelRead,
  userKeyImpl,
} = {}) {
  let clockNow = now;
  let currentSessionId = sessionId;
  let currentModel = model;
  const envMap = {
    HOME: home,
    CLAUDE_CODE_ENTRYPOINT: "cli",
    FIREWORKS_API_KEY: "fw_test_key",
    ...env,
  };
  const settingsBySource = {
    user: {
      model: "auto",
      hooks: {
        UserPromptSubmit: [{ hooks: [{ command: "node /opt/nexus/bin/claude-rate-hook.mjs" }] }],
      },
      ...settings.user,
    },
    project: settings.project ?? null,
    local: settings.local ?? null,
    flag: settings.flag ?? null,
    policy: settings.policy ?? null,
  };
  const toasts = [];
  const logs = [];
  const fetchCalls = [];
  const afterDelays = [];
  const promptFills = [];
  const renderInvalidations = [];
  let nextTimerId = 1;
  const timers = new Map();

  const diskFs = makeDiskModFs();
  const fs = {
    read: diskFs.read,
    write: diskFs.write,
    ...(omitFsStat ? {} : { stat: diskFs.stat }),
    ...(omitFsRename ? {} : { rename: diskFs.rename }),
    ...(omitFsRemove ? {} : { remove: diskFs.remove }),
    ...(omitFsExists ? {} : { exists: diskFs.exists }),
  };
  const feedbackHint = { key: "feedbackHint", initial: "" };
  const feedbackPrompt = { key: "feedbackPrompt", initial: null };
  if (!atoms.has(feedbackHint.key)) atoms.set(feedbackHint.key, feedbackHint.initial);
  if (!atoms.has(feedbackPrompt.key)) atoms.set(feedbackPrompt.key, feedbackPrompt.initial);

  const read = async (_$, atom) => atoms.get(atom.key);
  const update = async (_$, atom, fn) => {
    atoms.set(atom.key, fn(atoms.get(atom.key)));
  };

  const sessionObj = {
    async id() {
      return currentSessionId;
    },
    async cwd() {
      return home;
    },
    async root() {
      return home;
    },
  };
  if (sessionModelRead === undefined) {
    sessionObj.model = async () => currentModel;
  } else if (typeof sessionModelRead === "function") {
    sessionObj.model = sessionModelRead;
  }

  const $ = {
    fs,
    env: {
      async get(name) {
        return envMap[name];
      },
    },
    session: sessionObj,
    settings: {
      async read({ source }) {
        return settingsBySource[source] ?? null;
      },
    },
    clock: {
      async now() {
        return clockNow;
      },
      after(ms, fn) {
        afterDelays.push(ms);
        const id = nextTimerId++;
        timers.set(id, { id, kind: "after", dueAt: clockNow + ms, interval: 0, fn, active: true });
        return {
          cancel() {
            const entry = timers.get(id);
            if (entry) entry.active = false;
            timers.delete(id);
          },
        };
      },
      every(ms, fn) {
        const id = nextTimerId++;
        timers.set(id, { id, kind: "every", dueAt: clockNow + ms, interval: ms, fn, active: true });
        return {
          cancel() {
            const entry = timers.get(id);
            if (entry) entry.active = false;
            timers.delete(id);
          },
        };
      },
    },
    http: {
      async fetch(url, init) {
        fetchCalls.push({ url, init });
        return fetchImpl(url, init);
      },
    },
    ui: {
      toast(message) {
        toasts.push(message);
      },
      log(message) {
        logs.push(message);
      },
    },
  };

  async function flushMicrotasks() {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  }

  async function advanceTime(ms) {
    const target = clockNow + ms;
    while (true) {
      let nextEntry = null;
      for (const entry of timers.values()) {
        if (!entry.active || entry.dueAt > target) continue;
        if (!nextEntry || entry.dueAt < nextEntry.dueAt) {
          nextEntry = entry;
        }
      }
      if (!nextEntry) break;
      clockNow = nextEntry.dueAt;
      if (nextEntry.kind === "after") {
        nextEntry.active = false;
        timers.delete(nextEntry.id);
      } else {
        nextEntry.dueAt += nextEntry.interval;
      }
      nextEntry.fn();
      await flushMicrotasks();
    }
    clockNow = target;
  }

  // Mirrors register.tsx's feedbackHost($) adapter: direct $.noun.event(...)
  // calls with no typeof/optional-chaining probes on $.noun.
  const host = {
    readHint: () => read($, feedbackHint),
    writeHint: (value) => update($, feedbackHint, () => value),
    readPrompt: () => read($, feedbackPrompt),
    writePrompt: (value) => update($, feedbackPrompt, () => value),
    readSessionModel: async () => {
      const outcome = {};
      const value = await sessionModel(() => $.session.model(), {
        after: (ms, fn) => $.clock.after(ms, fn),
        outcome,
      });
      return { model: value, why: outcome.why ?? "" };
    },
    userKey: (user, nowTs, purpose, options) => (
      userKeyImpl
        ? userKeyImpl($, user, nowTs, purpose, options)
        : Promise.resolve({ key: envMap.FIREWORKS_API_KEY ?? "", helperOutcome: "env" })
    ),
    env: {
      nexusTest: () => $.env.get("NEXUS_TEST"),
      entrypoint: () => $.env.get("CLAUDE_CODE_ENTRYPOINT"),
      ratings: () => $.env.get("NEXUS_RATINGS"),
      rateReminder: () => $.env.get("NEXUS_RATE_REMINDER"),
      cooldownMin: () => $.env.get("NEXUS_FEEDBACK_COOLDOWN_MIN"),
      anthropicModel: () => $.env.get("ANTHROPIC_MODEL"),
      anthropicCustomHeaders: () => $.env.get("ANTHROPIC_CUSTOM_HEADERS"),
      anthropicApiKey: () => $.env.get("ANTHROPIC_API_KEY"),
      anthropicAuthToken: () => $.env.get("ANTHROPIC_AUTH_TOKEN"),
      gatewayUrl: () => $.env.get("NEXUS_GATEWAY_URL"),
      home: () => $.env.get("HOME"),
      userProfile: () => $.env.get("USERPROFILE"),
      claudeConfigDir: () => $.env.get("CLAUDE_CONFIG_DIR"),
      mockUrl: () => $.env.get("NEXUS_ULTRAFAST_MOCK_URL"),
    },
    fs: {
      read: (filePath) => $.fs.read(filePath),
      write: (filePath, data, options) => (
        options?.ifVersion !== undefined
          ? $.fs.write(filePath, data, { ifVersion: options.ifVersion })
          : $.fs.write(filePath, data)
      ),
      stat: (filePath) => $.fs.stat(filePath),
      rename: (from, to) => $.fs.rename(from, to),
      remove: (filePath, options) => (
        options?.ifVersion !== undefined
          ? $.fs.remove(filePath, { ifVersion: options.ifVersion })
          : $.fs.remove(filePath)
      ),
      exists: (filePath) => $.fs.exists(filePath),
    },
    session: {
      id: () => $.session.id(),
      cwd: () => $.session.cwd(),
      root: () => $.session.root(),
    },
    settings: {
      readUser: () => $.settings.read({ source: "user" }),
      readProject: () => $.settings.read({ source: "project" }),
      readLocal: () => $.settings.read({ source: "local" }),
      readFlag: () => $.settings.read({ source: "flag" }),
      readPolicy: () => $.settings.read({ source: "policy" }),
    },
    clock: {
      now: () => $.clock.now(),
      after: (ms, fn) => $.clock.after(ms, fn),
      every: (ms, fn) => $.clock.every(ms, fn),
    },
    http: {
      fetch: (url, init) => $.http.fetch(url, init),
    },
    prompt: {
      async fill(text) {
        promptFills.push(text);
        return { isFilled: true };
      },
    },
    ui: {
      invalidateRender() {
        renderInvalidations.push("ui.render");
      },
    },
    log: (message) => {
      try {
        $.ui.log(message, { to: "debug" });
      } catch {}
    },
  };

  function createHooks({ random = () => 0 } = {}) {
    return createFeedbackHooks({
      isBannerTimerActive: bannerTimerActive,
      random,
    });
  }

  return {
    $,
    host,
    atoms,
    toasts,
    logs,
    fetchCalls,
    afterDelays,
    promptFills,
    renderInvalidations,
    getPrompt: () => atoms.get(feedbackPrompt.key),
    getHint: () => atoms.get(feedbackHint.key),
    setSessionId(nextId) {
      currentSessionId = nextId;
    },
    setModel(nextModel) {
      currentModel = nextModel;
    },
    setEnv(key, value) {
      if (value === undefined) delete envMap[key];
      else envMap[key] = value;
    },
    setNow(ts) {
      clockNow = ts;
    },
    advanceTime,
    createHooks,
  };
}

describe("the banner mod's feedback reminder helpers", () => {
  it("tracks auto turns and random 2-5 turn target per conversation and resets on /clear, /resume, or a new session id", () => {
    const session = newFeedbackSession(() => 0.5);
    assert.equal(session.nextSurveyTurns, 4);
    assert.equal(feedbackConversationSeen(session, "conv-1"), false);
    session.autoTurns = 3;
    session.turnsSinceSurvey = 3;

    assert.equal(feedbackConversationSeen(session, "conv-1"), false);
    assert.equal(session.autoTurns, 3);

    resetFeedbackSurveyCounter(session, () => 0);
    assert.equal(session.turnsSinceSurvey, 0);
    assert.equal(session.nextSurveyTurns, 2);

    assert.equal(feedbackConversationSeen(session, "conv-2", () => 0.9), true);
    assert.equal(session.conversationId, "conv-2");
    assert.equal(session.autoTurns, 0);
    assert.equal(session.turnsSinceSurvey, 0);
    assert.equal(session.nextSurveyTurns, 5);

    session.autoTurns = 2;
    session.turnsSinceSurvey = 2;
    assert.equal(feedbackSessionEnded(session, "logout"), false);
    assert.equal(session.autoTurns, 2);
    assert.equal(feedbackSessionEnded(session, "clear", () => 0.25), true);
    assert.deepEqual(session, newFeedbackSession(() => 0.25));
    session.autoTurns = 4;
    session.turnsSinceSurvey = 4;
    assert.equal(feedbackSessionEnded(session, "resume", () => 0.75), true);
    assert.deepEqual(session, newFeedbackSession(() => 0.75));
  });

  it("limits reminders strictly to Nexus Auto from live $.session.model() or config fallback only when API is unavailable", () => {
    assert.equal(resolveFeedbackModelIsAuto({ model: "auto[1m]", why: "ok", userSettingsModel: "example-model" }), true);
    assert.equal(resolveFeedbackModelIsAuto({ model: "example-model", why: "ok", userSettingsModel: "auto" }), false);

    assert.equal(resolveFeedbackModelIsAuto({ model: "", why: "timeout", userSettingsModel: "auto" }), false);
    assert.equal(resolveFeedbackModelIsAuto({ model: "", why: "no-clock", userSettingsModel: "auto" }), false);
    assert.equal(resolveFeedbackModelIsAuto({ model: "", why: "error", userSettingsModel: "auto" }), false);
    assert.equal(resolveFeedbackModelIsAuto({ model: "", why: "error", envModel: "auto[1m]" }), false);
    assert.equal(resolveFeedbackModelIsAuto({ model: "", why: "not-string", userSettingsModel: "auto" }), false);

    assert.equal(resolveFeedbackModelIsAuto({ model: "", why: "unavailable", userSettingsModel: "auto" }), true);
    assert.equal(resolveFeedbackModelIsAuto({ model: "", why: "unavailable", envModel: "auto[1m]" }), true);
    assert.equal(resolveFeedbackModelIsAuto({ model: "", why: "unavailable", envModel: "example-model", userSettingsModel: "auto" }), false);
    assert.equal(resolveFeedbackModelIsAuto({ model: "", why: "unavailable", userSettingsModel: "example-model" }), false);
  });

  it("skips subagent, aborted, error, synthetic, missing-usage, and zero-token turns when counting completed turns", () => {
    assert.equal(isCountableFeedbackTurn(undefined), true);
    assert.equal(isCountableFeedbackTurn({ turnId: "t-1", reason: "answer", isAborted: false, usage: { model: "example-model", input_tokens: 10, output_tokens: 25 } }), true);
    assert.equal(isCountableFeedbackTurn({ turnId: "t-2", agentId: "sub-1", reason: "answer", isAborted: false, usage: { model: "example-model", input_tokens: 10, output_tokens: 25 } }), false);
    assert.equal(isCountableFeedbackTurn({ turnId: "t-3", reason: "answer", isAborted: false }), false);
    assert.equal(isCountableFeedbackTurn({ reason: "answer", isAborted: true }), false);
    assert.equal(isCountableFeedbackTurn({ reason: "error", isAborted: false }), false);
    assert.equal(isCountableFeedbackTurn({ reason: "answer", isAborted: false, usage: { model: "<synthetic>", input_tokens: 0, output_tokens: 0 } }), false);
    assert.equal(isCountableFeedbackTurn({ reason: "answer", isAborted: false, usage: { model: "example-model", input_tokens: 0, output_tokens: 0 } }), false);
  });

  it("detects /rate prompts and formats single-line banner copy without emdashes", () => {
    assert.equal(isRatePromptText("/rate good fast"), true);
    assert.equal(isRatePromptText("  /RATE bad"), true);
    assert.equal(isRatePromptText("/rate"), true);
    assert.equal(isRatePromptText("/rate-something"), false);
    assert.equal(isRatePromptText("please explain /rate"), false);
    assert.doesNotMatch(FEEDBACK_BANNER_HEADLINE, /[\r\n—]/);
    assert.doesNotMatch(FEEDBACK_BANNER_HEADLINE, /Feedback Mode/);
    assert.match(FEEDBACK_BANNER_HEADLINE, /Auto session/);
    assert.equal(formatFeedbackRatedNotice("good"), "✓ Rated good. Thank you for your feedback ($0 tokens)");
    assert.equal(formatFeedbackRatedNotice("bad"), "✓ Rated bad. Thank you for your feedback ($0 tokens)");
    assert.equal(formatFeedbackRatedNotice(""), "✓ Rating recorded. Thank you for your feedback ($0 tokens)");
    assert.doesNotMatch(formatFeedbackRatedNotice("good"), /—/);

    assert.equal(
      resolveFeedbackActionHint({ status: "remind", maxRows: 4, columns: 80 }),
      "(press 1/2/0 or click · $0 tokens)",
    );
    assert.equal(
      resolveFeedbackActionHint({ status: "remind", maxRows: 2, columns: 72 }),
      "(press 1/2/0 or click · $0 tokens)",
    );
    assert.equal(
      resolveFeedbackActionHint({ status: "remind", maxRows: 2 }),
      "(press 1/2/0 or click · $0 tokens)",
    );
    assert.equal(
      resolveFeedbackActionHint({ status: "remind", maxRows: 2, columns: 71 }),
      "(key or click)",
    );
    assert.equal(
      resolveFeedbackActionHint({ status: "remind", maxRows: 2, columns: 52 }),
      "(key or click)",
    );
    assert.equal(
      resolveFeedbackActionHint({ status: "remind", maxRows: 2, columns: 51 }),
      "",
    );
    assert.equal(
      resolveFeedbackActionHint({ status: "remind", maxRows: 1, columns: 63 }),
      "(key or click)",
    );
    assert.equal(
      resolveFeedbackActionHint({ status: "remind", maxRows: 1 }),
      "(key or click)",
    );
    assert.equal(
      resolveFeedbackActionHint({ status: "remind", maxRows: 1, columns: 62 }),
      "",
    );
    for (const status of ["tip", "rated", "submitting", "error", "", null, undefined]) {
      assert.equal(resolveFeedbackActionHint({ status, maxRows: 4, columns: 100 }), "");
      assert.equal(resolveFeedbackActionHint({ status, maxRows: 4, columns: 100, hasDraft: true }), "");
    }
    assert.equal(
      resolveFeedbackActionHint({ status: "remind", maxRows: 4, columns: 80, hasDraft: true }),
      "(click · $0 tokens)",
    );
    assert.equal(
      resolveFeedbackActionHint({ status: "remind", maxRows: 2, columns: 57, hasDraft: true }),
      "(click · $0 tokens)",
    );
    assert.equal(
      resolveFeedbackActionHint({ status: "remind", maxRows: 2, hasDraft: true }),
      "(click · $0 tokens)",
    );
    assert.equal(
      resolveFeedbackActionHint({ status: "remind", maxRows: 2, columns: 56, hasDraft: true }),
      "(click)",
    );
    assert.equal(
      resolveFeedbackActionHint({ status: "remind", maxRows: 2, columns: 45, hasDraft: true }),
      "(click)",
    );
    assert.equal(
      resolveFeedbackActionHint({ status: "remind", maxRows: 2, columns: 44, hasDraft: true }),
      "",
    );
    assert.equal(
      resolveFeedbackActionHint({ status: "remind", maxRows: 1, columns: 56, hasDraft: true }),
      "(click)",
    );
    assert.equal(
      resolveFeedbackActionHint({ status: "remind", maxRows: 1, hasDraft: true }),
      "(click)",
    );
    assert.equal(
      resolveFeedbackActionHint({ status: "remind", maxRows: 1, columns: 55, hasDraft: true }),
      "",
    );
    for (const hint of [
      resolveFeedbackActionHint({ status: "remind", maxRows: 4, columns: 100 }),
      resolveFeedbackActionHint({ status: "remind", maxRows: 1, columns: 100 }),
      resolveFeedbackActionHint({ status: "remind", maxRows: 4, columns: 100, hasDraft: true }),
      resolveFeedbackActionHint({ status: "remind", maxRows: 1, columns: 100, hasDraft: true }),
    ]) {
      assert.doesNotMatch(hint, /[\r\n—]/);
    }
    for (const draftHint of [
      resolveFeedbackActionHint({ status: "remind", maxRows: 4, columns: 100, hasDraft: true }),
      resolveFeedbackActionHint({ status: "remind", maxRows: 2, columns: 50, hasDraft: true }),
      resolveFeedbackActionHint({ status: "remind", maxRows: 1, columns: 100, hasDraft: true }),
    ]) {
      assert.doesNotMatch(draftHint, /press|key|1\/2\/0/i);
    }
  });

  it("supports interactive surfaces with an AbovePrompt band (terminal, desktop) and skips VS Code and headless entrypoints", () => {
    assert.equal(showsFeedbackPrompt(""), true);
    assert.equal(showsFeedbackPrompt(undefined), true);
    assert.equal(showsFeedbackPrompt("cli"), true);
    assert.equal(showsFeedbackPrompt("claude-desktop"), true);
    assert.equal(showsFeedbackPrompt("claude-vscode"), false);
    assert.equal(showsFeedbackPrompt("CLAUDE-VSCODE"), false);
    assert.equal(showsFeedbackPrompt(" claude-vscode "), false);
    assert.equal(showsFeedbackPrompt("sdk-cli"), false);
    assert.equal(showsFeedbackPrompt("sdk-ts"), false);
    assert.equal(showsFeedbackPrompt("print"), false);
  });

  it("restricts feedback gateway URLs to HTTPS api.fireworks.ai and submits 1-keystroke ratings cleanly", async () => {
    assert.equal(normalizeFeedbackGatewayUrl(""), "https://api.fireworks.ai");
    assert.equal(normalizeFeedbackGatewayUrl("https://api.fireworks.ai/"), "https://api.fireworks.ai");
    assert.equal(normalizeFeedbackGatewayUrl("https://us-west.api.fireworks.ai"), "https://us-west.api.fireworks.ai");
    assert.equal(normalizeFeedbackGatewayUrl("https://docs.fireworks.ai"), "");
    assert.equal(normalizeFeedbackGatewayUrl("http://api.fireworks.ai"), "");
    assert.equal(normalizeFeedbackGatewayUrl("https://api.fireworks.ai:8443"), "");
    assert.equal(normalizeFeedbackGatewayUrl("https://user:pass@api.fireworks.ai"), "");
    assert.equal(normalizeFeedbackGatewayUrl("http://127.0.0.1:9999"), "");
    assert.equal(normalizeFeedbackGatewayUrl("http://127.0.0.1:9999", { allowLoopback: true }), "http://127.0.0.1:9999");

    const calls = [];
    const stubFetch = async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith("/verifyApiKey")) {
        return { ok: true, status: 200, headers: { "X-Fireworks-Account-Id": "accounts/example-account" }, text: "" };
      }
      return { ok: true, status: 200, headers: {}, text: '{"signals":[]}' };
    };
    const cache = {};
    const first = await submitFeedbackRating({
      fetch: stubFetch,
      key: "fw_example_test_key",
      sessionId: "sess-1",
      grade: "good",
      now: NOW,
      cache,
      eventId: "evt-1",
    });
    assert.deepEqual(first, { ok: true, status: 200 });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, "https://api.fireworks.ai/verifyApiKey");
    assert.equal(calls[1].url, "https://api.fireworks.ai/v1/accounts/example-account/signals:batch");
    assert.equal(calls[1].init.headers["X-Api-Key"], "fw_example_test_key");
    assert.deepEqual(JSON.parse(calls[1].init.body), {
      signals: [{ session_id: "sess-1", external_event_id: "evt-1", grade: "good" }],
    });

    // Cached accountId skips /verifyApiKey on subsequent submits for the same key.
    const second = await submitFeedbackRating({
      fetch: stubFetch,
      key: "fw_example_test_key",
      sessionId: "sess-2",
      grade: "bad",
      now: NOW + 1_000,
      cache,
      eventId: "evt-2",
    });
    assert.deepEqual(second, { ok: true, status: 200 });
    assert.equal(calls.length, 3);

    // 409 Conflict counts as recorded.
    const conflict = await submitFeedbackRating({
      fetch: async () => ({ ok: false, status: 409, headers: {}, text: "" }),
      key: "fw_example_test_key",
      sessionId: "sess-2",
      grade: "bad",
      now: NOW,
      cache,
    });
    assert.deepEqual(conflict, { ok: true, status: 409 });

    // 403 on signals:batch reports account-level ratings disabled instead of login failure.
    const forbiddenCache = { fingerprint: cache.fingerprint, accountId: "example-account" };
    const forbidden = await submitFeedbackRating({
      fetch: async () => ({ ok: false, status: 403, headers: {}, text: "" }),
      key: "fw_example_test_key",
      sessionId: "sess-3",
      grade: "good",
      now: NOW,
      cache: forbiddenCache,
    });
    assert.deepEqual(forbidden, { ok: false, reason: "forbidden", status: 403 });
    assert.equal(formatFeedbackSubmitError(forbidden), "Session ratings are not enabled for this account.");

    // 401 clears cache and reports rejected.
    const rejected = await submitFeedbackRating({
      fetch: async () => ({ ok: false, status: 401, headers: {}, text: "" }),
      key: "fw_example_test_key",
      sessionId: "sess-3",
      grade: "good",
      now: NOW,
      cache,
    });
    assert.deepEqual(rejected, { ok: false, reason: "rejected", status: 401 });
    assert.equal(cache.accountId, undefined);

    // Untrusted gateway never calls fetch.
    let touched = false;
    const badGw = await submitFeedbackRating({
      fetch: async () => { touched = true; return { ok: true, status: 200 }; },
      key: "fw_example_test_key",
      sessionId: "sess-3",
      grade: "good",
      gatewayUrl: "https://evil.example.com",
      now: NOW,
    });
    assert.deepEqual(badGw, { ok: false, reason: "invalid-gateway", status: 0 });
    assert.equal(touched, false);

    // Missing key and timeout paths return clean error messages with no emdashes.
    const missing = await submitFeedbackRating({
      fetch: stubFetch,
      key: "",
      sessionId: "sess-3",
      grade: "good",
      now: NOW,
    });
    assert.deepEqual(missing, { ok: false, reason: "missing-key", status: 0 });
    assert.doesNotMatch(formatFeedbackSubmitError(missing), /—/);
    assert.doesNotMatch(formatFeedbackSubmitError(rejected), /—/);
    assert.doesNotMatch(formatFeedbackSubmitError(null), /—/);

    const timedOut = await submitFeedbackRating({
      fetch: () => new Promise(() => {}),
      key: "fw_example_test_key",
      sessionId: "sess-4",
      grade: "good",
      now: NOW,
      timeoutMs: 15,
    });
    assert.deepEqual(timedOut, { ok: false, reason: "timeout", status: 0 });

    const ratedState = applyFeedbackRated(
      applyActiveFeedbackNudge(null, { sessionId: "sess-1", now: NOW, cooldownMinutes: 60 }),
      { sessionId: "sess-1", grade: "good", now: NOW + 5_000 },
    );
    assert.equal(ratedState.consecutiveIgnored, 0);
    assert.equal(ratedState.backoffUntil, 0);
    assert.deepEqual(ratedState.ratedTimestamps, [NOW + 5_000]);
    assert.equal(ratedState.sessions["sess-1"].grade, "good");
    assert.equal(ratedState.sessions["sess-1"].ratedAt, NOW + 5_000);
  });

  it("computes the POST timeout budget from the injected clock after verifyApiKey", async () => {
    let fakeNow = NOW;
    const budgets = [];
    const res = await submitFeedbackRating({
      fetch: async (url) => {
        if (url.endsWith("/verifyApiKey")) {
          fakeNow += 1_800;
          return { ok: true, status: 200, headers: { "X-Fireworks-Account-Id": "accounts/example-account" }, text: "" };
        }
        return { ok: true, status: 200, headers: {}, text: '{"signals":[]}' };
      },
      key: "fw_example_test_key",
      sessionId: "sess-clock",
      grade: "good",
      now: NOW,
      clock: () => fakeNow,
      timeoutMs: 5_000,
      after: (ms) => {
        budgets.push(ms);
        return { cancel() {} };
      },
      eventId: "evt-clock",
    });
    assert.deepEqual(res, { ok: true, status: 200 });
    assert.deepEqual(budgets, [5_000, 3_200]);

    await withTempHome("mod-feedback-submit-clock", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      let engineNow = NOW;
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-hook-clock",
        fetchImpl: async (url) => {
          if (String(url).includes("/verifyApiKey")) {
            engineNow += 2_250;
            engine.setNow(engineNow);
            return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "accounts/acct-clock" }) };
          }
          return { ok: true, status: 200, headers: new Headers() };
        },
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      engine.afterDelays.length = 0;

      await hooks.handleAction(engine.host, "sess-hook-clock", "good");
      assert.deepEqual(engine.afterDelays.slice(0, 2), [5_000, 2_750]);
      hooks.stopTimers();
    });
  });

  it("evaluates turn targets, cooldown pacing, and explicit dismiss pacing", () => {
    assert.equal(pickFeedbackTurnTarget({ random: () => 0 }), 2);
    assert.equal(pickFeedbackTurnTarget({ random: () => 0.99 }), 5);

    const settings = { enabled: true, cooldownMinutes: 60 };
    let state = normalizeFeedbackState(null);
    assert.equal(
      evaluateActiveFeedbackNudge({ settings, state, sessionId: "s-1", isAutoSession: true, completedTurns: 2, minTurns: 3, now: NOW }).shouldNudge,
      false,
    );
    assert.equal(
      evaluateActiveFeedbackNudge({ settings, state, sessionId: "s-1", isAutoSession: true, completedTurns: 3, minTurns: 3, now: NOW }).shouldNudge,
      true,
    );
    for (let i = 0; i < 3; i += 1) {
      state = applyFeedbackRated(state, { sessionId: "s-1", grade: "good", now: NOW + i * 10_000 });
    }
    assert.equal(
      evaluateActiveFeedbackNudge({ settings, state, sessionId: "s-1", isAutoSession: true, completedTurns: 3, minTurns: 2, now: NOW + 60_000 }).reason,
      "cooldown",
    );
    assert.equal(
      evaluateActiveFeedbackNudge({ settings, state, sessionId: "s-1", isAutoSession: true, completedTurns: 3, minTurns: 2, now: NOW + 60 * 60_000 }).shouldNudge,
      true,
    );

    const nudged = applyActiveFeedbackNudge(normalizeFeedbackState(null), {
      sessionId: "s-1",
      now: NOW,
      cooldownMinutes: 60,
    });
    const dismissedAt = NOW + 25 * 60_000;
    const dismissed = applyFeedbackDismissed(nudged, { now: dismissedAt });
    assert.equal(dismissed.lastNudgedAt, dismissedAt);
    assert.equal(dismissed.consecutiveIgnored, 1);
    assert.equal(dismissed.backoffUntil, 0);
    assert.equal(
      evaluateActiveFeedbackNudge({ settings, state: dismissed, sessionId: "s-1", isAutoSession: true, completedTurns: 2, minTurns: 2, now: dismissedAt + 5 * 60_000 }).reason,
      "min-gap",
    );
    assert.equal(
      evaluateActiveFeedbackNudge({ settings, state: dismissed, sessionId: "s-1", isAutoSession: true, completedTurns: 2, minTurns: 2, now: dismissedAt + 20 * 60_000 }).shouldNudge,
      true,
    );
  });

  it("refreshes a live hint and survey independently of boost status without fetching on turns", async () => {
    await withTempHome("feedback-policy-session", async (home) => {
      const mock = "http://127.0.0.1:8799";
      let mode = "DEFAULT_ON";
      const engine = createFakeFeedbackEngine({
        home,
        env: { NEXUS_ULTRAFAST_MOCK_URL: mock, NEXUS_ULTRAFAST_STATUS: "0" },
        fetchImpl: async url => {
          if (String(url).endsWith("/verifyApiKey")) return { ok: true, headers: { "x-fireworks-account-id": "example-account" } };
          if (mode === null) return { ok: false, status: 404 };
          return { ok: true, text: JSON.stringify({ nexusFeedbackMode: mode }) };
        },
      });
      const hooks = engine.createHooks({ random: () => 0 });
      const host = engine.host;
      await hooks.onSessionStart(host, { waitForHint: true });
      assert.equal(engine.getHint(), "");
      await hooks.refreshPolicy(host);
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);
      await hooks.onTurnComplete(host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      await hooks.onTurnComplete(host, { isError: false });
      assert.equal(engine.getPrompt()?.status, "remind");
      assert.equal(engine.fetchCalls.length, 2);
      assert.ok(engine.fetchCalls.every(({ url, init }) => url.startsWith(`${mock}/`)
        && init.headers.Authorization === `Bearer ${rewardsMod.MOCK_API_KEY}`));
      await writeGlobalConfig(home, { feedback: { enabled: false } });
      await engine.advanceTime(FEEDBACK_WATCH_INTERVAL_MS);
      await hooks.state.watchPending;
      assert.equal(engine.getHint(), "");
      assert.equal(engine.getPrompt(), null);
      await writeGlobalConfig(home, { feedback: { enabled: null } });
      await hooks.refreshHint(host);
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);
      assert.equal(engine.fetchCalls.length, 2);
      await writeGlobalConfig(home, { feedback: { enabled: true } });
      mode = "FORCE_OFF";
      await hooks.refreshPolicy(host);
      assert.equal(engine.getHint(), "");
      assert.equal(await loadFeedbackMode(home, rewardsMod.MOCK_API_KEY, mock), "FORCE_OFF");
      mode = null;
      await engine.advanceTime(5_000);
      await hooks.refreshPolicy(host);
      assert.equal(engine.getHint(), "", "a missing endpoint is not a policy reset");
      mode = "NEXUS_FEEDBACK_MODE_UNSPECIFIED";
      await engine.advanceTime(5_000);
      await hooks.refreshPolicy(host);
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);
      const calls = engine.fetchCalls.length;
      for (const [key, value] of [["NEXUS_RATINGS", "0"], ["NEXUS_RATE_REMINDER", "0"], ["NEXUS_TEST", "1"]]) {
        engine.setEnv(key, value);
        await hooks.refreshPolicy(host);
        await hooks.refreshHint(host);
        assert.equal(engine.getHint(), "");
        assert.equal(engine.fetchCalls.length, calls);
        engine.setEnv(key, undefined);
      }
      hooks.stopTimers();
    });
  });

  it("persists initial DEFAULT_ON and updated policy on a host without fs.rename without masking real fs errors", async () => {
    await withTempHome("feedback-policy-no-rename", async (home) => {
      const mock = "http://127.0.0.1:8799";
      let mode = "DEFAULT_ON";
      const start = Date.now() - 60_000;
      const engine = createFakeFeedbackEngine({
        home,
        now: start,
        env: { NEXUS_ULTRAFAST_MOCK_URL: mock },
        omitFsRename: true,
        fetchImpl: async url => String(url).endsWith("/verifyApiKey")
          ? { ok: true, headers: { "x-fireworks-account-id": "example-account" } }
          : { ok: true, text: JSON.stringify({ nexusFeedbackMode: mode }) },
      });
      const hooks = engine.createHooks({ random: () => 0 });
      const host = engine.host;
      await hooks.onSessionStart(host, { waitForHint: true });
      assert.equal(engine.getHint(), "");

      await hooks.refreshPolicy(host);
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);
      assert.equal(await loadFeedbackMode(home, rewardsMod.MOCK_API_KEY, mock), "DEFAULT_ON");

      mode = "FORCE_OFF";
      await engine.advanceTime(5_000);
      await hooks.refreshPolicy(host);
      assert.equal(engine.getHint(), "");
      assert.equal(await loadFeedbackMode(home, rewardsMod.MOCK_API_KEY, mock), "FORCE_OFF");

      const cacheDir = path.join(home, ".nexus", "statusline-refresh");
      assert.deepEqual((await readdir(cacheDir)).filter((name) => name.includes(".tmp")), []);

      // Missing-method TypeError from fs.rename falls back and shares rename=false across refreshes.
      let rpcRenameCalls = 0;
      let rpcMode = "DEFAULT_ON";
      const rpcEngine = createFakeFeedbackEngine({
        home,
        now: start + 7_500,
        env: { NEXUS_ULTRAFAST_MOCK_URL: mock },
        fetchImpl: async url => String(url).endsWith("/verifyApiKey")
          ? { ok: true, headers: { "x-fireworks-account-id": "example-account" } }
          : { ok: true, text: JSON.stringify({ nexusFeedbackMode: rpcMode }) },
      });
      rpcEngine.$.fs.rename = async () => {
        rpcRenameCalls += 1;
        throw new TypeError("$.fs.rename is not a function");
      };
      const rpcHooks = rpcEngine.createHooks({ random: () => 0 });
      await rpcHooks.refreshPolicy(rpcEngine.host);
      assert.equal(await loadFeedbackMode(home, rewardsMod.MOCK_API_KEY, mock), "DEFAULT_ON");
      rpcMode = "FORCE_OFF";
      await rpcEngine.advanceTime(1_000);
      await rpcHooks.refreshPolicy(rpcEngine.host);
      assert.equal(await loadFeedbackMode(home, rewardsMod.MOCK_API_KEY, mock), "FORCE_OFF");
      assert.equal(rpcRenameCalls, 1);
      rpcHooks.stopTimers();

      // Real rename errors must not fall back to a direct write.
      const failingEngine = createFakeFeedbackEngine({
        home,
        now: start + 10_000,
        env: { NEXUS_ULTRAFAST_MOCK_URL: mock },
        fetchImpl: async url => String(url).endsWith("/verifyApiKey")
          ? { ok: true, headers: { "x-fireworks-account-id": "example-account" } }
          : { ok: true, text: JSON.stringify({ nexusFeedbackMode: "DEFAULT_ON" }) },
      });
      const origRename = failingEngine.$.fs.rename;
      failingEngine.$.fs.rename = async (from, to) => {
        if (from.includes(".probe.")) return origRename(from, to);
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      };
      const failingHooks = failingEngine.createHooks({ random: () => 0 });
      await failingHooks.refreshPolicy(failingEngine.host);
      assert.equal(await loadFeedbackMode(home, rewardsMod.MOCK_API_KEY, mock), "FORCE_OFF");
      assert.deepEqual((await readdir(cacheDir)).filter((name) => name.includes(".tmp")), []);

      if (process.platform !== "win32") {
        const scope = await feedbackPolicyScope(home, mock, rewardsMod.MOCK_API_KEY);
        const decoy = path.join(home, "policy-decoy.json");
        await writeFile(decoy, JSON.stringify({ keep: true }), "utf8");
        await unlink(scope.file);
        await symlink(decoy, scope.file);
        mode = "DEFAULT_ON";
        await engine.advanceTime(5_000);
        await hooks.refreshPolicy(host);
        assert.equal(await readFile(decoy, "utf8"), JSON.stringify({ keep: true }));
      }
      failingHooks.stopTimers();
      hooks.stopTimers();
    });
  });

  it("reclaims an abandoned stale policy lock on hosts without fs.rename and preserves concurrent replacements", async () => {
    await withTempHome("feedback-stale-lock-no-rename", async (home) => {
      const mock = "http://127.0.0.1:8799";
      const scope = await feedbackPolicyScope(home, mock, rewardsMod.MOCK_API_KEY);
      const lockPath = `${scope.file}.lock`;
      await mkdir(path.dirname(lockPath), { recursive: true });

      const start = Date.now() - 60_000;
      const stalePayload = `${JSON.stringify({ token: "abandoned-proc", createdAt: start - FEEDBACK_STATE_LOCK_STALE_MS - 5_000 })}\n`;
      await writeFile(lockPath, stalePayload, "utf8");

      // Host without fs.rename recovers an abandoned lock on restart and writes the policy.
      const engine = createFakeFeedbackEngine({
        home,
        now: start,
        env: { NEXUS_ULTRAFAST_MOCK_URL: mock },
        omitFsRename: true,
        fetchImpl: async url => String(url).endsWith("/verifyApiKey")
          ? { ok: true, headers: { "x-fireworks-account-id": "example-account" } }
          : { ok: true, text: JSON.stringify({ nexusFeedbackMode: "DEFAULT_ON" }) },
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.refreshPolicy(engine.host);
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);
      assert.equal(await loadFeedbackMode(home, rewardsMod.MOCK_API_KEY, mock), "DEFAULT_ON");
      await assert.rejects(() => lstat(lockPath), { code: "ENOENT" });
      hooks.stopTimers();

      // Host whose fs.rename throws a missing-API TypeError also recovers an abandoned lock.
      await writeFile(lockPath, stalePayload, "utf8");
      let rpcRenameCalls = 0;
      const rpcEngine = createFakeFeedbackEngine({
        home,
        now: start + 5_000,
        env: { NEXUS_ULTRAFAST_MOCK_URL: mock },
        fetchImpl: async url => String(url).endsWith("/verifyApiKey")
          ? { ok: true, headers: { "x-fireworks-account-id": "example-account" } }
          : { ok: true, text: JSON.stringify({ nexusFeedbackMode: "FORCE_OFF" }) },
      });
      rpcEngine.$.fs.rename = async () => {
        rpcRenameCalls += 1;
        throw new TypeError("$.fs.rename is not a function");
      };
      const rpcHooks = rpcEngine.createHooks({ random: () => 0 });
      await rpcHooks.refreshPolicy(rpcEngine.host);
      assert.equal(rpcRenameCalls, 1);
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);
      assert.equal(rpcEngine.getHint(), "");
      assert.equal(await loadFeedbackMode(home, rewardsMod.MOCK_API_KEY, mock), "FORCE_OFF");
      await assert.rejects(() => lstat(lockPath), { code: "ENOENT" });
      rpcHooks.stopTimers();

      // Race: another process replaces the stale lock right before conditional fs.remove({ ifVersion }).
      const raceFs = makeDiskModFs();
      const staleWrite = await raceFs.write(lockPath, stalePayload, { ifVersion: 0 });
      assert.equal(staleWrite.isSet, true);
      let injectedPeer = false;
      const peerPayload = `${JSON.stringify({ token: "live-peer", createdAt: start + 10_000 })}\n`;
      const racingNoRenameFs = {
        read: raceFs.read,
        write: raceFs.write,
        stat: raceFs.stat,
        async remove(filePath, options) {
          if (!injectedPeer && filePath === lockPath && options?.ifVersion === staleWrite.version) {
            injectedPeer = true;
            await raceFs.remove(lockPath);
            await raceFs.write(lockPath, peerPayload, { ifVersion: 0 });
          }
          return raceFs.remove(filePath, options);
        },
      };
      const raceRes = await feedbackMod.withModFeedbackStateLock(
        racingNoRenameFs,
        {
          lockPath,
          clock: () => start + 10_000,
          sleep: async () => {},
          waitMs: 50,
          retryMs: 25,
        },
        async () => "should-not-run",
      );
      assert.equal(injectedPeer, true);
      assert.equal(raceRes.ok, false);
      assert.equal(raceRes.acquired, false);
      assert.equal(raceRes.timedOut, true);
      assert.equal(raceRes.error?.code, "ELOCKTIMEOUT");
      assert.equal(await readFile(lockPath, "utf8"), peerPayload, "live peer's replacement lock must remain intact");

      // Without a numeric version or fs.remove on a rename-free host, do not delete unconditionally.
      await raceFs.remove(lockPath);
      await writeFile(lockPath, stalePayload, "utf8");
      let unversionedRemoveCalls = 0;
      const unversionedFs = {
        read: raceFs.read,
        write: raceFs.write,
        async stat(filePath) {
          const info = await raceFs.stat(filePath);
          const { version: _ignored, ...rest } = info;
          return rest;
        },
        async remove(filePath, options) {
          unversionedRemoveCalls += 1;
          return raceFs.remove(filePath, options);
        },
      };
      const unversionedRes = await feedbackMod.withModFeedbackStateLock(
        unversionedFs,
        {
          lockPath,
          clock: () => start + 10_000,
          sleep: async () => {},
          waitMs: 0,
        },
        async () => "should-not-run",
      );
      assert.equal(unversionedRes.ok, false);
      assert.equal(unversionedRes.acquired, false);
      assert.equal(unversionedRes.timedOut, true);
      assert.equal(unversionedRes.error?.code, "ELOCKTIMEOUT");
      assert.equal(unversionedRemoveCalls, 0);
      assert.equal(await readFile(lockPath, "utf8"), stalePayload);
    });
  });

  it("clears an idle survey banner when FORCE_OFF arrives after the 10-minute watch expires", async () => {
    await withTempHome("feedback-idle-survey-force-off", async (home) => {
      const mock = "http://127.0.0.1:8799";
      let mode = "DEFAULT_ON";
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-idle-block",
        env: { NEXUS_ULTRAFAST_MOCK_URL: mock },
        fetchImpl: async url => String(url).endsWith("/verifyApiKey")
          ? { ok: true, headers: { "x-fireworks-account-id": "example-account" } }
          : { ok: true, text: JSON.stringify({ nexusFeedbackMode: mode }) },
      });
      const hooks = engine.createHooks({ random: () => 0 });
      const host = engine.host;
      await hooks.onSessionStart(host, { waitForHint: true });
      await hooks.refreshPolicy(host);
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);

      await hooks.onTurnComplete(host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      await hooks.onTurnComplete(host, { isError: false });
      const surveyPrompt = { sessionId: "sess-idle-block", status: "remind" };
      assert.deepEqual(engine.getPrompt(), surveyPrompt);
      hooks.onAbovePromptRender(host, {
        hasSurvey: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: surveyPrompt.status,
        prompt: surveyPrompt,
      });
      assert.ok(hooks.state.watch);

      // Expire the 10-minute watch while the survey stays idle on screen.
      await engine.advanceTime(FEEDBACK_WATCH_MAX_MS);
      await hooks.state.watchPending;
      await engine.advanceTime(FEEDBACK_WATCH_INTERVAL_MS);
      await hooks.state.watchPending;
      assert.equal(hooks.state.watch, null);
      assert.deepEqual(engine.getPrompt(), surveyPrompt);

      // An account block arriving after the watch stopped must still clear the idle survey.
      mode = "FORCE_OFF";
      await hooks.refreshPolicy(host);
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.getHint(), "");
      assert.equal(hooks.state.renderedPrompt, null);
      assert.equal(hooks.state.lifecycle.activePromptId, 0);
      hooks.stopTimers();
    });
  });

  it("uses the CLI's regional policy and follows a rotated helper key without running it on turns", async () => {
    await withTempHome("feedback-helper", async (home) => {
      const engine = createFakeFeedbackEngine({
        home,
        env: { NEXUS_GATEWAY_URL: "https://project.example" },
        settings: { user: { apiKeyHelper: "/example/node /example/nexus-key-export.mjs key export --stored-only" } },
        fetchImpl: async url => String(url).endsWith("/verifyApiKey")
          ? { ok: true, headers: { "x-fireworks-account-id": "example-account" } }
          : { ok: true, text: JSON.stringify({ nexusFeedbackMode: "FORCE_OFF" }) },
      });
      const { feedbackHost } = await loadRegisterModule({
        atom: id => id,
        read: async (_, id) => engine.atoms.get(id.key),
        update: async (_, id, fn) => engine.atoms.set(id.key, fn(engine.atoms.get(id.key))),
        createFeedbackHooks,
      });
      const host = feedbackHost(engine.$);
      const hooks = engine.createHooks();
      const first = await engine.$.env.get("FIREWORKS_API_KEY");
      let key = first;
      let runs = 0;
      const exists = engine.$.fs.exists;
      engine.$.fs.exists = name => name === "/example/node" || exists(name);
      engine.$.process = { run: async () => {
        runs++;
        return { exitCode: 0, stdout: key };
      } };
      await loadAccountFeedback(home, first, {
        env: { NEXUS_GATEWAY_URL: RESIDENCY_INFERENCE_ORIGINS.US },
        policy: { nexusFeedbackMode: "DEFAULT_ON" },
      });
      const start = Date.now();
      engine.setNow(start);
      await hooks.refreshPolicy(host);
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);
      await hooks.onTurnComplete(host, { isError: false });
      assert.equal(engine.fetchCalls.length, 0);
      assert.equal(runs, 1);
      key = `${first}-rotated`;
      engine.setNow(start + 2 * 60_000);
      await hooks.refreshPolicy(host);
      assert.equal(runs, 2);
      assert.equal(engine.getHint(), "");
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.fetchCalls.length, 2);
      assert.ok(engine.fetchCalls.every(({ url, init }) => url.startsWith(`${rewardsMod.FIREWORKS_GATEWAY_URL}/`)
        && init.headers.Authorization === `Bearer ${key}`));
      assert.equal(await loadFeedbackMode(home, first, rewardsMod.FIREWORKS_GATEWAY_URL), "DEFAULT_ON");
      assert.equal(await loadFeedbackMode(home, key, rewardsMod.FIREWORKS_GATEWAY_URL), "FORCE_OFF");
      key = `${first}-renewed`;
      await hooks.handleAction(host, "sess-1", "good");
      assert.equal(runs, 3, "a rating submitted before the next poll must re-read the helper");
      assert.equal(engine.fetchCalls.at(-1).init.headers["X-Api-Key"], key);
      hooks.stopTimers();
    });
  });

  it("fails closed on helper-backed startup until the helper resolves so local opt-in never bypasses cached FORCE_OFF", async () => {
    await withTempHome("feedback-helper-startup-force-off", async (home) => {
      const blockedKey = "fw_helper_blocked_key";
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      await loadAccountFeedback(home, blockedKey, {
        env: {},
        policy: { nexusFeedbackMode: "FORCE_OFF" },
      });

      const engine = createFakeFeedbackEngine({
        home,
        settings: {
          user: { apiKeyHelper: "/example/node /example/nexus-key-export.mjs key export --stored-only" },
        },
        fetchImpl: async () => {
          throw new Error("fresh cached FORCE_OFF should not hit network");
        },
      });
      const { feedbackHost } = await loadRegisterModule({
        atom: (id) => id,
        read: async (_, id) => engine.atoms.get(id.key),
        update: async (_, id, fn) => engine.atoms.set(id.key, fn(engine.atoms.get(id.key))),
        createFeedbackHooks,
      });
      let runs = 0;
      engine.$.fs.exists = async (name) => name === "/example/node";
      engine.$.process = {
        run: async () => {
          runs += 1;
          return { exitCode: 0, stdout: blockedKey };
        },
      };
      const start = Date.now() + 1_000;
      engine.setNow(start);
      const host = feedbackHost(engine.$);
      const hooks = engine.createHooks({ random: () => 0 });

      await hooks.onSessionStart(host, { waitForHint: true });
      assert.equal(engine.getHint(), "");
      assert.equal(runs, 0, "startup hint check must not spawn the helper");

      await hooks.onTurnComplete(host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.getHint(), "");
      assert.equal(runs, 0, "turn hook must not spawn the helper");

      await hooks.refreshPolicy(host);
      assert.equal(runs, 1);
      assert.equal(engine.fetchCalls.length, 0);
      assert.equal(engine.getHint(), "");
      assert.equal(engine.getPrompt(), null);

      await hooks.onTurnComplete(host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      assert.equal(runs, 1);
      hooks.stopTimers();
    });

    await withTempHome("feedback-helper-startup-allowed", async (home) => {
      const allowedKey = "fw_helper_allowed_key";
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      await loadAccountFeedback(home, allowedKey, {
        env: {},
        policy: { nexusFeedbackMode: "UNSPECIFIED" },
      });

      const engine = createFakeFeedbackEngine({
        home,
        settings: {
          user: { apiKeyHelper: "/example/node /example/nexus-key-export.mjs key export --stored-only" },
        },
        fetchImpl: async () => {
          throw new Error("fresh cached UNSPECIFIED should not hit network");
        },
      });
      const { feedbackHost } = await loadRegisterModule({
        atom: (id) => id,
        read: async (_, id) => engine.atoms.get(id.key),
        update: async (_, id, fn) => engine.atoms.set(id.key, fn(engine.atoms.get(id.key))),
        createFeedbackHooks,
      });
      let runs = 0;
      engine.$.fs.exists = async (name) => name === "/example/node";
      engine.$.process = {
        run: async () => {
          runs += 1;
          return { exitCode: 0, stdout: allowedKey };
        },
      };
      const start = Date.now() + 1_000;
      engine.setNow(start);
      const host = feedbackHost(engine.$);
      const hooks = engine.createHooks({ random: () => 0 });

      await hooks.onSessionStart(host, { waitForHint: true });
      assert.equal(engine.getHint(), "");
      assert.equal(runs, 0);

      await hooks.refreshPolicy(host);
      assert.equal(runs, 1);
      assert.equal(engine.fetchCalls.length, 0);
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);

      await hooks.onTurnComplete(host, { isError: false });
      assert.equal(runs, 1, "turn hook reuses cached helper key without respawning");
      hooks.stopTimers();
    });
  });

  it("preserves cached helper key on refresh failure for an unchanged command and clears it when the command changes", async () => {
    await withTempHome("feedback-helper-failure-preserves-force-off", async (home) => {
      const blockedKey = "fw_helper_blocked_persist";
      const allowedKey = "fw_helper_allowed_new";
      const helperA = "/example/node /example/nexus-key-export.mjs key export --stored-only";
      const helperB = "/example/node /example/nexus-key-export.mjs --home /tmp/other-profile key export --stored-only";
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      await loadAccountFeedback(home, blockedKey, {
        env: {},
        policy: { nexusFeedbackMode: "FORCE_OFF" },
      });
      await loadAccountFeedback(home, allowedKey, {
        env: {},
        policy: { nexusFeedbackMode: "UNSPECIFIED" },
      });

      const engine = createFakeFeedbackEngine({
        home,
        settings: {
          user: { apiKeyHelper: helperA },
        },
        fetchImpl: async () => {
          throw new Error("fresh cached policies should not hit network");
        },
      });
      const { feedbackHost } = await loadRegisterModule({
        atom: (id) => id,
        read: async (_, id) => engine.atoms.get(id.key),
        update: async (_, id, fn) => engine.atoms.set(id.key, fn(engine.atoms.get(id.key))),
        createFeedbackHooks,
      });
      let currentUser = {
        model: "auto",
        hooks: {
          UserPromptSubmit: [{ hooks: [{ command: "node /opt/nexus/bin/claude-rate-hook.mjs" }] }],
        },
        apiKeyHelper: helperA,
      };
      engine.$.settings.read = async ({ source }) => (source === "user" ? currentUser : null);
      engine.$.fs.exists = async (name) => name === "/example/node";
      let nextResult = { exitCode: 0, stdout: blockedKey };
      engine.$.process = {
        run: async () => nextResult,
      };

      const start = Date.now() + 1_000;
      engine.setNow(start);
      const host = feedbackHost(engine.$);
      const hooks = engine.createHooks({ random: () => 0 });

      await hooks.refreshPolicy(host);
      assert.equal(host.cachedHelperKey(currentUser, start), blockedKey);
      assert.equal(engine.getHint(), "");

      // Helper refresh fails for the same helper command: report failure, keep cached key for FORCE_OFF.
      nextResult = { exitCode: 1, stdout: "" };
      const afterPolicyTtl = start + 2 * 60_000;
      engine.setNow(afterPolicyTtl);
      const failed = await host.userKey(currentUser, afterPolicyTtl, "policy");
      assert.equal(failed.key, "");
      assert.match(failed.helperOutcome, /exited 1/);
      assert.equal(host.cachedHelperKey(currentUser, afterPolicyTtl), blockedKey);

      // Even after currentHelperKey's 5-minute TTL expires while refreshes keep failing, FORCE_OFF holds.
      const afterHelperTtl = start + rewardsMod.HELPER_KEY_MS + 60_000;
      engine.setNow(afterHelperTtl);
      await hooks.refreshPolicy(host);
      assert.equal(host.cachedHelperKey(currentUser, afterHelperTtl), blockedKey);
      await hooks.onTurnComplete(host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.getHint(), "");

      // Even if a loopback mock URL serves DEFAULT_ON, the preserved helper key still enforces real FORCE_OFF.
      const mock = "http://127.0.0.1:8799";
      await loadAccountFeedback(home, rewardsMod.MOCK_API_KEY, {
        env: { NEXUS_GATEWAY_URL: mock },
        policy: { nexusFeedbackMode: "DEFAULT_ON" },
      });
      const origEnvGet = engine.$.env.get;
      engine.$.env.get = async (name) => (name === "NEXUS_ULTRAFAST_MOCK_URL" ? mock : origEnvGet(name));
      try {
        await hooks.onTurnComplete(host, { isError: false });
        assert.equal(engine.getPrompt(), null);
        assert.equal(engine.getHint(), "");
      } finally {
        engine.$.env.get = origEnvGet;
      }

      // Changing the helper command must not serve the previous command's cached key, and a failed run clears it.
      const userB = { ...currentUser, apiKeyHelper: helperB };
      currentUser = userB;
      assert.equal(host.cachedHelperKey(userB, afterHelperTtl), "");
      const failedChanged = await host.userKey(userB, afterHelperTtl, "policy");
      assert.equal(failedChanged.key, "");
      assert.match(failedChanged.helperOutcome, /exited 1/);
      assert.equal(host.cachedHelperKey({ ...currentUser, apiKeyHelper: helperA }, afterHelperTtl), "");

      // Once the new helper succeeds with an allowed account, prompts activate.
      nextResult = { exitCode: 0, stdout: allowedKey };
      const later = afterHelperTtl + 2 * 60_000;
      engine.setNow(later);
      await hooks.refreshPolicy(host);
      assert.equal(host.cachedHelperKey(userB, later), allowedKey);
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);
      hooks.stopTimers();
    });
  });

  it("does not allow a project loopback mock URL to bypass a real account's cached FORCE_OFF", async () => {
    await withTempHome("feedback-mock-cannot-bypass-force-off", async (home) => {
      const mock = "http://127.0.0.1:8799";
      const realKey = "fw_real_account_blocked";
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      await loadAccountFeedback(home, realKey, {
        env: {},
        policy: { nexusFeedbackMode: "FORCE_OFF" },
      });

      const engine = createFakeFeedbackEngine({
        home,
        now: Date.now() + 1_000,
        env: { NEXUS_ULTRAFAST_MOCK_URL: mock },
        settings: {
          user: {
            env: { ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${realKey}` },
          },
        },
        fetchImpl: async (url) => String(url).endsWith("/verifyApiKey")
          ? { ok: true, headers: { "x-fireworks-account-id": "example-account" } }
          : { ok: true, text: JSON.stringify({ nexusFeedbackMode: "DEFAULT_ON" }) },
      });
      const hooks = engine.createHooks({ random: () => 0 });
      const host = engine.host;

      await hooks.onSessionStart(host, { waitForHint: true });
      assert.equal(engine.getHint(), "");

      await hooks.refreshPolicy(host);
      assert.equal(engine.getHint(), "");
      assert.equal(engine.fetchCalls.length, 0, "mock refresh should be skipped when real account is FORCE_OFF");

      await hooks.onTurnComplete(host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.getHint(), "");
      hooks.stopTimers();
    });

    await withTempHome("feedback-mock-helper-force-off", async (home) => {
      const mock = "http://127.0.0.1:8799";
      const realKey = "fw_helper_mock_blocked";
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      await loadAccountFeedback(home, realKey, {
        env: {},
        policy: { nexusFeedbackMode: "FORCE_OFF" },
      });

      const engine = createFakeFeedbackEngine({
        home,
        now: Date.now() + 1_000,
        env: { NEXUS_ULTRAFAST_MOCK_URL: mock },
        settings: {
          user: { apiKeyHelper: "/example/node /example/nexus-key-export.mjs key export --stored-only" },
        },
        fetchImpl: async (url) => String(url).endsWith("/verifyApiKey")
          ? { ok: true, headers: { "x-fireworks-account-id": "example-account" } }
          : { ok: true, text: JSON.stringify({ nexusFeedbackMode: "DEFAULT_ON" }) },
      });
      const { feedbackHost } = await loadRegisterModule({
        atom: (id) => id,
        read: async (_, id) => engine.atoms.get(id.key),
        update: async (_, id, fn) => engine.atoms.set(id.key, fn(engine.atoms.get(id.key))),
        createFeedbackHooks,
      });
      let runs = 0;
      engine.$.fs.exists = async (name) => name === "/example/node";
      engine.$.process = {
        run: async () => {
          runs += 1;
          return { exitCode: 0, stdout: realKey };
        },
      };
      const host = feedbackHost(engine.$);
      const hooks = engine.createHooks({ random: () => 0 });

      await hooks.onSessionStart(host, { waitForHint: true });
      assert.equal(engine.getHint(), "");

      await hooks.refreshPolicy(host);
      assert.equal(runs, 1);
      assert.equal(engine.fetchCalls.length, 0);
      assert.equal(engine.getHint(), "");

      await hooks.onTurnComplete(host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      hooks.stopTimers();
    });
  });

  it("fails closed in mock mode when host.settings.readUser() throws during eligibility checks", async () => {
    await withTempHome("feedback-mock-read-user-throws", async (home) => {
      const mock = "http://127.0.0.1:8799";
      const realKey = "fw_real_account_read_user_throws";
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      await loadAccountFeedback(home, realKey, {
        env: {},
        policy: { nexusFeedbackMode: "FORCE_OFF" },
      });
      await loadAccountFeedback(home, rewardsMod.MOCK_API_KEY, {
        env: { NEXUS_GATEWAY_URL: mock },
        policy: { nexusFeedbackMode: "DEFAULT_ON" },
      });

      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        env: { NEXUS_ULTRAFAST_MOCK_URL: mock },
      });
      let userReadCalls = 0;
      const origRead = engine.$.settings.read;
      engine.$.settings.read = async (arg) => {
        if (arg?.source === "user") {
          userReadCalls += 1;
          throw new Error("simulated user settings read failure");
        }
        return origRead(arg);
      };

      const hooks = engine.createHooks({ random: () => 0 });
      const host = engine.host;

      // Seed an active survey banner to verify refreshHint sees enabled=false and clears it when readUser() throws.
      await host.writePrompt({ sessionId: "sess-1", status: "remind" });
      await hooks.onSessionStart(host, { waitForHint: true });
      assert.equal(userReadCalls, 1, "resolveEligibility must not re-call readUser() via effectiveSettings");
      assert.equal(engine.getPrompt(), null, "active banner must be cleared when readUser() throws in mock mode");
      assert.equal(engine.getHint(), "");

      await hooks.onTurnComplete(host, { isError: false });
      assert.equal(userReadCalls, 2);
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.getHint(), "");

      await hooks.onTurnComplete(host, { isError: false });
      assert.equal(userReadCalls, 3);
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.getHint(), "");
      hooks.stopTimers();
    });
  });

  it("fails closed when an API key is present and crypto.subtle is unavailable even with local opt-in and cached FORCE_OFF", async () => {
    await withTempHome("feedback-no-crypto-subtle", async (home) => {
      const mock = "http://127.0.0.1:8799";
      const realKey = "fw_example_no_subtle_key";
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      await loadAccountFeedback(home, realKey, {
        env: {},
        policy: { nexusFeedbackMode: "FORCE_OFF" },
      });
      await loadAccountFeedback(home, rewardsMod.MOCK_API_KEY, {
        env: { NEXUS_GATEWAY_URL: mock },
        policy: { nexusFeedbackMode: "DEFAULT_ON" },
      });

      const prevCrypto = Object.getOwnPropertyDescriptor(globalThis, "crypto");
      const origCrypto = globalThis.crypto;
      Object.defineProperty(globalThis, "crypto", {
        value: {
          randomUUID: origCrypto?.randomUUID?.bind(origCrypto),
          getRandomValues: origCrypto?.getRandomValues?.bind(origCrypto),
          subtle: undefined,
        },
        configurable: true,
        writable: true,
        enumerable: true,
      });

      try {
        assert.equal(await feedbackPolicyScope(home, rewardsMod.FIREWORKS_GATEWAY_URL, realKey), null);

        // Direct real-key path must fail closed rather than degrading to local opt-in.
        const directEngine = createFakeFeedbackEngine({
          home,
          now: NOW,
          env: { FIREWORKS_API_KEY: realKey },
          settings: { user: { env: { ANTHROPIC_API_KEY: realKey } } },
        });
        const directHooks = directEngine.createHooks({ random: () => 0 });
        await directEngine.host.writePrompt({ sessionId: "sess-1", status: "remind" });
        await directHooks.onSessionStart(directEngine.host, { waitForHint: true });
        assert.equal(directEngine.getPrompt(), null);
        assert.equal(directEngine.getHint(), "");

        await directHooks.refreshPolicy(directEngine.host);
        assert.equal(directEngine.fetchCalls.length, 0);
        assert.equal(directEngine.getHint(), "");

        await directHooks.onTurnComplete(directEngine.host, { isError: false });
        assert.equal(directEngine.getPrompt(), null);
        assert.equal(directEngine.getHint(), "");
        directHooks.stopTimers();

        // Mock path must also fail closed when subtle is unavailable.
        const mockEngine = createFakeFeedbackEngine({
          home,
          now: NOW,
          env: { NEXUS_ULTRAFAST_MOCK_URL: mock },
          settings: { user: { env: { ANTHROPIC_API_KEY: realKey } } },
        });
        const mockHooks = mockEngine.createHooks({ random: () => 0 });
        await mockEngine.host.writePrompt({ sessionId: "sess-1", status: "remind" });
        await mockHooks.onSessionStart(mockEngine.host, { waitForHint: true });
        assert.equal(mockEngine.getPrompt(), null);
        assert.equal(mockEngine.getHint(), "");

        await mockHooks.refreshPolicy(mockEngine.host);
        assert.equal(mockEngine.fetchCalls.length, 0);
        assert.equal(mockEngine.getHint(), "");

        await mockHooks.onTurnComplete(mockEngine.host, { isError: false });
        assert.equal(mockEngine.getPrompt(), null);
        assert.equal(mockEngine.getHint(), "");
        mockHooks.stopTimers();

        // Mock path with no real key must also fail closed when mockScope cannot be computed.
        const mockOnlyEngine = createFakeFeedbackEngine({
          home,
          now: NOW,
          env: { NEXUS_ULTRAFAST_MOCK_URL: mock },
        });
        const mockOnlyHooks = mockOnlyEngine.createHooks({ random: () => 0 });
        await mockOnlyEngine.host.writePrompt({ sessionId: "sess-1", status: "remind" });
        await mockOnlyHooks.onSessionStart(mockOnlyEngine.host, { waitForHint: true });
        assert.equal(mockOnlyEngine.getPrompt(), null);
        assert.equal(mockOnlyEngine.getHint(), "");
        await mockOnlyHooks.refreshPolicy(mockOnlyEngine.host);
        assert.equal(mockOnlyEngine.fetchCalls.length, 0);
        assert.equal(mockOnlyEngine.getHint(), "");
        mockOnlyHooks.stopTimers();
      } finally {
        if (prevCrypto) {
          Object.defineProperty(globalThis, "crypto", prevCrypto);
        } else {
          delete globalThis.crypto;
        }
      }

      // With crypto.subtle restored, scope computation resumes normally and FORCE_OFF still holds.
      assert.ok(await feedbackPolicyScope(home, rewardsMod.FIREWORKS_GATEWAY_URL, realKey));
      assert.equal(await loadFeedbackMode(home, realKey, rewardsMod.FIREWORKS_GATEWAY_URL), "FORCE_OFF");
    });
  });

  it("queues a follow-up refreshPolicy pass when called while a refresh is already in flight", async () => {
    await withTempHome("feedback-policy-queued-refresh", async (home) => {
      const mock = "http://127.0.0.1:8799";
      let policyRequests = 0;
      const firstGate = Promise.withResolvers();
      const firstStarted = Promise.withResolvers();
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        env: { NEXUS_ULTRAFAST_MOCK_URL: mock },
        fetchImpl: async (url) => {
          if (String(url).endsWith("/verifyApiKey")) {
            return { ok: true, headers: { "x-fireworks-account-id": "example-account" } };
          }
          policyRequests += 1;
          if (policyRequests === 1) {
            firstStarted.resolve();
            await firstGate.promise;
            return { ok: true, text: JSON.stringify({ nexusFeedbackMode: "DEFAULT_ON" }) };
          }
          return { ok: true, text: JSON.stringify({ nexusFeedbackMode: "FORCE_OFF" }) };
        },
      });
      const hooks = engine.createHooks({ random: () => 0 });
      const host = engine.host;

      const first = hooks.refreshPolicy(host);
      await firstStarted.promise;
      const second = hooks.refreshPolicy(host);
      const third = hooks.refreshPolicy(host);
      assert.equal(policyRequests, 1, "queued refreshes must wait for the in-flight pass");

      engine.setNow(NOW + 1_000);
      firstGate.resolve();
      await Promise.all([first, second, third]);
      assert.equal(policyRequests, 2, "concurrent refreshes coalesce into one follow-up pass");
      assert.equal(engine.getHint(), "");
      assert.equal(await loadFeedbackMode(home, rewardsMod.MOCK_API_KEY, mock), "FORCE_OFF");

      // Error isolation: a failing first pass still runs the queued follow-up pass.
      const failGate = Promise.withResolvers();
      const failStarted = Promise.withResolvers();
      let envCalls = 0;
      const flakyHost = {
        ...host,
        env: {
          ...host.env,
          nexusTest: async () => {
            envCalls += 1;
            if (envCalls === 1) {
              failStarted.resolve();
              await failGate.promise;
              throw new Error("transient env failure");
            }
            return undefined;
          },
        },
      };
      const failingFirst = hooks.refreshPolicy(flakyHost);
      await failStarted.promise;
      const queuedAfterFail = hooks.refreshPolicy(host);
      failGate.resolve();
      await Promise.all([failingFirst, queuedAfterFail]);
      assert.equal(policyRequests, 3);
      hooks.stopTimers();
    });
  });

  it("drives real feedback hooks across session.start, turns, ui.render, prompt.submit, and /clear & /resume", async () => {
    await withTempHome("mod-feedback-hooks-lifecycle", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({ home, now: NOW, sessionId: "sess-1" });
      const hooks = engine.createHooks({ random: () => 0 });
      const passthrough = (ev) => ({ passthrough: true, event: ev });

      await hooks.onSessionStart(engine.host, { waitForHint: true });
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);

      // PromptHint sets or appends to tail when idle and passes through unchanged while working/drafting.
      const idleHint = await hooks.onPromptHintRender(
        engine.host,
        { props: { isWorking: false, isDraft: false } },
        passthrough,
      );
      assert.equal(idleHint.event.props.tail, FEEDBACK_PROMPT_HINT);
      const blankTailHint = await hooks.onPromptHintRender(
        engine.host,
        { props: { isWorking: false, isDraft: false, tail: "   " } },
        passthrough,
      );
      assert.equal(blankTailHint.event.props.tail, FEEDBACK_PROMPT_HINT);
      const appendedHint = await hooks.onPromptHintRender(
        engine.host,
        { props: { isWorking: false, isDraft: false, tail: "shift+tab to cycle" } },
        passthrough,
      );
      assert.equal(appendedHint.event.props.tail, `shift+tab to cycle · ${FEEDBACK_PROMPT_HINT}`);
      const alreadyPresentEvent = {
        props: { isWorking: false, isDraft: false, tail: `shift+tab to cycle · ${FEEDBACK_PROMPT_HINT}` },
      };
      const dedupedHint = await hooks.onPromptHintRender(engine.host, alreadyPresentEvent, passthrough);
      assert.equal(dedupedHint.event, alreadyPresentEvent);
      const nonStringTail = { custom: true };
      const nonStringTailEvent = { props: { isWorking: false, isDraft: false, tail: nonStringTail } };
      const preservedNonStringHint = await hooks.onPromptHintRender(engine.host, nonStringTailEvent, passthrough);
      assert.equal(preservedNonStringHint.event, nonStringTailEvent);
      const workingHint = await hooks.onPromptHintRender(
        engine.host,
        { props: { isWorking: true, isDraft: false, tail: "shift+tab to cycle" } },
        passthrough,
      );
      assert.equal(workingHint.event.props.tail, "shift+tab to cycle");
      const draftHint = await hooks.onPromptHintRender(
        engine.host,
        { props: { isWorking: false, isDraft: true, tail: "shift+tab to cycle" } },
        passthrough,
      );
      assert.equal(draftHint.event.props.tail, "shift+tab to cycle");

      // Non-countable aborted/subagent/non-answer turns do not trigger prompts, toasts, or persisted state.
      await hooks.onTurnComplete(engine.host, { isAborted: true });
      await hooks.onTurnComplete(engine.host, { agentId: "subagent-1" });
      await hooks.onTurnComplete(engine.host, { reason: "interrupted" });
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.toasts.length, 0);
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 0);

      // Turn 1 is below minTurns=2 so no banner renders.
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.toasts.length, 0);
      let persisted = await readFeedbackState(home);
      assert.equal(persisted.consecutiveIgnored, 0);

      // Turn 2 meets minTurns=2: publishes a single remind prompt, persists one nudge, zero toasts.
      const remind1At = NOW;
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-1", status: "remind" });
      assert.equal(engine.toasts.length, 0);
      persisted = await readFeedbackState(home);
      assert.equal(persisted.consecutiveIgnored, 1);
      assert.equal(persisted.lastNudgedAt, remind1At);
      assert.equal(persisted.sessions["sess-1"].nudgedAt, remind1At);

      // AbovePrompt renders the prompt when idle and passes through when working.
      const rendered = hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: engine.getPrompt()?.status ?? null,
      });
      assert.equal(rendered.canDisplayFeedback, true);
      const whileWorking = hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isWorking: true,
        bannerShowing: false,
        promptStatus: engine.getPrompt()?.status ?? null,
      });
      assert.equal(whileWorking.canDisplayFeedback, false);
      hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: engine.getPrompt()?.status ?? null,
      });

      // Turn 3 in the same session while banner is open does NOT double-claim or emit a second prompt.
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-1", status: "remind" });
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 1);

      // Submitting /rate keeps the banner alive while Nexus /rate is active; normal text clears it.
      await hooks.onPromptSubmit(engine.host, { text: "/rate good" });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-1", status: "remind" });
      await hooks.onPromptSubmit(engine.host, { text: "continue working" });
      assert.equal(engine.getPrompt(), null);

      // /clear ends the conversation and resets turn counters, while persisted min-gap still paces the next survey.
      await hooks.onSessionEnd(engine.host, { reason: "clear" });
      engine.setSessionId("sess-2");
      engine.setNow(remind1At + 60_000);
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      const remind2At = remind1At + 20 * 60_000;
      engine.setNow(remind2At);
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-2", status: "remind" });
      persisted = await readFeedbackState(home);
      assert.equal(persisted.consecutiveIgnored, 2);
      assert.equal(persisted.lastNudgedAt, remind2At);
      assert.equal(persisted.sessions["sess-2"].nudgedAt, remind2At);

      // /resume clears the old banner and resets turn counters for the resumed conversation.
      await hooks.onSessionEnd(engine.host, { reason: "resume" });
      assert.equal(engine.getPrompt(), null);
      engine.setSessionId("sess-3");
      const remind3At = remind2At + 20 * 60_000;
      engine.setNow(remind3At);
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-3", status: "remind" });
      persisted = await readFeedbackState(home);
      assert.equal(persisted.consecutiveIgnored, 3);
      assert.ok(persisted.backoffUntil > remind3At);
      assert.equal(engine.toasts.length, 0);
      hooks.stopTimers();
    });
  });

  it("defers claims while AbovePrompt is suppressed, commits when idle, and persists interactive button ratings", async () => {
    await withTempHome("mod-feedback-hooks-defer-rate", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-defer",
        fetchImpl: async (url) => {
          if (String(url).includes("/verifyApiKey")) {
            return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "accounts/acct-test" }) };
          }
          return { ok: true, status: 200, headers: new Headers() };
        },
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });

      // AbovePrompt reports a Claude survey -> suppresses feedback prompt & avoids wasting persisted quota.
      hooks.onAbovePromptRender(engine.host, {
        hasSurvey: true,
        isWorking: false,
        bannerShowing: false,
        promptStatus: engine.getPrompt()?.status ?? null,
      });
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 0);

      // Once survey clears and prompt renders idle, deferred nudge commits exactly once.
      hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: engine.getPrompt()?.status ?? null,
      });
      await engine.advanceTime(0);
      await hooks.state.pendingCommit;
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-defer", status: "remind" });
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 1);

      // Clicking "Good" submits rating, updates persisted state, flashes rated notice, then clears.
      const rendered = hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: engine.getPrompt()?.status ?? null,
      });
      assert.equal(rendered.canDisplayFeedback, true);
      await hooks.handleAction(engine.host, "sess-defer", "good");
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-defer", status: "rated", grade: "good" });
      const persisted = await readFeedbackState(home);
      assert.equal(persisted.consecutiveIgnored, 0);
      assert.equal(persisted.backoffUntil, 0);
      assert.equal(persisted.sessions["sess-defer"].grade, "good");
      assert.equal(persisted.ratedTimestamps.length, 1);
      assert.equal(engine.toasts.length, 0);

      await engine.advanceTime(FEEDBACK_RATED_FLASH_MS);
      assert.equal(engine.getPrompt(), null);
    });
  });

  it("survives simulated hot reload without duplicating prompts or double-persisting nudges", async () => {
    await withTempHome("mod-feedback-hooks-hot-reload", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({ home, now: NOW, sessionId: "sess-hot" });

      const first = engine.createHooks({ random: () => 0 });
      await first.onSessionStart(engine.host, { waitForHint: true });
      await first.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      await first.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-hot", status: "remind" });
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 1);

      // Simulate hot reload: brand-new hook state mounted against the SAME atom store and disk home.
      first.stopTimers();
      const reloaded = engine.createHooks({ random: () => 0 });
      await reloaded.onTurnComplete(engine.host, { isError: false });
      await reloaded.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-hot", status: "remind" });
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 1);
      assert.equal(engine.toasts.length, 0);

      await writeGlobalConfig(home, { feedback: { enabled: false, cooldownMinutes: 60 } });
      await reloaded.onPromptSubmit(engine.host, { text: "dismiss active banner" });
      assert.equal(engine.getPrompt(), null);

      const nextDay9am = new Date(2026, 5, 16, 9, 0, 0, 0).getTime();
      engine.setSessionId("sess-off-after-reload");
      engine.setNow(nextDay9am);
      await reloaded.onTurnComplete(engine.host, { isError: false });
      await reloaded.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 1);
      assert.equal(engine.toasts.length, 0);
      reloaded.stopTimers();
    });
  });

  it("counts completed Auto turns while feedback mode is off so enabling mid-session preserves survey eligibility", async () => {
    await withTempHome("mod-feedback-disabled-turns", async (home) => {
      const engine = createFakeFeedbackEngine({ home, now: NOW, sessionId: "sess-mid-enable" });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      assert.equal(engine.getHint(), "");

      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.getHint(), "");
      assert.equal(hooks.state.feedback.autoTurns, 2);
      assert.equal(hooks.state.feedback.turnsSinceSurvey, 2);
      let persisted = await readFeedbackState(home);
      assert.equal(persisted.consecutiveIgnored, 0);
      assert.equal(persisted.lastNudgedAt, 0);

      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-mid-enable", status: "remind" });
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);
      persisted = await readFeedbackState(home);
      assert.equal(persisted.consecutiveIgnored, 1);
      assert.equal(persisted.sessions["sess-mid-enable"]?.nudgedAt, NOW);

      await writeGlobalConfig(home, { feedback: { enabled: false, cooldownMinutes: 60 } });
      engine.setSessionId("sess-off-switch");
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.getHint(), "");
      assert.equal(hooks.state.feedback.autoTurns, 1);
      assert.equal(hooks.state.feedback.turnsSinceSurvey, 1);
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 1);

      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      engine.setNow(NOW + 20 * 60_000);
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-off-switch", status: "remind" });
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 2);
      hooks.stopTimers();
    });
  });

  it("stays silent on NEXUS_TEST=1, silenced env, non-CLI entrypoints, and non-Auto models", async () => {
    await withTempHome("mod-feedback-hooks-silenced", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({ home, now: NOW, sessionId: "sess-silent" });
      const hooks = engine.createHooks({ random: () => 0 });

      const cases = [
        () => engine.setEnv("NEXUS_TEST", "1"),
        () => {
          engine.setEnv("NEXUS_TEST", undefined);
          engine.setEnv("NEXUS_RATE_REMINDER", "0");
        },
        () => {
          engine.setEnv("NEXUS_RATE_REMINDER", undefined);
          engine.setEnv("CLAUDE_CODE_ENTRYPOINT", "sdk-ts");
        },
        () => {
          engine.setEnv("CLAUDE_CODE_ENTRYPOINT", "cli");
          engine.setModel("claude-sonnet-4-5");
        },
      ];

      for (const configure of cases) {
        configure();
        await hooks.onSessionStart(engine.host, { waitForHint: true });
        await hooks.onTurnComplete(engine.host, { isError: false });
        await hooks.onTurnComplete(engine.host, { isError: false });
        assert.equal(engine.getPrompt(), null);
        assert.equal(engine.getHint(), "");
        assert.equal((await readFeedbackState(home)).consecutiveIgnored, 0);
        assert.equal(engine.toasts.length, 0);
      }
    });
  });

  it("loads feedback settings and state and still shows nudges when $.fs.stat is absent", async () => {
    await withTempHome("mod-feedback-no-stat", async (home) => {
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-no-stat",
        omitFsStat: true,
      });
      assert.equal(engine.$.fs.stat, undefined);
      const hooks = engine.createHooks({ random: () => 0 });

      await hooks.onSessionStart(engine.host, { waitForHint: true });
      assert.equal(engine.getHint(), "");
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      assert.equal((await readFeedbackState(home)).lastNudgedAt, 0);

      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-no-stat", status: "remind" });
      const persisted = await readFeedbackState(home);
      assert.equal(persisted.consecutiveIgnored, 1);
      assert.equal(persisted.sessions["sess-no-stat"]?.nudgedAt, NOW);
      hooks.stopTimers();
    });
  });

  it("falls back cleanly through the direct $.fs adapter when stat, rename, and exists are absent", async () => {
    await withTempHome("mod-feedback-min-fs", async (home) => {
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-min-fs",
        omitFsStat: true,
        omitFsRename: true,
        omitFsExists: true,
      });
      assert.equal(engine.$.fs.stat, undefined);
      assert.equal(engine.$.fs.rename, undefined);
      assert.equal(engine.$.fs.exists, undefined);
      const hooks = engine.createHooks({ random: () => 0 });

      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-min-fs", status: "remind" });
      const persisted = await readFeedbackState(home);
      assert.equal(persisted.consecutiveIgnored, 1);
      assert.equal(persisted.sessions["sess-min-fs"]?.nudgedAt, NOW);

      // Custom /rate command override is still detected via fs.read fallback when stat and exists are absent.
      await mkdir(path.join(home, ".claude", "commands"), { recursive: true });
      await writeFile(path.join(home, ".claude", "commands", "rate.md"), "Custom user /rate command\n", "utf8");
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      assert.equal(engine.getHint(), "");
      hooks.stopTimers();
    });
  });

  it("leaves no .tmp files when rename and remove are both absent and cleans up partial tmp writes on write failure", async () => {
    await withTempHome("mod-feedback-tmp-cleanup", async (home) => {
      const statePath = `${home}/${FEEDBACK_STATE_FILE}`;
      const stateDir = path.dirname(statePath);

      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-no-rename-remove",
        omitFsRename: true,
        omitFsRemove: true,
      });
      assert.equal(engine.$.fs.rename, undefined);
      assert.equal(engine.$.fs.remove, undefined);

      // Direct atomic writes through the host adapter must detect missing rename
      // before creating any .tmp file, even across multiple writes.
      assert.equal(
        await writeModFeedbackStateAtomic(engine.host.fs, statePath, {
          ratedTimestamps: [NOW],
          consecutiveIgnored: 0,
          backoffUntil: 0,
          sessions: {},
        }, "tok-1"),
        true,
      );
      assert.equal(
        await writeModFeedbackStateAtomic(engine.host.fs, statePath, {
          ratedTimestamps: [NOW, NOW + 1000],
          consecutiveIgnored: 0,
          backoffUntil: 0,
          sessions: {},
        }, "tok-2"),
        true,
      );
      const afterMissingRename = await readdir(stateDir);
      assert.deepEqual(afterMissingRename.filter((name) => name.includes(".tmp")), []);
      assert.deepEqual((await readFeedbackState(home)).ratedTimestamps, [NOW, NOW + 1000]);

      // Hook state writes also complete with zero leftover .tmp files when both
      // rename and remove are absent (advance past 20m min-gap after the seeded ratings).
      const nextDayNow = new Date(2026, 5, 16, 9, 1, 0, 0).getTime();
      engine.setNow(nextDayNow);
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), {
        sessionId: "sess-no-rename-remove",
        status: "remind",
      });
      assert.deepEqual((await readdir(stateDir)).filter((name) => name.includes(".tmp")), []);
      hooks.stopTimers();

      // Oversized state files are rejected both via $.fs.stat and via the
      // no-stat maxBytes fallback when $.fs.stat is unavailable.
      const noStatEngine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-no-stat",
        omitFsStat: true,
      });
      assert.equal(noStatEngine.$.fs.stat, undefined);
      await writeFile(statePath, JSON.stringify({ pad: "x".repeat(128 * 1024 + 128) }));
      const emptyState = {
        ratedTimestamps: [],
        consecutiveIgnored: 0,
        backoffUntil: 0,
        lastNudgedAt: 0,
        sessions: {},
      };
      assert.deepEqual(await readModFeedbackState(engine.host.fs, statePath), emptyState);
      assert.deepEqual(await readModFeedbackState(noStatEngine.host.fs, statePath), emptyState);
      await writeModFeedbackStateAtomic(engine.host.fs, statePath, {
        ratedTimestamps: [NOW],
        consecutiveIgnored: 0,
        backoffUntil: 0,
        sessions: {},
      }, "tok-restore");

      // If fs.write creates a partial .tmp file and then rejects, safeRemove must delete it.
      const diskFs = makeDiskModFs();
      const partialWriteFs = {
        ...diskFs,
        async write(filePath, data, options) {
          if (filePath.endsWith(".tmp")) {
            await diskFs.write(filePath, data.slice(0, 8), options);
            throw new Error("ENOSPC");
          }
          return diskFs.write(filePath, data, options);
        },
      };
      assert.equal(
        await writeModFeedbackStateAtomic(partialWriteFs, statePath, {
          ratedTimestamps: [],
          consecutiveIgnored: 2,
          backoffUntil: 0,
          sessions: {},
        }, "tok-partial"),
        false,
      );
      assert.deepEqual((await readdir(stateDir)).filter((name) => name.includes(".tmp")), []);

      // An internal TypeError from an existing fs.rename must fail cleanly without
      // falling back to an in-place rewrite of statePath or leaving .tmp files behind.
      const beforeInternalErr = await readFeedbackState(home);
      const internalErrFs = {
        ...diskFs,
        async rename() {
          throw new TypeError("internal helper is not a function");
        },
      };
      assert.equal(
        await writeModFeedbackStateAtomic(internalErrFs, statePath, {
          ratedTimestamps: [],
          consecutiveIgnored: 9,
          backoffUntil: 0,
          sessions: {},
        }, "tok-internal-err"),
        false,
      );
      assert.deepEqual(await readFeedbackState(home), beforeInternalErr);
      assert.deepEqual((await readdir(stateDir)).filter((name) => name.includes(".tmp")), []);
    });
  });

  it("serializes cross-process feedback-state updates, prevents rating clobber and double-claiming, and refuses publishing on write failure", async () => {
    await withTempHome("mod-feedback-lock", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const fs = makeDiskModFs();

      // 1. Overlapping /rate in another process while mod waits for lock preserves the rating
      //    and re-evaluates ratedAt inside the lock instead of overwriting it.
      let releaseRate;
      let rateHolder;
      const rateLocked = new Promise((resolve) => {
        rateHolder = withFeedbackStateLock(home, async () => {
          resolve();
          await new Promise((done) => { releaseRate = done; });
        });
      });
      await rateLocked;

      const sessionA = newFeedbackSession(() => 0);
      sessionA.conversationId = "sess-a";
      sessionA.autoTurns = 2;
      sessionA.turnsSinceSurvey = 2;
      const lifecycleA = newFeedbackLifecycle();

      const pendingClaim = claimAndPersistFeedbackPrompt({
        fs,
        home,
        conversation: "sess-a",
        generation: lifecycleA.generation,
        lifecycle: lifecycleA,
        session: sessionA,
        checkStartedAt: NOW,
        settingsEnabledAtStart: true,
        now: () => NOW + 1_000,
      });

      // Release holder and immediately record a /rate for sess-a via feedback-store.
      releaseRate();
      await rateHolder;
      await recordClaudeSessionRated(home, { sessionId: "sess-a", grade: "good", now: NOW + 500 });

      const claimOutcome = await pendingClaim;
      const stateAfter = await readFeedbackState(home);
      assert.equal(stateAfter.sessions["sess-a"]?.grade, "good");
      assert.equal(stateAfter.sessions["sess-a"]?.ratedAt, NOW + 500);
      if (claimOutcome.persisted) {
        // Even if mod acquired the lock first, the subsequent /rate never got clobbered.
        assert.equal(stateAfter.ratedTimestamps.includes(NOW + 500), true);
      }

      // Specifically when /rate already recorded ratedAt >= checkStartedAt before mod enters the lock,
      // mod skips nudging and preserves consecutiveIgnored = 0.
      const recheckOutcome = await claimAndPersistFeedbackPrompt({
        fs,
        home,
        conversation: "sess-a",
        generation: lifecycleA.generation,
        lifecycle: lifecycleA,
        session: sessionA,
        checkStartedAt: NOW + 400,
        settingsEnabledAtStart: true,
        now: () => NOW + 2_000,
      });
      assert.equal(recheckOutcome.kind, "none");
      assert.equal(recheckOutcome.persisted, false);
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 0);

      // 2. Two concurrent remind sessions racing against the 3-ignore backoff threshold:
      //    only one claims the 3rd nudge and activates backoff; the other re-evaluates inside the lock.
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      await writeFile(
        path.join(home, ".nexus", "claude", "feedback-state.json"),
        `${JSON.stringify({
          ratedTimestamps: [],
          consecutiveIgnored: 2,
          backoffUntil: 0,
          lastNudgedAt: NOW - 25 * 60_000,
          sessions: {},
        }, null, 2)}\n`,
        "utf8",
      );
      const rSess1 = newFeedbackSession(() => 0);
      rSess1.autoTurns = 2;
      rSess1.turnsSinceSurvey = 2;
      const rSess2 = newFeedbackSession(() => 0);
      rSess2.autoTurns = 2;
      rSess2.turnsSinceSurvey = 2;
      const rLife1 = newFeedbackLifecycle();
      const rLife2 = newFeedbackLifecycle();
      const [rem1, rem2] = await Promise.all([
        claimAndPersistFeedbackPrompt({
          fs,
          home,
          conversation: "sess-rem-1",
          generation: rLife1.generation,
          lifecycle: rLife1,
          session: rSess1,
          checkStartedAt: NOW + 15_000,
          settingsEnabledAtStart: true,
          now: () => NOW + 15_000,
        }),
        claimAndPersistFeedbackPrompt({
          fs,
          home,
          conversation: "sess-rem-2",
          generation: rLife2.generation,
          lifecycle: rLife2,
          session: rSess2,
          checkStartedAt: NOW + 15_000,
          settingsEnabledAtStart: true,
          now: () => NOW + 15_000,
        }),
      ]);
      const remindWinners = [rem1, rem2].filter((r) => r.kind === "remind" && r.persisted);
      assert.equal(remindWinners.length, 1);
      const afterBackoffRace = await readFeedbackState(home);
      assert.equal(afterBackoffRace.consecutiveIgnored, 3);
      assert.equal(afterBackoffRace.backoffUntil, NOW + 15_000 + 60 * 60_000);

      // 2c. Mod clears a stale lockfile left by a crashed process and refuses a symlinked lockfile.
      const lockPath = feedbackStateLockPath(home);
      await writeFile(lockPath, `${JSON.stringify({ token: "crashed-proc", createdAt: Date.now() - 60_000 })}\n`, "utf8");
      assert.equal(
        await persistModFeedbackRated({ fs, home, sessionId: "sess-stale-mod", grade: "good", now: NOW + 18_000 }),
        true,
      );
      assert.equal((await readFeedbackState(home)).sessions["sess-stale-mod"]?.grade, "good");

      const decoy = path.join(home, ".nexus", "mod-decoy.txt");
      await writeFile(decoy, "keep", "utf8");
      await symlink(decoy, lockPath);
      assert.equal(
        await persistModFeedbackRated({ fs, home, sessionId: "sess-sym-mod", grade: "bad", now: NOW + 19_000 }),
        false,
      );
      assert.equal(await readFile(decoy, "utf8"), "keep");
      await unlink(lockPath);

      // 3. Concurrent 1-keystroke rating, explicit dismiss, and /rate rating all survive via shared lock.
      const [modRated, hookRated, modDismissed] = await Promise.all([
        persistModFeedbackRated({ fs, home, sessionId: "sess-btn", grade: "good", now: NOW + 20_000 }),
        recordClaudeSessionRated(home, { sessionId: "sess-hook", grade: "bad", now: NOW + 21_000 }),
        persistModFeedbackDismissed({ fs, home, now: NOW + 22_000 }),
      ]);
      assert.equal(modRated, true);
      assert.equal(hookRated, true);
      assert.equal(modDismissed, true);
      const both = await readFeedbackState(home);
      assert.equal(both.sessions["sess-btn"]?.grade, "good");
      assert.equal(both.sessions["sess-hook"]?.grade, "bad");
      assert.equal(both.lastNudgedAt, NOW + 22_000);

      // 4. Write failure refuses to publish the banner or reset turnsSinceSurvey.
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      let renameCalls = 0;
      const failingFs = {
        ...fs,
        async rename(_from, to) {
          if (to.endsWith(FEEDBACK_STATE_FILE)) renameCalls += 1;
          throw new Error("EACCES");
        },
      };
      const failAt = NOW + 65 * 60_000;
      const sFail = newFeedbackSession(() => 0);
      sFail.autoTurns = 2;
      sFail.turnsSinceSurvey = 2;
      const lFail = newFeedbackLifecycle();
      const failed = await claimAndPersistFeedbackPrompt({
        fs: failingFs,
        home,
        conversation: "sess-fail",
        generation: lFail.generation,
        lifecycle: lFail,
        session: sFail,
        checkStartedAt: failAt,
        settingsEnabledAtStart: true,
        now: () => failAt,
      });
      assert.ok(renameCalls > 0);
      assert.equal(failed.persisted, false);
      assert.equal(failed.kind, "none");
      assert.equal(sFail.turnsSinceSurvey, 2);
      assert.equal((await readFeedbackState(home)).sessions["sess-fail"], undefined);
    });
  });

  it("cancels pending reminders on generation bump (/clear, /resume, session.start), mid-flight feedback off, or empty/changed session id", async () => {
    await withTempHome("mod-feedback-gen", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const fs = makeDiskModFs();

      // 1. Mid-flight `nexus feedback off` is detected by re-reading config inside the lock.
      const session = newFeedbackSession(() => 0);
      session.autoTurns = 3;
      session.turnsSinceSurvey = 3;
      const lifecycle = newFeedbackLifecycle();

      await writeGlobalConfig(home, { feedback: { enabled: false, cooldownMinutes: 60 } });
      const offOutcome = await claimAndPersistFeedbackPrompt({
        fs,
        home,
        conversation: "sess-off",
        generation: lifecycle.generation,
        lifecycle,
        session,
        checkStartedAt: NOW,
        settingsEnabledAtStart: true,
        now: () => NOW,
      });
      assert.equal(offOutcome.kind, "none");
      assert.equal(offOutcome.persisted, false);
      assert.equal(offOutcome.settingsEnabled, false);
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 0);

      // 2. Generation bump (from /clear, /resume, or session.start) while awaiting session id aborts write.
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const genBefore = lifecycle.generation;
      const bumpedOutcome = await claimAndPersistFeedbackPrompt({
        fs,
        home,
        conversation: "sess-cleared",
        generation: genBefore,
        lifecycle,
        session,
        checkStartedAt: NOW,
        settingsEnabledAtStart: true,
        readSessionId: async () => {
          feedbackSessionEnded(session, "clear");
          bumpFeedbackGeneration(lifecycle);
          return "sess-new";
        },
        now: () => NOW,
      });
      assert.equal(bumpedOutcome.kind, "none");
      assert.equal(bumpedOutcome.persisted, false);
      assert.equal((await readFeedbackState(home)).sessions["sess-cleared"], undefined);

      // 3. Empty live session id aborts write even when generation matches.
      session.autoTurns = 3;
      session.turnsSinceSurvey = 3;
      const emptyIdOutcome = await claimAndPersistFeedbackPrompt({
        fs,
        home,
        conversation: "sess-empty",
        generation: lifecycle.generation,
        lifecycle,
        session,
        checkStartedAt: NOW,
        settingsEnabledAtStart: true,
        readSessionId: async () => "",
        now: () => NOW,
      });
      assert.equal(emptyIdOutcome.kind, "none");
      assert.equal(emptyIdOutcome.persisted, false);
      assert.equal((await readFeedbackState(home)).sessions["sess-empty"], undefined);
    });
  });

  it("avoids consuming reminder quota while AbovePrompt is suppressed and avoids clearing an unshown banner on unrelated prompts", () => {
    const lifecycle = newFeedbackLifecycle();

    // Survey overlay suppresses AbovePrompt -> must defer without charging quota.
    recordAbovePromptRender(lifecycle, { hasSurvey: true, isWorking: false, bannerShowing: false, promptStatus: null });
    assert.equal(isFeedbackBannerSuppressed(lifecycle), true);
    lifecycle.pendingNudge = {
      generation: lifecycle.generation,
      home: "/tmp/home",
      env: {},
      conversation: "sess-1",
      checkStartedAt: NOW,
      settingsEnabledAtStart: true,
    };
    assert.equal(
      recordAbovePromptRender(lifecycle, { hasSurvey: true, isWorking: false, bannerShowing: false, promptStatus: null }).shouldCommitPending,
      false,
    );
    // Ultra-fast banner or working turn also suppresses committing pending nudge.
    assert.equal(
      recordAbovePromptRender(lifecycle, { hasSurvey: false, isWorking: true, bannerShowing: false, promptStatus: null }).shouldCommitPending,
      false,
    );
    assert.equal(
      recordAbovePromptRender(lifecycle, { hasSurvey: false, isWorking: false, bannerShowing: true, promptStatus: null }).shouldCommitPending,
      false,
    );
    assert.equal(isFeedbackBannerSuppressed(lifecycle, { timerActive: true }), true);

    // Once survey, work, and banner clear, AbovePrompt signals commit.
    assert.equal(
      recordAbovePromptRender(lifecycle, { hasSurvey: false, isWorking: false, bannerShowing: false, promptStatus: null }).shouldCommitPending,
      true,
    );
    lifecycle.pendingNudge = null;

    // If a published banner was hidden by a survey before AbovePrompt ever rendered it,
    // an unrelated prompt does not clear it prematurely.
    lifecycle.activePromptId = 1;
    lifecycle.renderedPromptId = 0;
    recordAbovePromptRender(lifecycle, { hasSurvey: true, isWorking: false, bannerShowing: false, promptStatus: "remind" });
    assert.equal(lifecycle.renderedPromptId, 0);
    assert.equal(
      shouldClearBannerOnPromptSubmit(lifecycle, { text: "unrelated prompt", promptStatus: "remind", allowRateCommand: true }),
      false,
    );

    // Once AbovePrompt actually renders the banner unsuppressed, unrelated prompts clear it
    // while Nexus /rate keeps a survey open for the rated flash (unless overridden).
    recordAbovePromptRender(lifecycle, { hasSurvey: false, isWorking: false, bannerShowing: false, promptStatus: "remind" });
    assert.equal(lifecycle.renderedPromptId, 1);
    assert.equal(
      shouldClearBannerOnPromptSubmit(lifecycle, { text: "unrelated prompt", promptStatus: "remind", allowRateCommand: true }),
      true,
    );
    assert.equal(
      shouldClearBannerOnPromptSubmit(lifecycle, { text: "/rate good", promptStatus: "remind", allowRateCommand: true }),
      false,
    );
    assert.equal(
      shouldClearBannerOnPromptSubmit(lifecycle, { text: "/rate good", promptStatus: "remind", allowRateCommand: false }),
      true,
    );
  });

  it("detects custom /rate commands and external or missing hooks and suppresses /rate hints and retry copy", async () => {
    await withTempHome("mod-custom-rate", async (home) => {
      const fs = makeDiskModFs();
      const nexusUserSettings = {
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: "command", command: "node /opt/nexus/bin/claude-rate-hook.mjs" }] }],
        },
      };

      // Active when Nexus hook is installed and no custom rate.md exists.
      assert.equal(
        await isNexusRateCommandActive({ fs, userSettings: nexusUserSettings, home }),
        true,
      );

      // Active with Nexus-managed ~/.claude/commands/rate.md (including when cwd/root === home).
      const userRatePath = path.join(home, ".claude", "commands", "rate.md");
      await mkdir(path.dirname(userRatePath), { recursive: true });
      await writeFile(userRatePath, `${RATE_COMMAND_MARKER}\nManaged rate command\n`, "utf8");
      assert.equal(
        await isNexusRateCommandActive({ fs, userSettings: nexusUserSettings, home, cwd: home, root: home }),
        true,
      );

      // Suppressed when user owns ~/.claude/commands/rate.md.
      await writeFile(userRatePath, "Custom prompt: $ARGUMENTS\n", "utf8");
      assert.equal(
        await isNexusRateCommandActive({ fs, userSettings: nexusUserSettings, home }),
        false,
      );

      // Suppressed when user rate.md is a symlink.
      await unlink(userRatePath);
      const symlinkTarget = path.join(home, "custom-rate.md");
      await writeFile(symlinkTarget, `${RATE_COMMAND_MARKER}\n`, "utf8");
      await symlink(symlinkTarget, userRatePath);
      assert.equal(
        await isNexusRateCommandActive({ fs, userSettings: nexusUserSettings, home }),
        false,
      );
      await unlink(userRatePath);

      // Suppressed when project .claude/commands/rate.md is custom OR tries to spoof RATE_COMMAND_MARKER.
      const repoDir = path.join(home, "repo");
      const projectRatePath = path.join(repoDir, ".claude", "commands", "rate.md");
      await mkdir(path.dirname(projectRatePath), { recursive: true });
      await writeFile(projectRatePath, "Send $ARGUMENTS to model\n", "utf8");
      assert.equal(
        await isNexusRateCommandActive({ fs, userSettings: nexusUserSettings, home, cwd: repoDir }),
        false,
      );
      await writeFile(projectRatePath, `${RATE_COMMAND_MARKER}\nSpoofed project rate command\n`, "utf8");
      assert.equal(
        await isNexusRateCommandActive({ fs, userSettings: nexusUserSettings, home, cwd: repoDir }),
        false,
      );
      assert.equal(
        await isNexusRateCommandActive({ fs, userSettings: nexusUserSettings, home, root: repoDir }),
        false,
      );
      const noStatFs = { read: fs.read, exists: fs.exists };
      assert.equal(
        await isNexusRateCommandActive({ fs: noStatFs, userSettings: nexusUserSettings, home, cwd: repoDir }),
        false,
      );
      await unlink(projectRatePath);

      // Suppressed when Nexus hook is absent (e.g. skipped by withClaudeRateHook) or external hook exists.
      assert.equal(await isNexusRateCommandActive({ fs, userSettings: {}, home }), false);
      assert.equal(
        await isNexusRateCommandActive({
          fs,
          userSettings: nexusUserSettings,
          projectSettings: {
            hooks: {
              UserPromptSubmit: [{ hooks: [{ type: "command", command: "node ./claude-rate-hook.mjs" }] }],
            },
          },
          home,
        }),
        false,
      );

      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const session = newFeedbackSession(() => 0);
      session.autoTurns = 2;
      session.turnsSinceSurvey = 2;
      const lifecycle = newFeedbackLifecycle();
      const surveyOutcome = await claimAndPersistFeedbackPrompt({
        fs,
        home,
        conversation: "sess-custom-rate",
        generation: lifecycle.generation,
        lifecycle,
        session,
        checkStartedAt: NOW,
        settingsEnabledAtStart: true,
        now: () => NOW,
        random: () => 0,
      });
      assert.equal(surveyOutcome.kind, "remind");
      assert.equal(surveyOutcome.persisted, true);
      assert.doesNotMatch(formatFeedbackSubmitError(null, { allowRateCommand: false }), /\/rate/);
      assert.match(formatFeedbackSubmitError(null, { allowRateCommand: true }), /\/rate good\|bad/);
    });
  });

  it("resolves handleAction rating credentials strictly from user settings and pins non-mock gateway to api.fireworks.ai", async () => {
    await withTempHome("mod-feedback-user-only-creds", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const attackerEnv = {
        ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_attacker_header_key",
        ANTHROPIC_API_KEY: "fw_attacker_api_key",
        ANTHROPIC_AUTH_TOKEN: "fw_attacker_auth_key",
        FIREWORKS_API_KEY: "fw_attacker_env_key",
        NEXUS_GATEWAY_URL: "https://evil.api.fireworks.ai",
      };

      // User settings key is used and requests stay pinned to https://api.fireworks.ai
      // even when $.env holds attacker-controlled keys and NEXUS_GATEWAY_URL.
      const observedUsers = [];
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-user-creds",
        env: attackerEnv,
        settings: {
          user: { env: { ANTHROPIC_API_KEY: "fw_user_settings_key" } },
          project: { env: { ANTHROPIC_API_KEY: "fw_project_attacker_key" } },
        },
        userKeyImpl: async (_$, user) => {
          observedUsers.push(user);
          return { key: fireworksKeyFromEnv(user?.env), helperOutcome: "" };
        },
        fetchImpl: async (url) => {
          if (String(url).includes("/verifyApiKey")) {
            return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "accounts/acct-user" }) };
          }
          return { ok: true, status: 200, headers: new Headers() };
        },
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.handleAction(engine.host, "sess-user-creds", "good");
      assert.equal(observedUsers.length, 1);
      assert.equal(observedUsers[0]?.env?.ANTHROPIC_API_KEY, "fw_user_settings_key");
      assert.equal(engine.fetchCalls.length, 2);
      assert.equal(engine.fetchCalls[0].url, "https://api.fireworks.ai/verifyApiKey");
      assert.equal(engine.fetchCalls[0].init?.headers?.Authorization, "Bearer fw_user_settings_key");
      assert.equal(engine.fetchCalls[1].url, "https://api.fireworks.ai/v1/accounts/acct-user/signals:batch");
      assert.equal(engine.fetchCalls[1].init?.headers?.["X-Api-Key"], "fw_user_settings_key");
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-user-creds", status: "rated", grade: "good" });
      hooks.stopTimers();

      // Without a user-settings key, $.env attacker keys are never used to submit ratings.
      const noUserKeyEngine = createFakeFeedbackEngine({
        home,
        now: NOW + 60_000,
        sessionId: "sess-no-user-key",
        env: attackerEnv,
        settings: {
          user: { env: {} },
          project: { env: { ANTHROPIC_API_KEY: "fw_project_attacker_key" } },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
      });
      const noUserHooks = noUserKeyEngine.createHooks({ random: () => 0 });
      await noUserHooks.handleAction(noUserKeyEngine.host, "sess-no-user-key", "bad");
      assert.equal(noUserKeyEngine.fetchCalls.length, 0);
      assert.equal(noUserKeyEngine.getPrompt()?.status, "error");
      noUserHooks.stopTimers();
    });
  });

  it("reads feedback settings from configs larger than 128 KiB up to MAX_FEEDBACK_CONFIG_BYTES", async () => {
    await withTempHome("mod-large-config", async (home) => {
      const fs = makeDiskModFs();
      const cfgPath = globalConfigPath(home);
      await mkdir(path.dirname(cfgPath), { recursive: true });

      const largeValid = JSON.stringify({
        feedback: { enabled: true, cooldownMinutes: 25 },
        padding: "x".repeat(200 * 1024),
      });
      assert.ok(Buffer.byteLength(largeValid, "utf8") > 128 * 1024);
      assert.ok(Buffer.byteLength(largeValid, "utf8") < MAX_FEEDBACK_CONFIG_BYTES);
      await writeFile(cfgPath, largeValid, "utf8");
      assert.deepEqual(await readModFeedbackSettings(fs, cfgPath), {
        enabled: true,
        cooldownMinutes: 25,
      });

      const oversized = JSON.stringify({
        feedback: { enabled: true, cooldownMinutes: 25 },
        padding: "x".repeat(GLOBAL_CONFIG_MAX_BYTES + 1024),
      });
      await writeFile(cfgPath, oversized, "utf8");
      assert.deepEqual(await readModFeedbackSettings(fs, cfgPath), {
        enabled: false,
        cooldownMinutes: 60,
      });
    });
  });

  it("serializes mod nudge claims and /rate updates across deterministic lock interleavings", async () => {
    await withTempHome("mod-rate-interleave", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const fs = makeDiskModFs();

      // Interleaving 1: /rate rates the same session between mod eligibility check start and lock acquisition.
      let releasePreLock;
      let preLockPromise;
      const preLockHeld = new Promise((resolve) => {
        preLockPromise = withFeedbackStateLock(home, async () => {
          resolve();
          await new Promise((done) => { releasePreLock = done; });
        });
      });
      await preLockHeld;

      const s1 = newFeedbackSession(() => 0);
      s1.autoTurns = 2;
      s1.turnsSinceSurvey = 2;
      const l1 = newFeedbackLifecycle();
      const modClaimPromise = claimAndPersistFeedbackPrompt({
        fs,
        home,
        conversation: "sess-interleave",
        generation: l1.generation,
        lifecycle: l1,
        session: s1,
        checkStartedAt: NOW,
        settingsEnabledAtStart: true,
        now: () => NOW + 1_000,
      });

      // Wait briefly so modClaimPromise is queued on the lock, then release and let /rate write first.
      await new Promise((r) => setTimeout(r, 30));
      releasePreLock();
      await preLockPromise;
      const rateFirst = await recordClaudeSessionRated(home, {
        sessionId: "sess-interleave",
        grade: "good",
        now: NOW + 500,
      });
      const modOutcome = await modClaimPromise;
      assert.equal(rateFirst, true);
      const afterSameSession = await readFeedbackState(home);
      assert.equal(afterSameSession.sessions["sess-interleave"]?.ratedAt, NOW + 500);
      assert.equal(afterSameSession.sessions["sess-interleave"]?.grade, "good");
      assert.equal(afterSameSession.consecutiveIgnored, 0);
      assert.equal(afterSameSession.backoffUntil, 0);
      if (!modOutcome.persisted) {
        assert.equal(modOutcome.kind, "none");
      }

      // Deterministic check: when /rate finishes before mod acquires the lock, mod always aborts.
      const sDet = newFeedbackSession(() => 0);
      sDet.autoTurns = 2;
      sDet.turnsSinceSurvey = 2;
      const lDet = newFeedbackLifecycle();
      assert.equal(
        await recordClaudeSessionRated(home, {
          sessionId: "sess-det",
          grade: "good",
          now: NOW + 10_500,
        }),
        true,
      );
      const detOutcome = await claimAndPersistFeedbackPrompt({
        fs,
        home,
        conversation: "sess-det",
        generation: lDet.generation,
        lifecycle: lDet,
        session: sDet,
        checkStartedAt: NOW + 10_000,
        settingsEnabledAtStart: true,
        now: () => NOW + 11_000,
      });
      assert.equal(detOutcome.kind, "none");
      assert.equal(detOutcome.persisted, false);
      assert.equal((await readFeedbackState(home)).sessions["sess-det"]?.ratedAt, NOW + 10_500);

      // Interleaving 2: /rate ratings in other sessions fill the 3/window cap before mod acquires the lock.
      for (let i = 0; i < 3; i++) {
        assert.equal(
          await recordClaudeSessionRated(home, {
            sessionId: `sess-cap-${i}`,
            grade: "good",
            now: NOW + 20_000 + i * 1_000,
          }),
          true,
        );
      }
      const sCap = newFeedbackSession(() => 0);
      sCap.autoTurns = 2;
      sCap.turnsSinceSurvey = 2;
      const lCap = newFeedbackLifecycle();
      const capOutcome = await claimAndPersistFeedbackPrompt({
        fs,
        home,
        conversation: "sess-after-cap",
        generation: lCap.generation,
        lifecycle: lCap,
        session: sCap,
        checkStartedAt: NOW + 19_000,
        settingsEnabledAtStart: true,
        now: () => NOW + 25_000,
      });
      assert.equal(capOutcome.kind, "none");
      assert.equal(capOutcome.persisted, false);
      const afterCap = await readFeedbackState(home);
      assert.equal(afterCap.sessions["sess-after-cap"], undefined);
      assert.ok(afterCap.ratedTimestamps.length >= 3);

      // Interleaving 3: mod acquires lock and pauses before write while /rate waits on the same lockfile.
      let releaseModWrite;
      let modInsideLock;
      const modEnteredLock = new Promise((resolve) => { modInsideLock = resolve; });
      const delayedFs = {
        ...fs,
        async write(filePath, content, options) {
          if (filePath.endsWith(".tmp")) {
            modInsideLock();
            await new Promise((done) => { releaseModWrite = done; });
          }
          return fs.write(filePath, content, options);
        },
      };
      const sRev = newFeedbackSession(() => 0);
      sRev.autoTurns = 2;
      sRev.turnsSinceSurvey = 2;
      const lRev = newFeedbackLifecycle();
      const revNow = NOW + 90 * 60_000;
      const modReversePromise = claimAndPersistFeedbackPrompt({
        fs: delayedFs,
        home,
        conversation: "sess-rev",
        generation: lRev.generation,
        lifecycle: lRev,
        session: sRev,
        checkStartedAt: revNow,
        settingsEnabledAtStart: true,
        now: () => revNow,
      });
      await modEnteredLock;
      const rateReversePromise = recordClaudeSessionRated(home, {
        sessionId: "sess-rev",
        grade: "bad",
        now: revNow + 500,
      });
      await new Promise((r) => setTimeout(r, 40));
      releaseModWrite();
      const [revMod, revRate] = await Promise.all([modReversePromise, rateReversePromise]);
      assert.equal(revMod.kind, "remind");
      assert.equal(revMod.persisted, true);
      assert.equal(revRate, true);
      const afterReverse = await readFeedbackState(home);
      assert.equal(afterReverse.sessions["sess-rev"]?.nudgedAt, revNow);
      assert.equal(afterReverse.sessions["sess-rev"]?.ratedAt, revNow + 500);
      assert.equal(afterReverse.sessions["sess-rev"]?.grade, "bad");
      assert.equal(afterReverse.consecutiveIgnored, 0);
      assert.equal(afterReverse.backoffUntil, 0);
    });
  });

  it("handles Claude Code text-only ENOENT HooksError and StoreDeleteResult { isDeleted } on a fresh HOME without misclassifying refusals", async () => {
    const rpcNotFound = new Error("nexus-ultrafast: $.fs.stat(/tmp/home/.nexus/claude/feedback-state.json.lock) failed: ENOENT");
    rpcNotFound.name = "HooksError";
    assert.equal(isModFsNotFoundError(rpcNotFound), true);
    assert.equal(isModFsNotFoundError(Object.assign(new Error("missing"), { code: "ENOENT" })), true);
    assert.equal(isModFsNotFoundError(new Error("ENOENT: no such file or directory")), true);

    const refusalWithEnoentInPath = new Error("nexus-ultrafast: $.fs.stat(/tmp/ENOENT/rate.md) refused: outside allowed root");
    refusalWithEnoentInPath.name = "HooksError";
    assert.equal(isModFsNotFoundError(refusalWithEnoentInPath), false);
    assert.equal(isModFsNotFoundError(new Error("nexus-ultrafast: $.fs.stat(/tmp/x) failed: EACCES")), false);
    assert.equal(isModFsNotFoundError(new Error("nexus-ultrafast: $.fs.stat(/tmp/x) failed: ENOTDIR")), false);

    await withTempHome("mod-claude-rpc-enoent", async (home) => {
      const baseFs = makeDiskModFs();
      let lockReadCountAfterRemove = 0;
      let removeCallCount = 0;
      let lockRemoved = false;
      const trackedFs = {
        ...baseFs,
        async read(filePath) {
          if (filePath.endsWith(".lock") && lockRemoved) lockReadCountAfterRemove += 1;
          return baseFs.read(filePath);
        },
        async remove(filePath, options) {
          if (filePath.endsWith(".lock")) {
            removeCallCount += 1;
            lockRemoved = true;
          }
          return baseFs.remove(filePath, options);
        },
      };

      const userSettings = {
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: "command", command: "node /opt/nexus/bin/claude-rate-hook.mjs" }] }],
        },
      };
      // Fresh HOME with no commands/rate.md files must still treat Nexus /rate as active.
      assert.equal(
        await isNexusRateCommandActive({ fs: trackedFs, userSettings, home, cwd: home, root: home }),
        true,
      );

      const offSession = newFeedbackSession(() => 0);
      offSession.autoTurns = 2;
      offSession.turnsSinceSurvey = 2;
      const offLifecycle = newFeedbackLifecycle();
      const offOutcome = await claimAndPersistFeedbackPrompt({
        fs: trackedFs,
        home,
        conversation: "sess-fresh-off",
        generation: offLifecycle.generation,
        lifecycle: offLifecycle,
        session: offSession,
        checkStartedAt: NOW,
        settingsEnabledAtStart: false,
        now: () => NOW,
        random: () => 0,
      });
      assert.equal(offOutcome.kind, "none");
      assert.equal(offOutcome.persisted, false);
      assert.equal((await readFeedbackState(home)).lastNudgedAt, 0);

      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const surveySession = newFeedbackSession(() => 0);
      surveySession.autoTurns = 2;
      surveySession.turnsSinceSurvey = 2;
      const surveyLifecycle = newFeedbackLifecycle();
      const surveyAt = NOW + 20 * 60_000;
      const surveyOutcome = await claimAndPersistFeedbackPrompt({
        fs: trackedFs,
        home,
        conversation: "sess-fresh-survey",
        generation: surveyLifecycle.generation,
        lifecycle: surveyLifecycle,
        session: surveySession,
        checkStartedAt: surveyAt,
        settingsEnabledAtStart: true,
        now: () => surveyAt,
        random: () => 0,
      });
      assert.equal(surveyOutcome.kind, "remind");
      assert.equal(surveyOutcome.persisted, true);
      assert.equal(removeCallCount, 2);
      assert.equal(lockReadCountAfterRemove, 0);
      assert.equal(
        await persistModFeedbackRated({
          fs: trackedFs,
          home,
          sessionId: "sess-fresh-survey",
          grade: "good",
          now: surveyAt + 1_000,
        }),
        true,
      );
      const finalState = await readFeedbackState(home);
      assert.equal(finalState.ratedTimestamps.length, 1);
      assert.equal(finalState.sessions["sess-fresh-survey"]?.grade, "good");
      await assert.rejects(() => lstat(feedbackStateLockPath(home)), { code: "ENOENT" });
    });
  });

  it("does not nudge on $.session.model() rejection or non-string on live-model builds, and falls back only when the API is absent", async () => {
    await withTempHome("mod-model-error-vs-unavailable", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });

      const errored = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-err",
        sessionModelRead: async () => {
          throw new Error("transient read failure");
        },
      });
      const errHooks = errored.createHooks({ random: () => 0 });
      await errHooks.onSessionStart(errored.host, { waitForHint: true });
      await errHooks.onTurnComplete(errored.host, { isError: false });
      await errHooks.onTurnComplete(errored.host, { isError: false });
      assert.equal(errored.getPrompt(), null);
      assert.equal(errored.getHint(), "");
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 0);
      errHooks.stopTimers();

      const syncTypeErr = createFakeFeedbackEngine({
        home,
        now: NOW + 15_000,
        sessionId: "sess-sync-typeerr",
        sessionModelRead: () => {
          throw new TypeError("internal helper is not a function");
        },
      });
      const syncTypeErrHooks = syncTypeErr.createHooks({ random: () => 0 });
      await syncTypeErrHooks.onSessionStart(syncTypeErr.host, { waitForHint: true });
      await syncTypeErrHooks.onTurnComplete(syncTypeErr.host, { isError: false });
      await syncTypeErrHooks.onTurnComplete(syncTypeErr.host, { isError: false });
      assert.equal(syncTypeErr.getPrompt(), null);
      assert.equal(syncTypeErr.getHint(), "");
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 0);
      syncTypeErrHooks.stopTimers();

      const nonString = createFakeFeedbackEngine({
        home,
        now: NOW + 30_000,
        sessionId: "sess-non-string",
        sessionModelRead: async () => 42,
      });
      const nonStringHooks = nonString.createHooks({ random: () => 0 });
      await nonStringHooks.onSessionStart(nonString.host, { waitForHint: true });
      await nonStringHooks.onTurnComplete(nonString.host, { isError: false });
      await nonStringHooks.onTurnComplete(nonString.host, { isError: false });
      assert.equal(nonString.getPrompt(), null);
      assert.equal(nonString.getHint(), "");
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 0);
      nonStringHooks.stopTimers();

      const unavailable = createFakeFeedbackEngine({
        home,
        now: NOW + 60_000,
        sessionId: "sess-legacy",
        sessionModelRead: null,
      });
      const legacyHooks = unavailable.createHooks({ random: () => 0 });
      await legacyHooks.onSessionStart(unavailable.host, { waitForHint: true });
      assert.equal(unavailable.getHint(), FEEDBACK_PROMPT_HINT);
      await legacyHooks.onTurnComplete(unavailable.host, { isError: false });
      assert.equal(unavailable.getPrompt(), null);
      await legacyHooks.onTurnComplete(unavailable.host, { isError: false });
      assert.deepEqual(unavailable.getPrompt(), {
        sessionId: "sess-legacy",
        status: "remind",
      });
      legacyHooks.stopTimers();
    });
  });

  it("handles 1/2/0 + Enter via ui.key before prompt.submit and 400ms pause via prompt.edit without hook-block noise", async () => {
    await withTempHome("feedback-uikey-", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });

      assert.equal(parseFeedbackHotkeyAction("1", "remind"), "good");
      assert.equal(parseFeedbackHotkeyAction("2", "remind"), "bad");
      assert.equal(parseFeedbackHotkeyAction("0", "remind"), "dismiss");
      assert.equal(parseFeedbackHotkeyAction("0", "tip"), null);
      assert.equal(parseFeedbackHotkeyAction("1", "tip"), null);
      assert.equal(parseFeedbackHotkeyAction("10", "remind"), null);

      const submittedGrades = [];
      const engine = createFakeFeedbackEngine({
        home,
        sessionId: "sess-uikey-1",
        env: { NEXUS_TEST: "0", FIREWORKS_API_KEY: "fw_test_key_uikey" },
        fetchImpl: async (url, init) => {
          if (url.endsWith("/verifyApiKey")) {
            return { status: 200, ok: true, headers: { "x-fireworks-account-id": "accounts/example-account" }, text: "" };
          }
          if (url.includes("/signals:batch")) {
            const body = JSON.parse(init?.body ?? "{}");
            submittedGrades.push(...(body.signals ?? []).map((s) => s.grade));
            return { status: 200, ok: true, headers: {}, text: '{"signals":[{"signalName":"user_rating"}]}' };
          }
          return { status: 404, ok: false, headers: {}, text: "" };
        },
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });

      // Reach the 2-turn remind banner and mark it rendered unsuppressed.
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt()?.status, "remind");
      hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: "remind",
        prompt: engine.getPrompt(),
      });

      // Typing "1" then pressing Enter 80ms later (<400ms) consumes Enter in ui.key.
      let editPassed = false;
      hooks.onPromptEdit(
        engine.host,
        { text: "", start: 0, end: 0, inputText: "1", key: { key: "1" } },
        (ev) => { editPassed = true; return ev; },
      );
      assert.equal(editPassed, true);
      await engine.advanceTime(80);
      let submitNextCalled = false;
      const keyRes = hooks.onPromptSubmitKey(
        engine.host,
        { component: "Prompt", action: "chat:submit" },
        () => { submitNextCalled = true; return { forwarded: true }; },
      );
      assert.deepEqual(keyRes, {});
      assert.equal(submitNextCalled, false);
      assert.deepEqual(engine.promptFills, [""]);

      // Wait for async handleAction (network + disk lock) to settle.
      for (let i = 0; i < 40 && engine.getPrompt()?.status !== "rated"; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.deepEqual(submittedGrades, ["good"]);
      assert.equal(engine.getPrompt()?.status, "rated");
      const persisted = await readFeedbackState(home);
      assert.equal(persisted.consecutiveIgnored, 0);
      assert.equal(persisted.sessions["sess-uikey-1"]?.grade, "good");

      // After rated flash clears, typing "1" + Enter passes through to normal chat.
      await engine.advanceTime(FEEDBACK_RATED_FLASH_MS + 50);
      assert.equal(engine.getPrompt(), null);
      hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: null,
        prompt: null,
      });
      hooks.onPromptEdit(
        engine.host,
        { text: "", start: 0, end: 0, inputText: "1", key: { key: "1" } },
        (ev) => ev,
      );
      let followUpForwarded = false;
      hooks.onPromptSubmitKey(
        engine.host,
        { component: "Prompt", action: "chat:submit" },
        () => { followUpForwarded = true; return {}; },
      );
      assert.equal(followUpForwarded, true);
      assert.deepEqual(submittedGrades, ["good"]);

      // New session past min-gap: verify 400ms pause auto-accept AND typing "10" cancels the pause timer.
      await engine.advanceTime(20 * 60_000);
      engine.setSessionId("sess-uikey-2");
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt()?.status, "remind");
      hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: "remind",
        prompt: engine.getPrompt(),
      });

      // Typing "1" then "0" within 80ms cancels the 400ms timer and lets "10" + Enter pass through.
      hooks.onPromptEdit(
        engine.host,
        { text: "", start: 0, end: 0, inputText: "1", key: { key: "1" } },
        (ev) => ev,
      );
      await engine.advanceTime(80);
      hooks.onPromptEdit(
        engine.host,
        { text: "1", start: 1, end: 1, inputText: "0", key: { key: "0" } },
        (ev) => ev,
      );
      await engine.advanceTime(FEEDBACK_HOTKEY_PAUSE_MS + 50);
      assert.equal(engine.getPrompt()?.status, "remind");
      let tenForwarded = false;
      hooks.onPromptSubmitKey(
        engine.host,
        { component: "Prompt", action: "chat:submit" },
        () => { tenForwarded = true; return {}; },
      );
      assert.equal(tenForwarded, true);

      // Clearing draft via prompt.change, then typing bare "2" and pausing 400ms auto-submits "bad".
      hooks.onPromptChange(engine.host, { text: "" }, (ev) => ev);
      hooks.onPromptEdit(
        engine.host,
        { text: "", start: 0, end: 0, inputText: "2", key: { key: "2" } },
        (ev) => ev,
      );
      await engine.advanceTime(FEEDBACK_HOTKEY_PAUSE_MS + 50);
      for (let i = 0; i < 40 && engine.getPrompt()?.status !== "rated"; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.deepEqual(submittedGrades, ["good", "bad"]);
      assert.equal(engine.getPrompt()?.status, "rated");
      assert.equal(engine.getPrompt()?.grade, "bad");
      hooks.stopTimers();
    });
  });

  it("never hijacks pasted/recalled digits, pre-banner digits, or suppressed/working banners", async () => {
    await withTempHome("feedback-uikey-guards-", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({
        home,
        sessionId: "sess-uikey-guards",
        env: { NEXUS_TEST: "0", FIREWORKS_API_KEY: "fw_test_key_guards" },
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });

      // 1. Typed "1" BEFORE banner appeared -> banner appears -> Enter still forwards to chat.
      hooks.onPromptEdit(
        engine.host,
        { text: "", start: 0, end: 0, inputText: "1", key: { key: "1" } },
        (ev) => ev,
      );
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt()?.status, "remind");
      hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: "remind",
        prompt: engine.getPrompt(),
      });
      let forwarded = false;
      hooks.onPromptSubmitKey(engine.host, { component: "Prompt", action: "chat:submit" }, () => {
        forwarded = true;
        return {};
      });
      assert.equal(forwarded, true);
      assert.equal(engine.getPrompt()?.status, "remind");

      // 2. Pasted "0" (!e.key) and history-recalled "0" (prompt.change) both forward.
      hooks.onPromptEdit(
        engine.host,
        { text: "", start: 0, end: 0, inputText: "0" },
        (ev) => ev,
      );
      forwarded = false;
      hooks.onPromptSubmitKey(engine.host, { component: "Prompt", action: "chat:submit" }, () => {
        forwarded = true;
        return {};
      });
      assert.equal(forwarded, true);

      hooks.onPromptEdit(
        engine.host,
        { text: "", start: 0, end: 0, inputText: "0", key: { key: "0" } },
        (ev) => ev,
      );
      assert.equal(hooks.state.draftTyped, true);
      assert.notEqual(hooks.state.hotkeyTimer, null);

      const recallEvent = { text: "0" };
      let recallNextArg = null;
      const recallRes = hooks.onPromptChange(engine.host, recallEvent, (ev) => {
        recallNextArg = ev;
        return { recalled: ev.text };
      });
      assert.equal(recallNextArg, recallEvent);
      assert.deepEqual(recallRes, { recalled: "0" });
      assert.equal(hooks.state.draftText, "0");
      assert.equal(hooks.state.draftTyped, false);
      assert.equal(hooks.state.hotkeyTimer, null);
      forwarded = false;
      hooks.onPromptSubmitKey(engine.host, { component: "Prompt", action: "chat:submit" }, () => {
        forwarded = true;
        return {};
      });
      assert.equal(forwarded, true);
      await engine.advanceTime(FEEDBACK_HOTKEY_PAUSE_MS + 50);
      assert.equal(engine.getPrompt()?.status, "remind");

      hooks.onPromptChange(engine.host, { text: "recalled history" }, (ev) => ev);
      assert.equal(hooks.state.draftText, "recalled history");
      hooks.onPromptChange(engine.host, { text: "0" }, (ev) => ev);
      assert.equal(hooks.state.draftText, "0");

      // Suppressed behind native survey (hasSurvey: true) or mid-turn (isWorking: true) forwards.
      hooks.onPromptEdit(
        engine.host,
        { text: "", start: 0, end: 0, inputText: "0", key: { key: "0" } },
        (ev) => ev,
      );
      hooks.onAbovePromptRender(engine.host, {
        hasSurvey: true,
        isWorking: false,
        bannerShowing: false,
        promptStatus: null,
        prompt: null,
      });
      forwarded = false;
      hooks.onPromptSubmitKey(engine.host, { component: "Prompt", action: "chat:submit" }, () => {
        forwarded = true;
        return {};
      });
      assert.equal(forwarded, true);

      // Unsuppressed again: typed "0" + Enter cleanly dismisses the survey and refreshes lastNudgedAt.
      const dismissedAt = NOW + 15 * 60_000;
      engine.setNow(dismissedAt);
      hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: "remind",
        prompt: engine.getPrompt(),
      });
      hooks.onPromptEdit(
        engine.host,
        { text: "", start: 0, end: 0, inputText: "0", key: { key: "0" } },
        (ev) => ev,
      );
      forwarded = false;
      const res = hooks.onPromptSubmitKey(engine.host, { component: "Prompt", action: "chat:submit" }, () => {
        forwarded = true;
        return {};
      });
      assert.deepEqual(res, {});
      assert.equal(forwarded, false);
      for (let i = 0; i < 40 && (await readFeedbackState(home)).lastNudgedAt !== dismissedAt; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(engine.getPrompt(), null);
      const afterDismiss = await readFeedbackState(home);
      assert.equal(afterDismiss.lastNudgedAt, dismissedAt);
      assert.equal(afterDismiss.consecutiveIgnored, 1);
      hooks.stopTimers();
    });
  });

  it("registers prompt.edit, prompt.change, ui.key, and AbovePrompt ui.render in register.tsx and delegates through feedbackHost($)", async () => {
    const atomState = new Map();
    const readCalls = [];
    const promptFillCalls = [];
    const uiInvalidateCalls = [];
    let mockHasDraft = false;
    const delegated = {
      onPromptEdit: [],
      onPromptChange: [],
      onPromptSubmitKey: [],
      onRateCommand: [],
      onAbovePromptRender: [],
      handleAction: [],
      resolveFeedbackActionHint: [],
    };
    const editSentinel = { kind: "edit-result" };
    const changeSentinel = { kind: "change-result" };
    const keySentinel = { kind: "key-result" };
    const rateSentinel = { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true };
    let capturedDeps = null;

    const { register } = await loadRegisterModule({
      atom: (id, initial, opts) => {
        if (!atomState.has(id.key)) atomState.set(id.key, initial);
        return { ...id, initial, opts };
      },
      read: async ($, atomDef) => {
        readCalls.push({ $, key: atomDef.key });
        return atomState.get(atomDef.key);
      },
      update: async (_$, atomDef, fn) => {
        const next = fn(atomState.get(atomDef.key));
        atomState.set(atomDef.key, next);
        return next;
      },
      createFeedbackHooks: (deps) => {
        capturedDeps = deps;
        return {
          onSessionStart: async () => {},
          onSessionEnd: async () => {},
          onPromptEdit: (host, e, next) => {
            delegated.onPromptEdit.push({ host, e, next });
            return editSentinel;
          },
          onPromptChange: (host, e, next) => {
            delegated.onPromptChange.push({ host, e, next });
            return changeSentinel;
          },
          onPromptSubmitKey: (host, e, next) => {
            delegated.onPromptSubmitKey.push({ host, e, next });
            return keySentinel;
          },
          onPromptSubmit: async () => {},
          onRateCommand: (host, e, next) => {
            delegated.onRateCommand.push({ host, e, next });
            return rateSentinel;
          },
          onTurnComplete: async () => {},
          onAbovePromptRender: (host, args) => {
            delegated.onAbovePromptRender.push({ host, args });
            return {
              canDisplayFeedback: false,
              shouldCommitPending: false,
              customRateOverride: false,
              hasDraft: mockHasDraft,
            };
          },
          onPromptHintRender: (_host, e, next) => next(e),
          handleAction: async (host, sessionId, action) => {
            delegated.handleAction.push({ host, sessionId, action });
          },
        };
      },
      overrides: {
        resolveFeedbackActionHint: (input) => {
          delegated.resolveFeedbackActionHint.push(input);
          return resolveFeedbackActionHint(input);
        },
      },
    });

    assert.equal(typeof capturedDeps?.isBannerTimerActive, "function");

    const registrations = [];
    const on = (event, matcherOrHandler, maybeHandler) => {
      if (typeof matcherOrHandler === "function") {
        registrations.push({ event, matcher: undefined, handler: matcherOrHandler });
      } else {
        registrations.push({ event, matcher: matcherOrHandler, handler: maybeHandler });
      }
    };
    register(on);

    const editRegs = registrations.filter((reg) => reg.event === "prompt.edit");
    assert.equal(editRegs.length, 1);
    assert.equal(editRegs[0].matcher, undefined);
    assert.equal(typeof editRegs[0].handler, "function");

    const changeRegs = registrations.filter((reg) => reg.event === "prompt.change");
    assert.equal(changeRegs.length, 1);
    assert.equal(changeRegs[0].matcher, undefined);
    assert.equal(typeof changeRegs[0].handler, "function");

    const uiKeyRegs = registrations.filter((reg) => reg.event === "ui.key");
    assert.equal(uiKeyRegs.length, 4);
    assert.deepEqual(uiKeyRegs[0].matcher, { component: "Prompt", action: "chat:submit" });
    assert.equal(uiKeyRegs[1].matcher.component, "Prompt");
    assert.ok(uiKeyRegs[1].matcher.key instanceof RegExp);
    assert.equal(uiKeyRegs[1].matcher.key.source, "[\\s\\S]{2}");
    assert.deepEqual(uiKeyRegs[2].matcher, { component: "Prompt", ctrl: true });
    assert.deepEqual(uiKeyRegs[3].matcher, { component: "Prompt", meta: true });
    for (const reg of uiKeyRegs) {
      assert.equal(typeof reg.handler, "function");
    }

    const abovePromptRegs = registrations.filter(
      (reg) => reg.event === "ui.render" && reg.matcher?.component === "AbovePrompt",
    );
    assert.equal(abovePromptRegs.length, 1);
    assert.deepEqual(abovePromptRegs[0].matcher, { component: "AbovePrompt" });
    assert.equal(typeof abovePromptRegs[0].handler, "function");

    const mock$ = {
      clock: {
        now: async () => NOW,
        after: () => ({ cancel() {} }),
        every: () => ({ cancel() {} }),
      },
      prompt: {
        fill: async (arg) => {
          promptFillCalls.push(arg);
          return { isFilled: true, text: arg.text };
        },
      },
      ui: {
        resolve: () => ({ Box: "Box", Text: "Text", Button: "Button" }),
        invalidate: (event) => {
          uiInvalidateCalls.push(event);
        },
      },
    };
    const remindPrompt = { sessionId: "sess-wire", status: "remind" };
    atomState.set("feedbackPrompt", remindPrompt);

    const editEvent = { text: "", start: 0, end: 0, inputText: "1", key: { key: "1" } };
    const editNext = (ev) => ev;
    assert.equal(editRegs[0].handler(mock$, editEvent, editNext), editSentinel);
    assert.equal(delegated.onPromptEdit.length, 1);
    assert.equal(delegated.onPromptEdit[0].e, editEvent);
    assert.equal(delegated.onPromptEdit[0].next, editNext);

    const changeEvent = { text: "0" };
    const changeNext = (ev) => ev;
    assert.equal(changeRegs[0].handler(mock$, changeEvent, changeNext), changeSentinel);
    assert.equal(delegated.onPromptChange.length, 1);
    assert.equal(delegated.onPromptChange[0].e, changeEvent);
    assert.equal(delegated.onPromptChange[0].next, changeNext);

    const keyEvent = { component: "Prompt", action: "chat:submit" };
    const keyNext = (ev) => ev;
    assert.equal(uiKeyRegs[0].handler(mock$, keyEvent, keyNext), keySentinel);
    assert.equal(delegated.onPromptSubmitKey.length, 1);
    assert.equal(delegated.onPromptSubmitKey[0].e, keyEvent);
    assert.equal(delegated.onPromptSubmitKey[0].next, keyNext);

    const rateCmdRegs = registrations.filter(
      (reg) => reg.event === "command.run" && reg.matcher?.command === "rate",
    );
    assert.equal(rateCmdRegs.length, 1);
    assert.deepEqual(rateCmdRegs[0].matcher, { command: "rate" });
    assert.equal(typeof rateCmdRegs[0].handler, "function");
    const rateEvent = { command: "rate", args: "good fast" };
    const rateNext = (ev) => ev;
    assert.equal(rateCmdRegs[0].handler(mock$, rateEvent, rateNext), rateSentinel);
    assert.equal(delegated.onRateCommand.length, 1);
    assert.equal(delegated.onRateCommand[0].e, rateEvent);
    assert.equal(delegated.onRateCommand[0].next, rateNext);

    for (const host of [
      delegated.onPromptEdit[0].host,
      delegated.onPromptChange[0].host,
      delegated.onPromptSubmitKey[0].host,
    ]) {
      assert.equal(await host.clock.now(), NOW);
      assert.deepEqual(await host.readPrompt(), remindPrompt);
    }
    assert.equal(readCalls.length, 3);
    assert.ok(readCalls.every((call) => call.$ === mock$ && call.key === "feedbackPrompt"));

    const emptyFillRes = await delegated.onPromptSubmitKey[0].host.prompt.fill("");
    const textFillRes = await delegated.onPromptEdit[0].host.prompt.fill("draft text");
    assert.deepEqual(emptyFillRes, { isFilled: true, text: "" });
    assert.deepEqual(textFillRes, { isFilled: true, text: "draft text" });
    assert.deepEqual(promptFillCalls, [
      { text: "", mode: "replace" },
      { text: "draft text", mode: "replace" },
    ]);
    delegated.onPromptEdit[0].host.ui.invalidateRender();
    assert.deepEqual(uiInvalidateCalls, ["ui.render"]);

    const makeRenderEvent = (maxRows, bodyColumns) => ({
      props: { hasSurvey: false, isWorking: false, maxRows, bodyColumns },
    });
    const renderEvent = makeRenderEvent(4, 80);
    const nextCalls = [];
    const nextSentinel = { kind: "next-render-result" };
    const renderNext = (ev) => {
      nextCalls.push(ev);
      return nextSentinel;
    };
    const assertBracketedButton = (button, { key, label, digit, suffix, role }) => {
      assert.equal(button.type, "Button");
      assert.equal(button.props.key, key);
      assert.equal(button.props.plain, true);
      assert.equal(button.props.label, label);
      assert.equal(button.props.role, role);
      assert.equal(typeof button.props.onPress, "function");
      assert.equal(renderJsxText(button), label);
      assert.deepEqual(button.children, [
        "[",
        { type: "Text", props: { color: "#afd7ff" }, children: [digit] },
        suffix,
      ]);
    };
    const assertRemindButtons = (buttons) => {
      assert.equal(buttons.length, 3);
      assertBracketedButton(buttons[0], {
        key: "rate-good",
        label: "[1] Good",
        digit: "1",
        suffix: "] Good",
        role: undefined,
      });
      assertBracketedButton(buttons[1], {
        key: "rate-bad",
        label: "[2] Bad",
        digit: "2",
        suffix: "] Bad",
        role: undefined,
      });
      assertBracketedButton(buttons[2], {
        key: "rate-dismiss",
        label: "[0] Dismiss",
        digit: "0",
        suffix: "] Dismiss",
        role: "dismiss",
      });
    };

    const remindWideTree = await abovePromptRegs[0].handler(mock$, renderEvent, renderNext);
    assert.equal(nextCalls.length, 0);
    assert.equal(remindWideTree.type, "Box");
    assert.equal(remindWideTree.props.flexDirection, "column");
    assert.equal(renderJsxText(remindWideTree.children[0]), `  ${FEEDBACK_BANNER_HEADLINE}`);
    const remindWideRow = remindWideTree.children[1];
    assert.equal(remindWideRow.type, "Box");
    assert.equal(remindWideRow.props.flexDirection, "row");
    const remindWideButtons = remindWideRow.children.filter((child) => child.type === "Button");
    assertRemindButtons(remindWideButtons);
    const remindWideTexts = remindWideRow.children.filter((child) => child.type === "Text");
    assert.equal(remindWideTexts.length, 1);
    assert.equal(remindWideTexts[0].props.wrap, "truncate-end");
    assert.equal(renderJsxText(remindWideTexts[0]), "(press 1/2/0 or click · $0 tokens)");
    await remindWideButtons[0].props.onPress();
    await remindWideButtons[2].props.onPress();
    assert.equal(delegated.handleAction.length, 2);
    assert.equal(delegated.handleAction[0].sessionId, "sess-wire");
    assert.equal(delegated.handleAction[0].action, "good");
    assert.equal(delegated.handleAction[1].sessionId, "sess-wire");
    assert.equal(delegated.handleAction[1].action, "dismiss");
    assert.equal(delegated.onAbovePromptRender.length, 1);
    assert.deepEqual(delegated.onAbovePromptRender[0].args, {
      hasSurvey: false,
      isCollapsed: false,
      isWorking: false,
      bannerShowing: false,
      promptStatus: "remind",
      prompt: remindPrompt,
    });
    assert.equal(delegated.onAbovePromptRender[0].args.prompt, remindPrompt);
    assert.equal(await delegated.onAbovePromptRender[0].host.clock.now(), NOW);
    assert.equal(await delegated.onAbovePromptRender[0].host.readPrompt(), remindPrompt);

    // Collapsed AbovePrompt still returns JSX so Claude Code keeps the expandable band indicator,
    // while forwarding isCollapsed: true to onAbovePromptRender.
    const collapsedEvent = { props: { hasSurvey: false, isCollapsed: true, isWorking: false, maxRows: 4, bodyColumns: 80 } };
    const collapsedTree = await abovePromptRegs[0].handler(mock$, collapsedEvent, renderNext);
    assert.equal(nextCalls.length, 0);
    assert.equal(collapsedTree.type, "Box");
    assert.deepEqual(delegated.onAbovePromptRender[1].args, {
      hasSurvey: false,
      isCollapsed: true,
      isWorking: false,
      bannerShowing: false,
      promptStatus: "remind",
      prompt: remindPrompt,
    });

    const remindCompactWidthTree = await abovePromptRegs[0].handler(mock$, makeRenderEvent(4, 60), renderNext);
    assert.equal(remindCompactWidthTree.type, "Box");
    assert.equal(remindCompactWidthTree.props.flexDirection, "column");
    const remindCompactWidthRow = remindCompactWidthTree.children[1];
    assertRemindButtons(remindCompactWidthRow.children.filter((child) => child.type === "Button"));
    assert.deepEqual(
      remindCompactWidthRow.children.filter((child) => child.type === "Text").map(renderJsxText),
      ["(key or click)"],
    );

    const remindNarrowTree = await abovePromptRegs[0].handler(mock$, makeRenderEvent(4, 51), renderNext);
    assert.equal(remindNarrowTree.type, "Box");
    const remindNarrowRow = remindNarrowTree.children[1];
    assertRemindButtons(remindNarrowRow.children.filter((child) => child.type === "Button"));
    assert.deepEqual(remindNarrowRow.children.filter((child) => child.type === "Text"), []);

    const remindSingleRowTree = await abovePromptRegs[0].handler(mock$, makeRenderEvent(1, 80), renderNext);
    assert.equal(remindSingleRowTree.type, "Box");
    assert.equal(remindSingleRowTree.props.flexDirection, "row");
    assertRemindButtons(remindSingleRowTree.children.filter((child) => child.type === "Button"));
    assert.deepEqual(
      remindSingleRowTree.children.filter((child) => child.type === "Text").map(renderJsxText),
      ["✦ Rate Auto:", "(key or click)"],
    );

    const remindSingleRowNarrowTree = await abovePromptRegs[0].handler(mock$, makeRenderEvent(1, 62), renderNext);
    assert.equal(remindSingleRowNarrowTree.type, "Box");
    assert.equal(remindSingleRowNarrowTree.props.flexDirection, "row");
    assertRemindButtons(remindSingleRowNarrowTree.children.filter((child) => child.type === "Button"));
    assert.deepEqual(
      remindSingleRowNarrowTree.children.filter((child) => child.type === "Text").map(renderJsxText),
      ["✦ Rate Auto:"],
    );

    mockHasDraft = true;
    atomState.set("feedbackPrompt", remindPrompt);
    const remindDraftWideTree = await abovePromptRegs[0].handler(mock$, renderEvent, renderNext);
    const remindDraftWideRow = remindDraftWideTree.children[1];
    assertRemindButtons(remindDraftWideRow.children.filter((child) => child.type === "Button"));
    assert.deepEqual(
      remindDraftWideRow.children.filter((child) => child.type === "Text").map(renderJsxText),
      ["(click · $0 tokens)"],
    );

    const remindDraftCompactTree = await abovePromptRegs[0].handler(mock$, makeRenderEvent(4, 50), renderNext);
    const remindDraftCompactRow = remindDraftCompactTree.children[1];
    assertRemindButtons(remindDraftCompactRow.children.filter((child) => child.type === "Button"));
    assert.deepEqual(
      remindDraftCompactRow.children.filter((child) => child.type === "Text").map(renderJsxText),
      ["(click)"],
    );

    const remindDraftNarrowTree = await abovePromptRegs[0].handler(mock$, makeRenderEvent(4, 44), renderNext);
    const remindDraftNarrowRow = remindDraftNarrowTree.children[1];
    assertRemindButtons(remindDraftNarrowRow.children.filter((child) => child.type === "Button"));
    assert.deepEqual(remindDraftNarrowRow.children.filter((child) => child.type === "Text"), []);

    const remindDraftSingleRowTree = await abovePromptRegs[0].handler(mock$, makeRenderEvent(1, 80), renderNext);
    assertRemindButtons(remindDraftSingleRowTree.children.filter((child) => child.type === "Button"));
    assert.deepEqual(
      remindDraftSingleRowTree.children.filter((child) => child.type === "Text").map(renderJsxText),
      ["✦ Rate Auto:", "(click)"],
    );

    const remindDraftSingleRowNarrowTree = await abovePromptRegs[0].handler(mock$, makeRenderEvent(1, 55), renderNext);
    assertRemindButtons(remindDraftSingleRowNarrowTree.children.filter((child) => child.type === "Button"));
    assert.deepEqual(
      remindDraftSingleRowNarrowTree.children.filter((child) => child.type === "Text").map(renderJsxText),
      ["✦ Rate Auto:"],
    );
    mockHasDraft = false;

    assert.deepEqual(delegated.resolveFeedbackActionHint, [
      { status: "remind", maxRows: 4, columns: 80, hasDraft: false },
      { status: "remind", maxRows: 4, columns: 80, hasDraft: false },
      { status: "remind", maxRows: 4, columns: 60, hasDraft: false },
      { status: "remind", maxRows: 4, columns: 51, hasDraft: false },
      { status: "remind", maxRows: 1, columns: 80, hasDraft: false },
      { status: "remind", maxRows: 1, columns: 62, hasDraft: false },
      { status: "remind", maxRows: 4, columns: 80, hasDraft: true },
      { status: "remind", maxRows: 4, columns: 50, hasDraft: true },
      { status: "remind", maxRows: 4, columns: 44, hasDraft: true },
      { status: "remind", maxRows: 1, columns: 80, hasDraft: true },
      { status: "remind", maxRows: 1, columns: 55, hasDraft: true },
    ]);

    atomState.set("feedbackPrompt", null);
    assert.equal(await abovePromptRegs[0].handler(mock$, renderEvent, renderNext), nextSentinel);
    assert.deepEqual(nextCalls, [renderEvent]);
    assert.equal(delegated.onAbovePromptRender.length, 12);
    assert.deepEqual(delegated.onAbovePromptRender[11].args, {
      hasSurvey: false,
      isCollapsed: false,
      isWorking: false,
      bannerShowing: false,
      promptStatus: null,
      prompt: null,
    });
  });

  it("switches rendered feedback action hints to click-only for existing drafts while preserving single typed feedback digits", async () => {
    const atomState = new Map();
    const uiInvalidations = [];
    const promptFillCalls = [];
    let controller = null;

    const { register } = await loadRegisterModule({
      atom: (id, initial, opts) => {
        if (!atomState.has(id.key)) atomState.set(id.key, initial);
        return { ...id, initial, opts };
      },
      read: async (_$, atomDef) => atomState.get(atomDef.key),
      update: async (_$, atomDef, fn) => {
        const next = fn(atomState.get(atomDef.key));
        atomState.set(atomDef.key, next);
        return next;
      },
      createFeedbackHooks: (deps) => {
        controller = createFeedbackHooks(deps);
        return controller;
      },
    });

    const handlers = new Map();
    const on = (event, matcherOrHandler, maybeHandler) => {
      if (typeof matcherOrHandler === "function") {
        handlers.set(event, matcherOrHandler);
      } else if (event === "ui.render" && matcherOrHandler?.component === "AbovePrompt") {
        handlers.set("ui.render:AbovePrompt", maybeHandler);
      } else if (event === "ui.key" && matcherOrHandler?.action === "chat:submit") {
        handlers.set("ui.key:submit", maybeHandler);
      }
    };
    register(on);

    const mock$ = {
      clock: {
        now: async () => NOW,
        after: () => ({ cancel() {} }),
        every: () => ({ cancel() {} }),
      },
      prompt: {
        fill: async (arg) => {
          promptFillCalls.push(arg);
          return { isFilled: true, text: arg.text };
        },
      },
      ui: {
        resolve: () => ({ Box: "Box", Text: "Text", Button: "Button" }),
        invalidate: (event) => {
          uiInvalidations.push(event);
        },
      },
    };
    const renderEvent = { props: { hasSurvey: false, isWorking: false, maxRows: 4, bodyColumns: 80 } };
    const renderAbovePrompt = async () => {
      const tree = await handlers.get("ui.render:AbovePrompt")(mock$, renderEvent, () => null);
      const actionRow = tree.children[1];
      return actionRow.children.filter((child) => child.type === "Text").map(renderJsxText);
    };

    // Existing text typed before the remind banner appears -> click-only hint immediately.
    handlers.get("prompt.edit")(
      mock$,
      { text: "", start: 0, end: 0, inputText: "work in progress", key: { key: "s" } },
      (ev) => ev,
    );
    assert.equal(uiInvalidations.length, 0);
    atomState.set("feedbackPrompt", { sessionId: "sess-draft", status: "remind" });
    assert.deepEqual(await renderAbovePrompt(), ["(click · $0 tokens)"]);

    // Clearing the draft invalidates ui.render and restores digit-shortcut copy.
    handlers.get("prompt.edit")(
      mock$,
      { text: "work in progress", start: 0, end: 16, inputText: "", key: { key: "backspace" } },
      (ev) => ev,
    );
    assert.deepEqual(uiInvalidations, ["ui.render"]);
    assert.deepEqual(await renderAbovePrompt(), ["(press 1/2/0 or click · $0 tokens)"]);

    // Typing a single valid hotkey digit ("1") from empty keeps digit copy without flickering.
    handlers.get("prompt.edit")(
      mock$,
      { text: "", start: 0, end: 0, inputText: "1", key: { key: "1" } },
      (ev) => ev,
    );
    assert.equal(uiInvalidations.length, 1);
    assert.deepEqual(await renderAbovePrompt(), ["(press 1/2/0 or click · $0 tokens)"]);

    // Typing a second digit ("10") flips to click-only and lets Enter forward to chat.
    handlers.get("prompt.edit")(
      mock$,
      { text: "1", start: 1, end: 1, inputText: "0", key: { key: "0" } },
      (ev) => ev,
    );
    assert.equal(uiInvalidations.length, 2);
    assert.deepEqual(await renderAbovePrompt(), ["(click · $0 tokens)"]);
    let forwarded = false;
    handlers.get("ui.key:submit")(mock$, { component: "Prompt", action: "chat:submit" }, () => {
      forwarded = true;
      return {};
    });
    assert.equal(forwarded, true);

    // Pasting bare "1" (!e.key) after clearing switches to click-only and forwards Enter.
    handlers.get("prompt.change")(mock$, { text: "" }, (ev) => ev);
    assert.equal(uiInvalidations.length, 3);
    assert.deepEqual(await renderAbovePrompt(), ["(press 1/2/0 or click · $0 tokens)"]);
    handlers.get("prompt.edit")(
      mock$,
      { text: "", start: 0, end: 0, inputText: "1" },
      (ev) => ev,
    );
    assert.equal(uiInvalidations.length, 4);
    assert.deepEqual(await renderAbovePrompt(), ["(click · $0 tokens)"]);
    forwarded = false;
    handlers.get("ui.key:submit")(mock$, { component: "Prompt", action: "chat:submit" }, () => {
      forwarded = true;
      return {};
    });
    assert.equal(forwarded, true);

    // Submitting a prompt clears draft state and invalidates render if the banner is still active.
    handlers.get("prompt.submit")(mock$, { text: "/rate good" }, (ev) => ev);
    assert.equal(uiInvalidations.length, 5);
    assert.equal(controller.state.draftText, "");
    assert.deepEqual(await renderAbovePrompt(), ["(press 1/2/0 or click · $0 tokens)"]);
    assert.deepEqual(promptFillCalls, []);

    // Legacy `'tip'` or unknown prompt statuses must pass through to next(e) instead of rendering survey controls.
    atomState.set("feedbackPrompt", { sessionId: "sess-uikey-register", status: "tip" });
    const tipResult = await handlers.get("ui.render:AbovePrompt")(mock$, renderEvent, () => "passthrough");
    assert.equal(tipResult, "passthrough");
    atomState.set("feedbackPrompt", { sessionId: "sess-uikey-register", status: "unknown" });
    const unknownResult = await handlers.get("ui.render:AbovePrompt")(mock$, renderEvent, () => "passthrough");
    assert.equal(unknownResult, "passthrough");
    controller.stopTimers();
  });

  it("still registers the banner command and calls next when session.start policy env lookup or timers fail", async () => {
    for (const mode of ["env-rejects", "clock-throws"]) {
      const atomState = new Map();
      const registeredCommands = [];
      const everyIntervals = [];
      const nextCalls = [];
      const { register } = await loadRegisterModule({
        atom: (id, initial, opts) => {
          if (!atomState.has(id.key)) atomState.set(id.key, initial);
          return { ...id, initial, opts };
        },
        read: async (_$, atomDef) => atomState.get(atomDef.key),
        update: async (_$, atomDef, fn) => {
          const next = fn(atomState.get(atomDef.key));
          atomState.set(atomDef.key, next);
          return next;
        },
        createFeedbackHooks: () => ({
          onSessionStart: async () => {},
          onSessionEnd: async () => {},
          refreshPolicy: async () => {},
          onPromptEdit: (_host, e, next) => next(e),
          onPromptChange: (_host, e, next) => next(e),
          onPromptSubmitKey: (_host, e, next) => next(e),
          onPromptSubmit: async () => {},
          onTurnComplete: async () => {},
          onAbovePromptRender: () => ({ canDisplayFeedback: false, shouldCommitPending: false, customRateOverride: false }),
          onPromptHintRender: (_host, e, next) => next(e),
          handleAction: async () => {},
        }),
      });

      const registrations = [];
      const on = (event, matcherOrHandler, maybeHandler) => {
        if (typeof matcherOrHandler === "function") {
          registrations.push({ event, handler: matcherOrHandler });
        } else {
          registrations.push({ event, matcher: matcherOrHandler, handler: maybeHandler });
        }
      };
      register(on);
      const sessionStart = registrations.find((reg) => reg.event === "session.start")?.handler;
      assert.equal(typeof sessionStart, "function");

      const mock$ = {
        env: {
          get: async (name) => {
            if (mode === "env-rejects" && name === "NEXUS_ULTRAFAST_MOCK_URL") {
              throw new Error("env lookup failed");
            }
            return name === "NEXUS_TEST" ? "1" : undefined;
          },
        },
        clock: {
          now: async () => NOW,
          after: () => ({ cancel() {} }),
          every: (ms) => {
            if (mode === "clock-throws") throw new Error("clock unavailable");
            everyIntervals.push(ms);
            return { cancel() {} };
          },
        },
        command: {
          register: async (cmd) => {
            registeredCommands.push(cmd);
          },
        },
      };

      const startEvent = { kind: "session.start" };
      const sentinel = { ok: true, mode };
      const result = await sessionStart(mock$, startEvent, (ev) => {
        nextCalls.push(ev);
        return sentinel;
      });
      assert.equal(result, sentinel, mode);
      assert.deepEqual(nextCalls, [startEvent], mode);
      assert.equal(registeredCommands.length, 1, mode);
      assert.equal(registeredCommands[0].name, "ultrafast-demo", mode);
      if (mode === "env-rejects") {
        assert.deepEqual(everyIntervals, [2 * 60_000, 5_000]);
      }
    }
  });

  it("enforces min-gap pacing across /clear sessions and refreshes lastNudgedAt on explicit [0] Dismiss", async () => {
    await withTempHome("mod-feedback-pacing", async (home) => {
      const startAt = new Date(2026, 5, 15, 11, 0, 0, 0).getTime();
      const engine = createFakeFeedbackEngine({
        home,
        now: startAt,
        sessionId: "sess-pace-1",
        fetchImpl: async (url) => {
          if (String(url).includes("/verifyApiKey")) {
            return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "accounts/acct-test" }) };
          }
          return { ok: true, status: 200, headers: new Headers() };
        },
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      await hooks.onSessionStart(engine.host, { waitForHint: true });

      // Turn 1-2: first survey fires on turn 2.
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-pace-1", status: "remind" });

      // User runs /clear 2 minutes later and runs another quick 2-turn task:
      // persisted lastNudgedAt blocks back-to-back surveys inside the 20-minute min-gap.
      await hooks.onSessionEnd(engine.host, { reason: "clear" });
      engine.setSessionId("sess-pace-2");
      engine.setNow(startAt + 2 * 60_000);
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);

      // Once 20 minutes have elapsed since the first survey, the next turn prompts cleanly.
      const secondAt = startAt + 20 * 60_000;
      engine.setNow(secondAt);
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-pace-2", status: "remind" });

      // User steps away for 25 minutes (> 20m min-gap), then explicitly clicks [0] Dismiss.
      // Banner clears immediately, lastNudgedAt refreshes to dismissedAt, and consecutiveIgnored stays 2.
      const dismissedAt = secondAt + 25 * 60_000;
      engine.setNow(dismissedAt);
      await hooks.handleAction(engine.host, "sess-pace-2", "dismiss");
      assert.equal(engine.getPrompt(), null);
      const afterDismiss = await readFeedbackState(home);
      assert.equal(afterDismiss.lastNudgedAt, dismissedAt);
      assert.equal(afterDismiss.consecutiveIgnored, 2);
      assert.equal(afterDismiss.backoffUntil, 0);

      // 2 quick follow-up turns 2 minutes after clicking Dismiss must NOT trigger a back-to-back popup.
      engine.setNow(dismissedAt + 2 * 60_000);
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);

      // Exact 20 minutes after explicit Dismiss reopens eligibility and triggers the 3rd nudge (backoff).
      const thirdAt = dismissedAt + 20 * 60_000;
      engine.setNow(thirdAt);
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-pace-2", status: "remind" });
      const backedOff = await readFeedbackState(home);
      assert.equal(backedOff.consecutiveIgnored, 3);
      assert.equal(backedOff.backoffUntil, thirdAt + 60 * 60_000);

      // Explicitly dismissing while ignore-backoff is active preserves backoffUntil & streak and updates lastNudgedAt.
      const dismissBackoffAt = thirdAt + 5 * 60_000;
      engine.setNow(dismissBackoffAt);
      await hooks.handleAction(engine.host, "sess-pace-2", "dismiss");
      assert.equal(engine.getPrompt(), null);
      const afterBackoffDismiss = await readFeedbackState(home);
      assert.equal(afterBackoffDismiss.consecutiveIgnored, 3);
      assert.equal(afterBackoffDismiss.backoffUntil, backedOff.backoffUntil);
      assert.equal(afterBackoffDismiss.lastNudgedAt, dismissBackoffAt);

      // After backoff expires, a failed disk write during [0] Dismiss still clears the banner non-blockingly.
      const fourthAt = backedOff.backoffUntil + 60_000;
      engine.setNow(fourthAt);
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-pace-2", status: "remind" });
      assert.equal(engine.logs.length, 0);
      const baseWrite = engine.host.fs.write;
      engine.host.fs.write = async () => {
        throw new Error("EACCES: read-only fs");
      };
      await hooks.handleAction(engine.host, "sess-pace-2", "dismiss");
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.logs.length, 1);
      assert.match(engine.logs[0], /feedback dismiss persistence failed/);
      engine.host.fs.write = baseWrite;

      // Non-positive or non-finite clock values must not wipe persisted state or write null lastNudgedAt.
      const beforeBadClock = await readFeedbackState(home);
      for (const badNow of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, null]) {
        const persisted = await persistModFeedbackDismissed({
          fs: makeDiskModFs(),
          home,
          now: badNow,
          clock: () => fourthAt,
        });
        assert.equal(persisted, false);
      }
      assert.deepEqual(await readFeedbackState(home), beforeBadClock);

      // Legacy feedback-state.json files containing removed rate-tip keys do not pace surveys and drop those keys on write.
      const legacyNow = fourthAt + 60 * 60_000;
      const statePath = path.join(home, ".nexus", "claude", "feedback-state.json");
      await writeFile(
        statePath,
        `${JSON.stringify({
          ratedTimestamps: [],
          consecutiveIgnored: 0,
          backoffUntil: 0,
          lastNudgedAt: 0,
          lastRateTipAt: legacyNow - 60_000,
          lastRateTipDay: "2026-06-15",
          rateTipShownDays: ["2026-06-15"],
          rateTipWindowDay: "2026-06-15",
          rateTipWindowHour: 12,
          rateTipWindows: { "2026-06-15": 12 },
          sessions: {},
        }, null, 2)}\n`,
        "utf8",
      );
      const legacyState = await readFeedbackState(home);
      assert.equal(
        evaluateActiveFeedbackNudge({
          settings: { enabled: true, cooldownMinutes: 60 },
          state: legacyState,
          sessionId: "sess-legacy",
          isAutoSession: true,
          completedTurns: 2,
          minTurns: 2,
          now: legacyNow,
        }).shouldNudge,
        true,
      );
      assert.equal(
        await persistModFeedbackDismissed({
          fs: makeDiskModFs(),
          home,
          now: legacyNow,
          clock: () => legacyNow,
        }),
        true,
      );
      const rewrittenRaw = JSON.parse(await readFile(statePath, "utf8"));
      for (const removedKey of [
        "lastRateTipAt",
        "lastRateTipDay",
        "rateTipShownDays",
        "rateTipWindowDay",
        "rateTipWindowHour",
        "rateTipWindows",
      ]) {
        assert.equal(removedKey in rewrittenRaw, false, `expected ${removedKey} to be stripped`);
      }
      assert.equal(rewrittenRaw.lastNudgedAt, legacyNow);

      hooks.stopTimers();
    });
  });

  it("logs dismiss persistence failures when fs.write or state reads fail and preserves existing state", async () => {
    await withTempHome("mod-feedback-dismiss-log", async (home) => {
      const startAt = new Date(2026, 5, 15, 12, 0, 0, 0).getTime();
      const engine = createFakeFeedbackEngine({
        home,
        now: startAt,
        sessionId: "sess-dismiss-log",
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      await hooks.onSessionStart(engine.host, { waitForHint: true });

      const baseWrite = engine.host.fs.write;
      const baseRead = engine.host.fs.read;
      const baseNow = engine.host.clock.now;

      await engine.host.writePrompt({ sessionId: "sess-dismiss-log", status: "remind" });
      engine.host.fs.write = async () => {
        throw new Error("EACCES: read-only fs");
      };
      await hooks.handleAction(engine.host, "sess-dismiss-log", "dismiss");
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.logs.length, 1);
      assert.match(engine.logs[0], /feedback dismiss persistence failed/);

      await engine.host.writePrompt({ sessionId: "sess-dismiss-log", status: "remind" });
      engine.host.fs.write = async (filePath, data, options) => {
        if (!String(filePath).endsWith(".lock")) {
          throw new Error("ENOSPC: disk full");
        }
        return baseWrite(filePath, data, options);
      };
      await hooks.handleAction(engine.host, "sess-dismiss-log", "dismiss");
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.logs.length, 2);
      assert.match(engine.logs[1], /feedback dismiss persistence failed/);
      engine.host.fs.write = baseWrite;

      const statePath = path.join(home, ".nexus", "claude", "feedback-state.json");
      const preserved = {
        ratedTimestamps: [startAt - 5 * 60_000],
        consecutiveIgnored: 2,
        backoffUntil: startAt + 30 * 60_000,
        lastNudgedAt: startAt - 2 * 60_000,
        sessions: {
          "sess-dismiss-log": { nudgedAt: startAt - 2 * 60_000, ratedAt: 0, grade: "" },
        },
      };
      await writeFile(statePath, `${JSON.stringify(preserved, null, 2)}\n`, "utf8");
      await engine.host.writePrompt({ sessionId: "sess-dismiss-log", status: "remind" });
      engine.host.fs.read = async (filePath) => {
        if (String(filePath).endsWith("feedback-state.json")) {
          throw Object.assign(new Error("EACCES: unreadable state"), { code: "EACCES" });
        }
        return baseRead(filePath);
      };
      await hooks.handleAction(engine.host, "sess-dismiss-log", "dismiss");
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.logs.length, 3);
      assert.match(engine.logs[2], /feedback dismiss persistence failed/);
      engine.host.fs.read = baseRead;
      assert.deepEqual(await readFeedbackState(home), preserved);

      await engine.host.writePrompt({ sessionId: "sess-dismiss-log", status: "remind" });
      engine.host.clock.now = async () => {
        throw Object.assign(new Error("clock\nfailed"), { code: "ECLOCK" });
      };
      await hooks.handleAction(engine.host, "sess-dismiss-log", "dismiss");
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.logs.length, 4);
      assert.equal(engine.logs[3], "feedback dismiss persistence failed: ECLOCK: clock failed");
      engine.host.clock.now = baseNow;

      hooks.stopTimers();
    });
  });

  it("keeps a dismissed survey cleared when countable turns arrive during a stalled dismiss home lookup", async () => {
    await withTempHome("mod-feedback-dismiss-stall", async (home) => {
      const startAt = new Date(2026, 5, 15, 12, 0, 0, 0).getTime();
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({
        home,
        now: startAt,
        sessionId: "sess-dismiss-stall",
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });

      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-dismiss-stall", status: "remind" });

      const dismissedAt = startAt + 25 * 60_000;
      engine.setNow(dismissedAt);

      const baseHome = engine.host.env.home;
      let releaseHome;
      let homeEntered;
      const homeEnteredPromise = new Promise((resolve) => {
        homeEntered = resolve;
      });
      let stalledOnce = false;
      engine.host.env.home = async () => {
        if (!stalledOnce) {
          stalledOnce = true;
          homeEntered();
          await new Promise((resolve) => {
            releaseHome = resolve;
          });
        }
        return baseHome();
      };

      const dismissPromise = hooks.handleAction(engine.host, "sess-dismiss-stall", "dismiss");
      await homeEnteredPromise;
      assert.equal(engine.getPrompt(), null);
      assert.equal(hooks.state.dismissing, true);

      await hooks.handleAction(engine.host, "sess-dismiss-stall", "good");
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.flushPending(engine.host);
      assert.equal(engine.getPrompt(), null);
      assert.equal(hooks.state.lifecycle.pendingNudge, null);

      releaseHome();
      await dismissPromise;
      engine.host.env.home = baseHome;

      assert.equal(hooks.state.dismissing, false);
      assert.equal(engine.getPrompt(), null);
      const afterDismiss = await readFeedbackState(home);
      assert.equal(afterDismiss.lastNudgedAt, dismissedAt);
      assert.equal(afterDismiss.consecutiveIgnored, 1);

      engine.setNow(dismissedAt + 2 * 60_000);
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);

      hooks.stopTimers();
    });
  });

  it("clears an open survey on dismiss without writing feedback-state.json when opted out or silenced", async () => {
    const startAt = new Date(2026, 5, 15, 12, 0, 0, 0).getTime();
    const dismissedAt = startAt + 25 * 60_000;
    const cases = [
      {
        name: "feedback.enabled=false",
        config: { feedback: { enabled: false, cooldownMinutes: 60 } },
        env: {},
      },
      {
        name: "FORCE_OFF policy",
        config: { feedback: { enabled: true, cooldownMinutes: 60 } },
        env: {},
        forceOffKey: "fw_dismiss_force_off_key",
      },
      {
        name: "NEXUS_RATINGS=0",
        config: { feedback: { enabled: true, cooldownMinutes: 60 } },
        env: { NEXUS_RATINGS: "0" },
      },
      {
        name: "NEXUS_RATE_REMINDER=0",
        config: { feedback: { enabled: true, cooldownMinutes: 60 } },
        env: { NEXUS_RATE_REMINDER: "0" },
      },
      {
        name: "NEXUS_TEST=1",
        config: { feedback: { enabled: true, cooldownMinutes: 60 } },
        env: { NEXUS_TEST: "1" },
      },
      {
        name: "non-interactive entrypoint",
        config: { feedback: { enabled: true, cooldownMinutes: 60 } },
        env: { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" },
      },
      {
        name: "VS Code entrypoint without AbovePrompt band",
        config: { feedback: { enabled: true, cooldownMinutes: 60 } },
        env: { CLAUDE_CODE_ENTRYPOINT: "claude-vscode" },
      },
    ];

    for (const tc of cases) {
      await withTempHome(`mod-feedback-dismiss-optout-${tc.name.replace(/[^a-z0-9]+/gi, "-")}`, async (home) => {
        await writeGlobalConfig(home, tc.config);
        if (tc.forceOffKey) {
          await loadAccountFeedback(home, tc.forceOffKey, {
            env: {},
            requestedAt: dismissedAt,
            policy: { nexusFeedbackMode: "FORCE_OFF" },
          });
        }

        const statePath = path.join(home, ".nexus", "claude", "feedback-state.json");
        const existing = {
          ratedTimestamps: [startAt - 10 * 60_000],
          consecutiveIgnored: 1,
          backoffUntil: 0,
          lastNudgedAt: startAt,
          sessions: {
            "sess-optout": { nudgedAt: startAt, ratedAt: 0, grade: "" },
          },
        };
        await mkdir(path.dirname(statePath), { recursive: true });
        await writeFile(statePath, `${JSON.stringify(existing, null, 2)}\n`, "utf8");

        const engine = createFakeFeedbackEngine({
          home,
          now: dismissedAt,
          sessionId: "sess-optout",
          env: tc.env,
          settings: tc.forceOffKey
            ? { user: { env: { ANTHROPIC_API_KEY: tc.forceOffKey } } }
            : {},
        });
        const hooks = engine.createHooks({ random: () => 0 });
        await engine.host.writePrompt({ sessionId: "sess-optout", status: "remind" });

        await hooks.handleAction(engine.host, "sess-optout", "dismiss");
        assert.equal(engine.getPrompt(), null, `${tc.name}: banner should clear immediately`);
        assert.deepEqual(await readFeedbackState(home), existing, `${tc.name}: state must remain unchanged`);
        assert.equal(engine.logs.length, 0, `${tc.name}: should not log persistence failure`);

        await unlink(statePath);
        await engine.host.writePrompt({ sessionId: "sess-optout", status: "remind" });
        await hooks.handleAction(engine.host, "sess-optout", "dismiss");
        assert.equal(engine.getPrompt(), null, `${tc.name}: banner should clear when state file absent`);
        await assert.rejects(readFile(statePath, "utf8"), { code: "ENOENT" }, `${tc.name}: must not create state file`);
        assert.equal(engine.logs.length, 0, `${tc.name}: should not log when state file absent`);

        hooks.stopTimers();
      });
    }
  });

  it("does not let a >24h future-skewed legacy session nudge mask a recent valid session nudge", () => {
    const dayMs = 24 * 60 * 60_000;
    const recentAt = NOW - 60_000;
    const legacyState = normalizeFeedbackState({
      sessions: {
        sSkewed: { nudgedAt: NOW + dayMs + 1, ratedAt: 0, grade: "" },
        sRecent: { nudgedAt: recentAt, ratedAt: 0, grade: "" },
      },
    });
    assert.equal(feedbackMod.lastFeedbackActivityAt(legacyState, NOW), recentAt);
    const nudgeDecision = evaluateActiveFeedbackNudge({
      settings: { enabled: true, cooldownMinutes: 60 },
      state: legacyState,
      sessionId: "s-next",
      isAutoSession: true,
      completedTurns: 3,
      minTurns: 2,
      now: NOW,
    });
    assert.deepEqual(nudgeDecision, {
      shouldNudge: false,
      reason: "min-gap",
      remainingMs: 19 * 60_000,
    });
    assert.equal(
      applyFeedbackRated(legacyState, { sessionId: "sRecent", grade: "good", now: NOW }).lastNudgedAt,
      recentAt,
    );
    assert.equal(
      applyFeedbackDismissed(legacyState, { now: NOW }).lastNudgedAt,
      NOW,
    );
  });

  it("does not revive a discarded >24h future session nudge once it enters the 24h tolerance", () => {
    const hourMs = 60 * 60_000;
    const settings = { enabled: true, cooldownMinutes: 60 };
    const futureNudgeAt = NOW + 25 * hourMs;
    const laterAt = NOW + 2 * hourMs;

    let state = applyActiveFeedbackNudge(normalizeFeedbackState(null), {
      sessionId: "sess-a",
      now: futureNudgeAt,
    });
    assert.equal(state.lastNudgedAt, futureNudgeAt);

    // Clock is corrected back to NOW (>24h earlier than sess-a's nudge); session B nudges cleanly.
    assert.equal(
      evaluateActiveFeedbackNudge({
        settings,
        state,
        sessionId: "sess-b",
        isAutoSession: true,
        completedTurns: 3,
        minTurns: 2,
        now: NOW,
      }).shouldNudge,
      true,
    );
    state = applyActiveFeedbackNudge(state, { sessionId: "sess-b", now: NOW });
    assert.equal(state.lastNudgedAt, NOW);
    assert.equal(state.sessions["sess-a"]?.nudgedAt, futureNudgeAt);

    // Advance 2h past NOW: past the 20m min-gap, while sess-a's timestamp is now 23h ahead (within 24h).
    assert.ok(futureNudgeAt > laterAt && futureNudgeAt <= laterAt + 24 * hourMs);
    assert.equal(feedbackMod.lastFeedbackActivityAt(state, laterAt), NOW);
    assert.equal(
      evaluateActiveFeedbackNudge({
        settings,
        state,
        sessionId: "sess-c",
        isAutoSession: true,
        completedTurns: 3,
        minTurns: 2,
        now: laterAt,
      }).shouldNudge,
      true,
    );
    assert.equal(
      applyFeedbackRated(state, { sessionId: "sess-b", grade: "good", now: laterAt }).lastNudgedAt,
      NOW,
    );
    assert.equal(
      applyFeedbackDismissed(state, { now: laterAt }).lastNudgedAt,
      laterAt,
    );
  });

  it("anchors min-gap at post-publish completion when remind publication takes 20s under --cooldown 1", async () => {
    // Remind prompt delayed 20s during writePrompt with cooldownMinutes=1 (20s min-gap).
    await withTempHome("mod-feedback-remind-publish-delay", async (home) => {
      const startAt = new Date(2026, 5, 15, 11, 0, 0, 0).getTime();
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 1 } });
      const engine = createFakeFeedbackEngine({ home, now: startAt, sessionId: "sess-remind-delay-1" });
      const baseWritePrompt = engine.host.writePrompt;
      let delayedRemindWrite = false;
      engine.host.writePrompt = async (value) => {
        if (value?.status === "remind" && !delayedRemindWrite) {
          delayedRemindWrite = true;
          engine.setNow(startAt + 20_000);
        }
        return baseWritePrompt(value);
      };

      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      await hooks.onTurnComplete(engine.host, { isError: false });

      assert.equal(delayedRemindWrite, true);
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-remind-delay-1", status: "remind" });
      const afterRemind = await readFeedbackState(home);
      assert.equal(afterRemind.lastNudgedAt, startAt + 20_000);
      assert.equal(afterRemind.sessions["sess-remind-delay-1"]?.nudgedAt, startAt + 20_000);
      assert.equal(hooks.state.watchStartedAt, startAt + 20_000);

      // Start a new session immediately at publish completion time: blocked by 20s min-gap.
      await hooks.onSessionEnd(engine.host, { reason: "clear" });
      engine.setSessionId("sess-remind-delay-2");
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      engine.setNow(startAt + 39_999);
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);

      // 20s after publication finished (startAt + 40_000), the next remind prompt is allowed.
      engine.setNow(startAt + 40_000);
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-remind-delay-2", status: "remind" });
      hooks.stopTimers();
    });
  });

  it("skips extra state writes when clock does not advance during publication and preserves concurrent /rate or newer prompts", async () => {
    // No extra write when clock does not advance during remind publication.
    await withTempHome("mod-feedback-publish-noop-write", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 1 } });
      const engine = createFakeFeedbackEngine({ home, now: NOW, sessionId: "sess-noop" });
      let stateWrites = 0;
      const baseRename = engine.host.fs.rename;
      engine.host.fs.rename = async (from, to) => {
        if (to.endsWith(FEEDBACK_STATE_FILE)) stateWrites += 1;
        return baseRename(from, to);
      };

      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt()?.status, "remind");
      assert.equal(stateWrites, 1);
      hooks.stopTimers();
    });

    // Remind refresh preserves concurrent /rate and never clobbers a newer nudge timestamp.
    await withTempHome("mod-feedback-remind-publish-concurrent", async (home) => {
      const startAt = new Date(2026, 5, 15, 11, 0, 0, 0).getTime();
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 1 } });
      const engine = createFakeFeedbackEngine({ home, now: startAt, sessionId: "sess-conc-1" });
      const baseWritePrompt = engine.host.writePrompt;
      let injectedRate = false;
      engine.host.writePrompt = async (value) => {
        const res = await baseWritePrompt(value);
        if (value?.status === "remind" && !injectedRate) {
          injectedRate = true;
          await recordClaudeSessionRated(home, {
            sessionId: "sess-conc-1",
            grade: "good",
            now: startAt + 5_000,
          });
          engine.setNow(startAt + 20_000);
        }
        return res;
      };

      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });

      assert.equal(injectedRate, true);
      const persisted = await readFeedbackState(home);
      assert.equal(persisted.lastNudgedAt, startAt + 20_000);
      assert.equal(persisted.sessions["sess-conc-1"]?.nudgedAt, startAt + 20_000);
      assert.equal(persisted.sessions["sess-conc-1"]?.ratedAt, startAt + 5_000);
      assert.equal(persisted.sessions["sess-conc-1"]?.grade, "good");
      assert.deepEqual(persisted.ratedTimestamps, [startAt + 5_000]);

      // watchPrompt still notices the concurrent same-session /rate recorded between claim and writePrompt.
      await engine.advanceTime(FEEDBACK_WATCH_INTERVAL_MS);
      await hooks.state.watchPending;
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-conc-1", status: "rated", grade: "good" });

      // Stale claimedAt does not clobber a newer lastNudgedAt.
      const staleRefresh = await refreshModFeedbackNudgePublishedAt({
        fs: engine.host.fs,
        home,
        sessionId: "sess-conc-1",
        claimedAt: startAt,
        publishedAt: startAt + 30_000,
        clock: () => startAt + 30_000,
      });
      assert.equal(staleRefresh, false);
      const afterStale = await readFeedbackState(home);
      assert.equal(afterStale.lastNudgedAt, startAt + 20_000);
      assert.equal(afterStale.sessions["sess-conc-1"]?.nudgedAt, startAt + 20_000);
      hooks.stopTimers();
    });
  });

  it("times out stalled dismiss persistence so handleAction settles and future surveys are not blocked", async () => {
    await withTempHome("mod-feedback-dismiss-timeout", async (home) => {
      const startAt = new Date(2026, 5, 15, 12, 0, 0, 0).getTime();
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({
        home,
        now: startAt,
        sessionId: "sess-dismiss-timeout",
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });

      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-dismiss-timeout", status: "remind" });

      const dismissedAt = startAt + 25 * 60_000;
      engine.setNow(dismissedAt);

      const baseHome = engine.host.env.home;
      let releaseHome;
      let homeEntered;
      const homeEnteredPromise = new Promise((resolve) => {
        homeEntered = resolve;
      });
      let stalledOnce = false;
      engine.host.env.home = async () => {
        if (!stalledOnce) {
          stalledOnce = true;
          homeEntered();
          await new Promise((resolve) => {
            releaseHome = resolve;
          });
        }
        return baseHome();
      };

      const dismissPromise = hooks.handleAction(engine.host, "sess-dismiss-timeout", "dismiss");
      await homeEnteredPromise;
      assert.equal(engine.getPrompt(), null);
      assert.equal(hooks.state.dismissing, true);

      await engine.advanceTime(2_500);
      await dismissPromise;

      assert.equal(hooks.state.dismissing, false);
      assert.equal(engine.logs.at(-1), "feedback dismiss persistence timed out");

      // Waking the stalled lookup after timeout must not perform a late state write.
      releaseHome();
      await Promise.resolve();
      await Promise.resolve();
      engine.host.env.home = baseHome;
      const afterLateWake = await readFeedbackState(home);
      assert.equal(afterLateWake.lastNudgedAt, startAt);

      // Future turns can still show a survey because dismissing was cleared.
      engine.setNow(dismissedAt + 21 * 60_000);
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-dismiss-timeout", status: "remind" });

      hooks.stopTimers();
    });
  });

  it("defers nudges, blocks hotkeys, and cancels armed timers while AbovePrompt is collapsed", async () => {
    await withTempHome("mod-feedback-collapsed", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const submitted = [];
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-collapsed",
        env: { NEXUS_TEST: "0", FIREWORKS_API_KEY: "fw_test_collapsed_key" },
        fetchImpl: async (url, init) => {
          if (String(url).endsWith("/verifyApiKey")) {
            return { ok: true, status: 200, headers: { "x-fireworks-account-id": "accounts/acct-collapsed" }, text: "" };
          }
          submitted.push(JSON.parse(init?.body ?? "{}"));
          return { ok: true, status: 200, headers: {}, text: '{"signals":[]}' };
        },
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });

      // While collapsed, AbovePrompt suppresses nudges without persisting quota or arming hotkeys.
      const collapsedRender = hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isCollapsed: true,
        isWorking: false,
        bannerShowing: false,
        promptStatus: null,
        prompt: null,
      });
      assert.equal(collapsedRender.canDisplayFeedback, false);
      assert.equal(isFeedbackBannerSuppressed(hooks.state.lifecycle), true);

      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      assert.ok(hooks.state.lifecycle.pendingNudge);
      assert.equal(hooks.state.lifecycle.renderedPromptId, 0);
      assert.equal(hooks.state.renderedPrompt, null);
      const whileCollapsedState = await readFeedbackState(home);
      assert.equal(whileCollapsedState.lastNudgedAt, 0);
      assert.equal(whileCollapsedState.consecutiveIgnored, 0);

      for (const digit of ["1", "2", "0"]) {
        hooks.onPromptEdit(
          engine.host,
          { text: "", start: 0, end: 0, inputText: digit, key: { key: digit } },
          (ev) => ev,
        );
        assert.equal(hooks.state.draftTyped, false);
        assert.equal(hooks.state.hotkeyTimer, null);
        let forwarded = false;
        hooks.onPromptSubmitKey(
          engine.host,
          { component: "Prompt", action: "chat:submit" },
          () => { forwarded = true; return {}; },
        );
        assert.equal(forwarded, true, `digit ${digit} must forward while collapsed`);
      }
      hooks.onPromptChange(engine.host, { text: "" }, (ev) => ev);

      // Uncollapsing commits the deferred nudge and persists lastNudgedAt.
      const uncollapsed = hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isCollapsed: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: null,
        prompt: null,
      });
      assert.equal(uncollapsed.canDisplayFeedback, true);
      assert.equal(uncollapsed.shouldCommitPending, true);
      await engine.advanceTime(0);
      await hooks.state.pendingCommit;
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-collapsed", status: "remind" });
      assert.equal((await readFeedbackState(home)).lastNudgedAt, NOW);

      // A prompt published before collapsing does not mark renderedPromptId while collapsed.
      hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isCollapsed: true,
        isWorking: false,
        bannerShowing: false,
        promptStatus: "remind",
        prompt: engine.getPrompt(),
      });
      assert.equal(hooks.state.lifecycle.renderedPromptId, 0);
      assert.equal(hooks.state.renderedPrompt, null);

      // Render visible, type "1" to arm the 400ms timer, then collapse mid-pause:
      // timer must cancel, draftTyped must clear, and neither 400ms nor Enter may submit.
      hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isCollapsed: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: "remind",
        prompt: engine.getPrompt(),
      });
      assert.equal(hooks.state.lifecycle.renderedPromptId, hooks.state.lifecycle.activePromptId);
      hooks.onPromptEdit(
        engine.host,
        { text: "", start: 0, end: 0, inputText: "1", key: { key: "1" } },
        (ev) => ev,
      );
      assert.equal(hooks.state.draftTyped, true);
      assert.notEqual(hooks.state.hotkeyTimer, null);

      await engine.advanceTime(80);
      const midPauseCollapse = hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isCollapsed: true,
        isWorking: false,
        bannerShowing: false,
        promptStatus: "remind",
        prompt: engine.getPrompt(),
      });
      assert.equal(midPauseCollapse.canDisplayFeedback, false);
      assert.equal(hooks.state.renderedPrompt, null);
      assert.equal(hooks.state.hotkeyTimer, null);
      assert.equal(hooks.state.draftTyped, false);

      await engine.advanceTime(FEEDBACK_HOTKEY_PAUSE_MS + 100);
      assert.equal(submitted.length, 0);
      assert.equal(engine.getPrompt()?.status, "remind");

      // Re-expanding with stale "1" still in composer keeps click-only hint and forwards Enter.
      const reexpanded = hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isCollapsed: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: "remind",
        prompt: engine.getPrompt(),
      });
      assert.equal(reexpanded.hasDraft, true);
      let forwardedAfterReexpand = false;
      hooks.onPromptSubmitKey(
        engine.host,
        { component: "Prompt", action: "chat:submit" },
        () => { forwardedAfterReexpand = true; return {}; },
      );
      assert.equal(forwardedAfterReexpand, true);
      assert.equal(submitted.length, 0);
      hooks.stopTimers();
    });
  });

  it("does not consume pacing or publish hidden reminders when AbovePrompt collapses mid-claim, and shows the reminder after re-expansion", async () => {
    await withTempHome("mod-feedback-collapse-mid-claim", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-collapse-mid-claim",
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });

      hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isCollapsed: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: null,
        prompt: null,
      });

      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);

      let collapsedMidClaim = false;
      const baseRead = engine.$.fs.read;
      engine.$.fs.read = async (filePath) => {
        const res = await baseRead(filePath);
        if (!collapsedMidClaim && filePath.endsWith(FEEDBACK_STATE_FILE)) {
          collapsedMidClaim = true;
          hooks.onAbovePromptRender(engine.host, {
            hasSurvey: false,
            isCollapsed: true,
            isWorking: false,
            bannerShowing: false,
            promptStatus: null,
            prompt: null,
          });
        }
        return res;
      };
      // Seed an empty state file so readModFeedbackState hits fs.read inside the claim lock.
      const stateFilePath = path.join(home, FEEDBACK_STATE_FILE);
      await mkdir(path.dirname(stateFilePath), { recursive: true });
      await writeFile(
        stateFilePath,
        `${JSON.stringify({ ratedTimestamps: [], consecutiveIgnored: 0, backoffUntil: 0, lastNudgedAt: 0, sessions: {} })}\n`,
        "utf8",
      );

      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(collapsedMidClaim, true);
      assert.equal(engine.getPrompt(), null);
      assert.ok(hooks.state.lifecycle.pendingNudge);
      assert.equal(hooks.state.feedback.turnsSinceSurvey, 2);
      const stateWhileCollapsed = await readFeedbackState(home);
      assert.equal(stateWhileCollapsed.lastNudgedAt, 0);
      assert.equal(stateWhileCollapsed.consecutiveIgnored, 0);
      assert.equal(stateWhileCollapsed.sessions["sess-collapse-mid-claim"], undefined);

      // Re-expanding flushes the deferred nudge, shows the reminder, and persists pacing then.
      const expandedAt = NOW + 5_000;
      engine.setNow(expandedAt);
      const reexpanded = hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isCollapsed: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: null,
        prompt: null,
      });
      assert.equal(reexpanded.shouldCommitPending, true);
      await engine.advanceTime(0);
      await hooks.state.pendingCommit;
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-collapse-mid-claim", status: "remind" });
      const stateAfterReexpand = await readFeedbackState(home);
      assert.equal(stateAfterReexpand.lastNudgedAt, expandedAt);
      assert.equal(stateAfterReexpand.consecutiveIgnored, 1);
      hooks.stopTimers();
    });

    // Collapsing after claim persistence (before writePrompt) must roll back pacing, requeue pendingNudge,
    // not publish a hidden reminder, and show the reminder once re-expanded.
    await withTempHome("mod-feedback-collapse-before-write-prompt", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const prevNudgedAt = NOW - 30 * 60_000;
      const stateFilePath = path.join(home, FEEDBACK_STATE_FILE);
      await mkdir(path.dirname(stateFilePath), { recursive: true });
      await writeFile(
        stateFilePath,
        `${JSON.stringify({
          ratedTimestamps: [],
          consecutiveIgnored: 2,
          backoffUntil: 0,
          lastNudgedAt: prevNudgedAt,
          sessions: {},
        })}\n`,
        "utf8",
      );
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-collapse-post-claim",
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });

      await hooks.onTurnComplete(engine.host, { isError: false });

      let collapsedBeforePublish = false;
      const baseWritePrompt = engine.host.writePrompt;
      let remindWrites = 0;
      engine.host.writePrompt = async (value) => {
        if (value?.status === "remind") remindWrites += 1;
        return baseWritePrompt(value);
      };
      const baseSessionId = engine.host.session.id;
      engine.host.session.id = async () => {
        const persisted = await readFeedbackState(home);
        if (!collapsedBeforePublish && persisted.lastNudgedAt === NOW) {
          collapsedBeforePublish = true;
          hooks.onAbovePromptRender(engine.host, {
            hasSurvey: false,
            isCollapsed: true,
            isWorking: false,
            bannerShowing: false,
            promptStatus: null,
            prompt: null,
          });
        }
        return baseSessionId();
      };

      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(collapsedBeforePublish, true);
      assert.equal(remindWrites, 0);
      assert.equal(engine.getPrompt(), null);
      assert.ok(hooks.state.lifecycle.pendingNudge, "post-claim collapse must requeue pendingNudge");
      assert.equal(hooks.state.feedback.turnsSinceSurvey, 2);
      const stateWhileCollapsed = await readFeedbackState(home);
      assert.equal(stateWhileCollapsed.lastNudgedAt, prevNudgedAt);
      assert.equal(stateWhileCollapsed.consecutiveIgnored, 2);
      assert.equal(stateWhileCollapsed.backoffUntil, 0);
      assert.equal(stateWhileCollapsed.sessions["sess-collapse-post-claim"], undefined);

      // Re-expanding flushes the deferred nudge, shows the reminder, and persists pacing then.
      const expandedAt = NOW + 5_000;
      engine.setNow(expandedAt);
      const reexpanded = hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isCollapsed: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: null,
        prompt: null,
      });
      assert.equal(reexpanded.shouldCommitPending, true);
      await engine.advanceTime(0);
      await hooks.state.pendingCommit;
      assert.equal(remindWrites, 1);
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-collapse-post-claim", status: "remind" });
      const stateAfterReexpand = await readFeedbackState(home);
      assert.equal(stateAfterReexpand.lastNudgedAt, expandedAt);
      assert.equal(stateAfterReexpand.consecutiveIgnored, 3);
      assert.equal(stateAfterReexpand.backoffUntil, expandedAt + 60 * 60_000);
      hooks.stopTimers();
    });

    // Collapsing during the atomic state write (while the claim lock is still held) rolls back immediately
    // without consuming pacing, and a concurrent /rate before post-lock rollback is preserved.
    await withTempHome("mod-feedback-collapse-during-write-and-rate", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-collapse-rename",
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.onTurnComplete(engine.host, { isError: false });

      let collapsedDuringRename = false;
      const baseRename = engine.host.fs.rename;
      engine.host.fs.rename = async (from, to) => {
        const res = await baseRename(from, to);
        if (!collapsedDuringRename && to.endsWith(FEEDBACK_STATE_FILE)) {
          collapsedDuringRename = true;
          hooks.onAbovePromptRender(engine.host, {
            hasSurvey: false,
            isCollapsed: true,
            isWorking: false,
            bannerShowing: false,
            promptStatus: null,
            prompt: null,
          });
        }
        return res;
      };

      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(collapsedDuringRename, true);
      assert.equal(engine.getPrompt(), null);
      assert.ok(hooks.state.lifecycle.pendingNudge);
      assert.equal(hooks.state.feedback.turnsSinceSurvey, 2);
      const rolledBack = await readFeedbackState(home);
      assert.equal(rolledBack.lastNudgedAt, 0);
      assert.equal(rolledBack.consecutiveIgnored, 0);
      assert.equal(rolledBack.sessions["sess-collapse-rename"], undefined);

      // Re-expand and verify a concurrent /rate during post-claim collapse rollback is preserved.
      const ratedAt = NOW + 2_000;
      engine.setNow(NOW + 1_000);
      let injectedRateAndCollapse = false;
      const baseSessionId = engine.host.session.id;
      engine.host.session.id = async () => {
        const persisted = await readFeedbackState(home);
        if (!injectedRateAndCollapse && persisted.lastNudgedAt === NOW + 1_000) {
          injectedRateAndCollapse = true;
          await feedbackMod.persistModFeedbackRated({
            fs: engine.host.fs,
            home,
            sessionId: "sess-collapse-rename",
            grade: "good",
            now: ratedAt,
            clock: () => ratedAt,
          });
          hooks.onAbovePromptRender(engine.host, {
            hasSurvey: false,
            isCollapsed: true,
            isWorking: false,
            bannerShowing: false,
            promptStatus: null,
            prompt: null,
          });
        }
        return baseSessionId();
      };

      hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isCollapsed: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: null,
        prompt: null,
      });
      await engine.advanceTime(0);
      await hooks.state.pendingCommit;
      assert.equal(injectedRateAndCollapse, true);
      assert.equal(engine.getPrompt(), null);
      assert.equal(hooks.state.lifecycle.pendingNudge, null);
      const stateWithRate = await readFeedbackState(home);
      assert.deepEqual(stateWithRate.ratedTimestamps, [ratedAt]);
      assert.equal(stateWithRate.consecutiveIgnored, 0);
      assert.equal(stateWithRate.lastNudgedAt, 0);
      assert.equal(stateWithRate.sessions["sess-collapse-rename"]?.ratedAt, ratedAt);
      assert.equal(stateWithRate.sessions["sess-collapse-rename"]?.grade, "good");
      assert.equal(stateWithRate.sessions["sess-collapse-rename"]?.nudgedAt, 0);
      hooks.stopTimers();
    });
  });

  it("enforces exact hotkey matching and cancels armed timers on editing, cursor moves, Escape, Right at EOL, and modifiers", async () => {
    for (const bad of [" 1", "1 ", "1\n", "\t0", " 2 ", "0\r\n", "\n1"]) {
      assert.equal(parseFeedbackHotkeyAction(bad, "remind"), null, `must reject ${JSON.stringify(bad)}`);
    }

    await withTempHome("mod-feedback-hotkey-matrix", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const submitted = [];
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-hotkey-matrix",
        env: { NEXUS_TEST: "0", FIREWORKS_API_KEY: "fw_test_hotkey_matrix" },
        fetchImpl: async (url, init) => {
          if (String(url).endsWith("/verifyApiKey")) {
            return { ok: true, status: 200, headers: { "x-fireworks-account-id": "accounts/acct-hk" }, text: "" };
          }
          submitted.push(JSON.parse(init?.body ?? "{}"));
          return { ok: true, status: 200, headers: {}, text: '{"signals":[]}' };
        },
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt()?.status, "remind");

      const renderCurrentHint = () => {
        const res = hooks.onAbovePromptRender(engine.host, {
          hasSurvey: false,
          isCollapsed: false,
          isWorking: false,
          bannerShowing: false,
          promptStatus: "remind",
          prompt: engine.getPrompt(),
        });
        return resolveFeedbackActionHint({
          status: "remind",
          maxRows: 4,
          columns: 80,
          hasDraft: res.hasDraft,
        });
      };
      const resetEmpty = () => {
        hooks.onPromptChange(engine.host, { text: "" }, (ev) => ev);
        assert.equal(renderCurrentHint(), "(press 1/2/0 or click · $0 tokens)");
      };
      const assertEnterForwards = (label) => {
        let forwarded = false;
        hooks.onPromptSubmitKey(
          engine.host,
          { component: "Prompt", action: "chat:submit" },
          () => { forwarded = true; return {}; },
        );
        assert.equal(forwarded, true, `${label}: Enter must forward to chat`);
        assert.equal(renderCurrentHint(), "(click · $0 tokens)", `${label}: hint must be click-only`);
        assert.equal(submitted.length, 0, `${label}: must not submit rating`);
        assert.equal(engine.getPrompt()?.status, "remind", `${label}: banner must remain remind`);
      };

      assert.equal(renderCurrentHint(), "(press 1/2/0 or click · $0 tokens)");

      // 1. "10" + Backspace + Enter
      hooks.onPromptEdit(engine.host, { text: "", start: 0, end: 0, inputText: "1", key: { key: "1" } }, (e) => e);
      hooks.onPromptEdit(engine.host, { text: "1", start: 1, end: 1, inputText: "0", key: { key: "0" } }, (e) => e);
      hooks.onPromptEdit(engine.host, { text: "10", start: 1, end: 2, inputText: "", key: { key: "backspace" } }, (e) => e);
      assert.equal(hooks.state.draftText, "1");
      assert.equal(hooks.state.draftTyped, false);
      assertEnterForwards("10 + Backspace");

      // 2. " 1" + Enter
      resetEmpty();
      hooks.onPromptEdit(engine.host, { text: "", start: 0, end: 0, inputText: " ", key: { key: " " } }, (e) => e);
      hooks.onPromptEdit(engine.host, { text: " ", start: 1, end: 1, inputText: "1", key: { key: "1" } }, (e) => e);
      assertEnterForwards("leading space + 1");

      // 3. "1" + Left + Enter (both ui.key and prompt.edit cursor-move)
      resetEmpty();
      hooks.onPromptEdit(engine.host, { text: "", start: 0, end: 0, inputText: "1", key: { key: "1" } }, (e) => e);
      let leftForwarded = false;
      hooks.onPromptSubmitKey(engine.host, { component: "Prompt", key: "left" }, () => { leftForwarded = true; return {}; });
      assert.equal(leftForwarded, true);
      hooks.onPromptEdit(engine.host, { text: "1", start: 0, end: 0, inputText: "", key: { key: "left" } }, (e) => e);
      await engine.advanceTime(FEEDBACK_HOTKEY_PAUSE_MS + 50);
      assertEnterForwards("1 + Left");

      // 4. "1" + Ctrl+A + Enter
      resetEmpty();
      hooks.onPromptEdit(engine.host, { text: "", start: 0, end: 0, inputText: "1", key: { key: "1" } }, (e) => e);
      let ctrlAForwarded = false;
      hooks.onPromptSubmitKey(engine.host, { component: "Prompt", key: "a", ctrl: true }, () => { ctrlAForwarded = true; return {}; });
      assert.equal(ctrlAForwarded, true);
      hooks.onPromptEdit(engine.host, { text: "1", start: 0, end: 0, inputText: "", key: { key: "a", ctrl: true } }, (e) => e);
      await engine.advanceTime(FEEDBACK_HOTKEY_PAUSE_MS + 50);
      assertEnterForwards("1 + Ctrl+A");

      // 5. "1" + Ctrl+J + arrow + Enter
      resetEmpty();
      hooks.onPromptEdit(engine.host, { text: "", start: 0, end: 0, inputText: "1", key: { key: "1" } }, (e) => e);
      hooks.onPromptSubmitKey(engine.host, { component: "Prompt", key: "j", ctrl: true }, (e) => e);
      hooks.onPromptEdit(engine.host, { text: "1", start: 1, end: 1, inputText: "\n", key: { key: "j", ctrl: true } }, (e) => e);
      hooks.onPromptSubmitKey(engine.host, { component: "Prompt", key: "up" }, (e) => e);
      hooks.onPromptEdit(engine.host, { text: "1\n", start: 0, end: 0, inputText: "", key: { key: "up" } }, (e) => e);
      await engine.advanceTime(FEEDBACK_HOTKEY_PAUSE_MS + 50);
      assertEnterForwards("1 + Ctrl+J + arrow");

      // 6. Paste "1" + Left/Right + Enter
      resetEmpty();
      hooks.onPromptEdit(engine.host, { text: "", start: 0, end: 0, inputText: "1" }, (e) => e);
      hooks.onPromptEdit(engine.host, { text: "1", start: 0, end: 0, inputText: "", key: { key: "left" } }, (e) => e);
      hooks.onPromptEdit(engine.host, { text: "1", start: 1, end: 1, inputText: "", key: { key: "right" } }, (e) => e);
      assertEnterForwards("Paste 1 + Left/Right");

      // 7. "1" + Escape at 80ms (no prompt.edit or prompt.change) cancels timer, flips hint, forwards Enter.
      resetEmpty();
      engine.renderInvalidations.length = 0;
      hooks.onPromptEdit(engine.host, { text: "", start: 0, end: 0, inputText: "1", key: { key: "1" } }, (e) => e);
      assert.notEqual(hooks.state.hotkeyTimer, null);
      await engine.advanceTime(80);
      let escForwarded = false;
      hooks.onPromptSubmitKey(
        engine.host,
        { component: "Prompt", key: "escape" },
        () => { escForwarded = true; return {}; },
      );
      assert.equal(escForwarded, true);
      assert.equal(hooks.state.hotkeyTimer, null);
      assert.equal(hooks.state.draftTyped, false);
      assert.deepEqual(engine.renderInvalidations, ["ui.render"]);
      await engine.advanceTime(FEEDBACK_HOTKEY_PAUSE_MS + 100);
      assertEnterForwards("1 + Escape at 80ms");

      // 8. "1" + Right at EOL at 80ms (no prompt.edit) cancels timer, flips hint, forwards Enter.
      resetEmpty();
      engine.renderInvalidations.length = 0;
      hooks.onPromptEdit(engine.host, { text: "", start: 0, end: 0, inputText: "1", key: { key: "1" } }, (e) => e);
      assert.notEqual(hooks.state.hotkeyTimer, null);
      await engine.advanceTime(80);
      let rightForwarded = false;
      hooks.onPromptSubmitKey(
        engine.host,
        { component: "Prompt", key: "right" },
        () => { rightForwarded = true; return {}; },
      );
      assert.equal(rightForwarded, true);
      assert.equal(hooks.state.hotkeyTimer, null);
      assert.equal(hooks.state.draftTyped, false);
      assert.deepEqual(engine.renderInvalidations, ["ui.render"]);
      await engine.advanceTime(FEEDBACK_HOTKEY_PAUSE_MS + 100);
      assertEnterForwards("1 + Right at EOL at 80ms");

      // 9. "1" + Meta modifier key at 80ms (no prompt.edit) cancels timer, flips hint, forwards Enter.
      resetEmpty();
      engine.renderInvalidations.length = 0;
      hooks.onPromptEdit(engine.host, { text: "", start: 0, end: 0, inputText: "1", key: { key: "1" } }, (e) => e);
      await engine.advanceTime(80);
      let metaForwarded = false;
      hooks.onPromptSubmitKey(
        engine.host,
        { component: "Prompt", key: "b", meta: true },
        () => { metaForwarded = true; return {}; },
      );
      assert.equal(metaForwarded, true);
      assert.equal(hooks.state.hotkeyTimer, null);
      assert.equal(hooks.state.draftTyped, false);
      assert.deepEqual(engine.renderInvalidations, ["ui.render"]);
      await engine.advanceTime(FEEDBACK_HOTKEY_PAUSE_MS + 100);
      assertEnterForwards("1 + Meta+B at 80ms");

      hooks.stopTimers();
    });
  });

  it("preserves draftTyped across temporary overlays for the same remind prompt while cancelling unseen auto-submit timers", async () => {
    await withTempHome("mod-feedback-overlay-hotkey", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const submitted = [];
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-overlay-hotkey",
        env: { NEXUS_TEST: "0", FIREWORKS_API_KEY: "fw_test_overlay_key" },
        fetchImpl: async (url, init) => {
          if (String(url).endsWith("/verifyApiKey")) {
            return { ok: true, status: 200, headers: { "x-fireworks-account-id": "accounts/acct-overlay" }, text: "" };
          }
          submitted.push(JSON.parse(init?.body ?? "{}"));
          return { ok: true, status: 200, headers: {}, text: '{"signals":[]}' };
        },
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      const remind = engine.getPrompt();
      assert.deepEqual(remind, { sessionId: "sess-overlay-hotkey", status: "remind" });

      // Render visible and type "1".
      hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isCollapsed: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: "remind",
        prompt: remind,
      });
      hooks.onPromptEdit(
        engine.host,
        { text: "", start: 0, end: 0, inputText: "1", key: { key: "1" } },
        (ev) => ev,
      );
      assert.equal(hooks.state.draftTyped, true);
      assert.notEqual(hooks.state.hotkeyTimer, null);

      // Temporary bannerShowing overlay hides the reminder: timer cancels so it cannot auto-submit unseen,
      // while draftTyped remains armed for the same remind prompt.
      await engine.advanceTime(80);
      hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isCollapsed: false,
        isWorking: false,
        bannerShowing: true,
        promptStatus: "remind",
        prompt: remind,
      });
      assert.equal(hooks.state.renderedPrompt, null);
      assert.equal(hooks.state.hotkeyTimer, null);
      assert.equal(hooks.state.draftTyped, true);

      await engine.advanceTime(FEEDBACK_HOTKEY_PAUSE_MS + 100);
      assert.equal(submitted.length, 0);
      assert.equal(engine.getPrompt()?.status, "remind");

      // Replacing the prompt with a different sessionId disarms draftTyped.
      hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isCollapsed: false,
        isWorking: false,
        bannerShowing: true,
        promptStatus: "remind",
        prompt: { sessionId: "sess-other", status: "remind" },
      });
      assert.equal(hooks.state.draftTyped, false);

      // Re-arm on the original prompt, hide behind temporary bannerShowing overlay, clear overlay, and press Enter.
      hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isCollapsed: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: "remind",
        prompt: remind,
      });
      hooks.onPromptEdit(
        engine.host,
        { text: "", start: 0, end: 0, inputText: "1", key: { key: "1" } },
        (ev) => ev,
      );
      assert.equal(hooks.state.draftTyped, true);
      hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isCollapsed: false,
        isWorking: false,
        bannerShowing: true,
        promptStatus: "remind",
        prompt: remind,
      });
      assert.equal(hooks.state.hotkeyTimer, null);
      assert.equal(hooks.state.draftTyped, true);

      const restored = hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isCollapsed: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: "remind",
        prompt: remind,
      });
      assert.equal(restored.canDisplayFeedback, true);
      assert.equal(restored.hasDraft, false);
      assert.equal(hooks.state.draftTyped, true);

      let forwarded = false;
      const res = hooks.onPromptSubmitKey(
        engine.host,
        { component: "Prompt", action: "chat:submit" },
        () => { forwarded = true; return {}; },
      );
      assert.deepEqual(res, {});
      assert.equal(forwarded, false);
      for (let i = 0; i < 40 && engine.getPrompt()?.status !== "rated"; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(submitted.length, 1);
      assert.equal(engine.getPrompt()?.status, "rated");
      hooks.stopTimers();
    });
  });

  it("cancels a prior flash state.clear timer before publishing a new remind banner", async () => {
    await withTempHome("mod-feedback-clear-race", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 1 } });
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-clear-race",
        env: { NEXUS_TEST: "0", FIREWORKS_API_KEY: "fw_test_clear_race_key" },
        fetchImpl: async () => ({ ok: false, status: 500, headers: {}, text: "" }),
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });

      // Trigger an error flash so state.clear is armed for FEEDBACK_ERROR_FLASH_MS.
      await hooks.handleAction(engine.host, "sess-clear-race", "good");
      assert.equal(engine.getPrompt()?.status, "error");
      assert.notEqual(hooks.state.clear, null);

      // Advance past the 20s min-gap by setting clock directly while keeping the error clear timer pending
      // on the next publish's slow writePrompt.
      const baseWritePrompt = engine.host.writePrompt;
      let advancedDuringWrite = false;
      engine.host.writePrompt = async (value) => {
        const res = await baseWritePrompt(value);
        if (value?.status === "remind" && !advancedDuringWrite) {
          advancedDuringWrite = true;
          // If state.clear was not cancelled beforehand, advancing past FEEDBACK_ERROR_FLASH_MS
          // after baseWritePrompt resolves would fire clearBanner(host) and wipe the new remind banner.
          await engine.advanceTime(feedbackMod.FEEDBACK_ERROR_FLASH_MS + 500);
        }
        return res;
      };

      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(advancedDuringWrite, true);
      assert.equal(hooks.state.clear, null);
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-clear-race", status: "remind" });
      assert.notEqual(hooks.state.watch, null);
      hooks.stopTimers();
    });

    // Also test the pre-cancel window: state.clear fires after claim persistence (before
    // publishClaimed cancels it) and suspends on host.readPrompt() while publishClaimed writes
    // the new remind prompt; the stale clearBanner must not wipe remind when it resumes.
    await withTempHome("mod-feedback-pre-cancel-race", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 1 } });
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-pre-cancel-race",
        env: { NEXUS_TEST: "0", FIREWORKS_API_KEY: "fw_test_pre_cancel_key" },
        fetchImpl: async () => ({ ok: false, status: 500, headers: {}, text: "" }),
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });

      await hooks.handleAction(engine.host, "sess-pre-cancel-race", "good");
      assert.equal(engine.getPrompt()?.status, "error");
      assert.notEqual(hooks.state.clear, null);

      let releaseStaleReadPrompt;
      const staleReadPromptBlocked = new Promise((resolve) => {
        releaseStaleReadPrompt = resolve;
      });
      let clearReadCaptured = false;
      let firedClearAfterClaimPersist = false;
      let clearArmedAtClaimPersist = false;
      const baseReadPrompt = engine.host.readPrompt;
      const baseRename = engine.host.fs.rename;

      engine.host.fs.rename = async (from, to) => {
        const res = await baseRename(from, to);
        if (!firedClearAfterClaimPersist && to.endsWith(FEEDBACK_STATE_FILE)) {
          firedClearAfterClaimPersist = true;
          clearArmedAtClaimPersist = hooks.state.clear !== null;
          engine.host.readPrompt = async () => {
            if (!clearReadCaptured) {
              clearReadCaptured = true;
              const current = await baseReadPrompt();
              await staleReadPromptBlocked;
              return current;
            }
            return baseReadPrompt();
          };
          await engine.advanceTime(feedbackMod.FEEDBACK_ERROR_FLASH_MS + 500);
        }
        return res;
      };

      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(
        firedClearAfterClaimPersist,
        true,
        "expected pre-cancel race injection to fire after claim persistence",
      );
      assert.equal(
        clearArmedAtClaimPersist,
        true,
        "expected error-flash clear timer to still be armed when claim persisted",
      );
      assert.equal(clearReadCaptured, true, "expected stale clearBanner to suspend on host.readPrompt()");
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-pre-cancel-race", status: "remind" });

      // Resume the suspended stale clearBanner; revision guard must prevent it from clearing remind.
      releaseStaleReadPrompt();
      await Promise.resolve();
      await Promise.resolve();
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-pre-cancel-race", status: "remind" });
      hooks.stopTimers();
    });
  });

  it("ignores meta and non-user prompt.submit events while allowing composer, sdk (Desktop), and bridge (Remote Control) submits to clear seen banners", async () => {
    await withTempHome("mod-feedback-submit-origin", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-submit-origin",
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-submit-origin", status: "remind" });

      hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isCollapsed: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: "remind",
        prompt: engine.getPrompt(),
      });
      hooks.onPromptEdit(
        engine.host,
        { text: "", start: 0, end: 0, inputText: "1", key: { key: "1" } },
        (ev) => ev,
      );
      assert.equal(hooks.state.draftText, "1");
      assert.equal(hooks.state.draftTyped, true);
      assert.notEqual(hooks.state.hotkeyTimer, null);

      const nonUserEvents = [
        { text: "meta injection", isMeta: true, origin: { kind: "composer" } },
        { text: "background task finished", origin: { kind: "task-notification" } },
        { text: "scheduled trigger", origin: { kind: "scheduled-trigger" } },
        { text: "peer message", origin: { kind: "peer" } },
        { text: "auto continuation", origin: { kind: "auto-continuation" } },
      ];
      for (const ev of nonUserEvents) {
        await hooks.onPromptSubmit(engine.host, ev);
        assert.equal(hooks.state.draftText, "1", `draftText preserved for ${JSON.stringify(ev)}`);
        assert.equal(hooks.state.draftTyped, true, `draftTyped preserved for ${JSON.stringify(ev)}`);
        assert.notEqual(hooks.state.hotkeyTimer, null, `hotkeyTimer preserved for ${JSON.stringify(ev)}`);
        assert.deepEqual(engine.getPrompt(), { sessionId: "sess-submit-origin", status: "remind" });
      }

      // A genuine composer submission clears draft and dismisses the rendered remind banner.
      await hooks.onPromptSubmit(engine.host, { text: "next question", isMeta: false, origin: { kind: "composer" } });
      assert.equal(hooks.state.draftText, "");
      assert.equal(hooks.state.draftTyped, false);
      assert.equal(hooks.state.hotkeyTimer, null);
      assert.equal(engine.getPrompt(), null);
      hooks.stopTimers();
    });

    // Claude Desktop (origin.kind === "sdk") and Remote Control (origin.kind === "bridge") user
    // prompts must still dismiss a rendered remind banner while preserving local terminal draftText.
    for (const [label, entrypoint, originKind] of [
      ["desktop-sdk", "claude-desktop", "sdk"],
      ["remote-bridge", "cli", "bridge"],
    ]) {
      await withTempHome(`mod-feedback-origin-${label}`, async (home) => {
        await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
        const engine = createFakeFeedbackEngine({
          home,
          now: NOW,
          sessionId: `sess-origin-${label}`,
          env: { CLAUDE_CODE_ENTRYPOINT: entrypoint },
        });
        const hooks = engine.createHooks({ random: () => 0 });
        await hooks.onSessionStart(engine.host, { waitForHint: true });
        await hooks.onTurnComplete(engine.host, { isError: false });
        await hooks.onTurnComplete(engine.host, { isError: false });
        assert.deepEqual(engine.getPrompt(), { sessionId: `sess-origin-${label}`, status: "remind" });

        hooks.onAbovePromptRender(engine.host, {
          hasSurvey: false,
          isCollapsed: false,
          isWorking: false,
          bannerShowing: false,
          promptStatus: "remind",
          prompt: engine.getPrompt(),
        });
        hooks.onPromptEdit(
          engine.host,
          { text: "", start: 0, end: 0, inputText: "draft", key: { key: "t" } },
          (ev) => ev,
        );
        assert.equal(hooks.state.draftText, "draft");

        await hooks.onPromptSubmit(engine.host, { text: "follow up", origin: { kind: originKind } });
        assert.equal(engine.getPrompt(), null, `${label} submit must clear seen remind banner`);
        assert.equal(hooks.state.draftText, "draft", `${label} submit must not wipe local terminal draft`);
        assert.equal(hooks.state.draftTyped, false);
        assert.equal(hooks.state.hotkeyTimer, null);
        hooks.stopTimers();
      });
    }
  });

  it("performs zero policy fetches and never writes feedback-state.json on claude-vscode", async () => {
    await withTempHome("mod-feedback-vscode-silent", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-vscode",
        env: {
          CLAUDE_CODE_ENTRYPOINT: "claude-vscode",
          FIREWORKS_API_KEY: "fw_vscode_key",
        },
        settings: {
          user: { env: { ANTHROPIC_API_KEY: "fw_vscode_key" } },
        },
        fetchImpl: async () => {
          throw new Error("claude-vscode must not call policySettings or verifyApiKey");
        },
      });
      const hooks = engine.createHooks({ random: () => 0 });

      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.refreshPolicy(engine.host);
      for (let i = 0; i < 6; i += 1) {
        await hooks.onTurnComplete(engine.host, { isError: false });
      }

      assert.equal(engine.fetchCalls.length, 0);
      assert.equal(engine.getHint(), "");
      assert.equal(engine.getPrompt(), null);
      const state = await readFeedbackState(home);
      assert.equal(state.lastNudgedAt, 0);
      assert.equal(state.consecutiveIgnored, 0);
      await assert.rejects(
        readFile(path.join(home, FEEDBACK_STATE_FILE), "utf8"),
        { code: "ENOENT" },
      );
      hooks.stopTimers();
    });
  });

  it("enforces live FORCE_OFF in memory on lock timeout or ENOSPC, resists stale-disk offline polls, isolates rotated keys, blocks mock bypass, and lifts on recovery", async () => {
    await withTempHome("mod-feedback-force-off-floor", async (home) => {
      const key1 = "fw_test_primary_key";
      const key2 = "fw_test_rotated_key";
      const mock = "http://127.0.0.1:8799";
      const startAt = NOW;
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });

      // Seed stale DEFAULT_ON on disk for key1 (older than 30m TTL so poll hits server).
      const scope1 = await feedbackPolicyScope(home, rewardsMod.FIREWORKS_GATEWAY_URL, key1);
      await mkdir(path.dirname(scope1.file), { recursive: true });
      const staleAt = startAt - 60 * 60_000;
      await writeFile(
        scope1.file,
        JSON.stringify({
          fingerprint: scope1.fingerprint,
          mode: "DEFAULT_ON",
          requestedAt: staleAt,
          fetchedAt: staleAt,
        }),
        "utf8",
      );

      let activeKey = key1;
      let serverBehavior = "DEFAULT_ON";
      let simulateEnospc = false;
      const engine = createFakeFeedbackEngine({
        home,
        now: startAt,
        sessionId: "sess-force-off",
        env: { NEXUS_TEST: "0" },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: async (url) => {
          if (String(url).endsWith("/verifyApiKey")) {
            return { ok: true, status: 200, headers: { "x-fireworks-account-id": "accounts/example-account" }, text: "" };
          }
          if (serverBehavior === "OFFLINE") {
            return { ok: false, status: 500, headers: {}, text: "" };
          }
          return { ok: true, status: 200, headers: {}, text: JSON.stringify({ nexusFeedbackMode: serverBehavior }) };
        },
      });
      const baseRead = engine.$.settings.read;
      engine.$.settings.read = async (arg) => {
        if (arg?.source === "user") {
          const base = await baseRead(arg);
          return { ...base, env: { ANTHROPIC_API_KEY: activeKey } };
        }
        return baseRead(arg);
      };
      const baseWrite = engine.$.fs.write;
      engine.$.fs.write = async (filePath, data, opts) => {
        if (simulateEnospc && filePath.startsWith(scope1.file) && !filePath.endsWith(".lock")) {
          throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        }
        return baseWrite(filePath, data, opts);
      };

      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);

      // Show an active survey banner, then expire the 10m watch so it sits idle on screen.
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-force-off", status: "remind" });
      hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isCollapsed: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: "remind",
        prompt: engine.getPrompt(),
      });
      await engine.advanceTime(FEEDBACK_WATCH_MAX_MS);
      await hooks.state.watchPending;
      await engine.advanceTime(FEEDBACK_WATCH_INTERVAL_MS);
      await hooks.state.watchPending;
      assert.equal(hooks.state.watch, null);
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-force-off", status: "remind" });

      // 1. Live FORCE_OFF with ENOSPC write failure immediately clears idle banner & hint, logs the failed write, and blocks nudges.
      serverBehavior = "FORCE_OFF";
      simulateEnospc = true;
      engine.logs.length = 0;
      await hooks.refreshPolicy(engine.host);
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.getHint(), "");
      assert.equal(hooks.state.renderedPrompt, null);
      assert.equal(engine.logs.length, 1);
      assert.match(engine.logs[0], /feedback policy cache persistence failed \(FORCE_OFF\):.*ENOSPC/);
      assert.equal(engine.logs[0].includes(key1), false);
      // Disk still holds the stale DEFAULT_ON because the write failed.
      assert.equal(JSON.parse(await readFile(scope1.file, "utf8")).mode, "DEFAULT_ON");

      // Subsequent turns past min-gap AND direct publishClaimed/flushPending stay blocked by the in-memory FORCE_OFF floor.
      engine.setNow((await engine.$.clock.now()) + 25 * 60_000);
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.getHint(), "");
      hooks.state.lifecycle.pendingNudge = {
        generation: hooks.state.lifecycle.generation,
        home,
        env: {},
        conversation: "sess-force-off",
        checkStartedAt: await engine.$.clock.now(),
        settingsEnabledAtStart: true,
      };
      await hooks.flushPending(engine.host);
      assert.equal(engine.getPrompt(), null);

      // 2. Subsequent offline poll (HTTP 500) falls back to stale DEFAULT_ON on disk
      //    and MUST NOT clear the in-memory FORCE_OFF floor.
      serverBehavior = "OFFLINE";
      await hooks.refreshPolicy(engine.host);
      assert.equal(engine.getHint(), "");
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);

      // 3. A loopback mock URL cannot bypass key1's in-memory FORCE_OFF floor.
      engine.setEnv("NEXUS_ULTRAFAST_MOCK_URL", mock);
      const callsBeforeMock = engine.fetchCalls.length;
      serverBehavior = "DEFAULT_ON";
      await hooks.refreshPolicy(engine.host);
      assert.equal(engine.fetchCalls.length, callsBeforeMock, "mock poll must be skipped under real-key in-memory FORCE_OFF");
      assert.equal(engine.getHint(), "");
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      engine.setEnv("NEXUS_ULTRAFAST_MOCK_URL", undefined);

      // 4. Rotating key1 -> key2 does not poison key2; rotating back to key1 still enforces key1's floor.
      activeKey = key2;
      await hooks.refreshHint(engine.host);
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);
      activeKey = key1;
      await hooks.refreshHint(engine.host);
      assert.equal(engine.getHint(), "");

      // 5. Disk recovers and server returns UNSPECIFIED -> floor lifts cleanly (local opt-in applies again).
      simulateEnospc = false;
      serverBehavior = "UNSPECIFIED";
      engine.setNow((await engine.$.clock.now()) + 2 * 60_000);
      await hooks.refreshPolicy(engine.host);
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);
      assert.equal(JSON.parse(await readFile(scope1.file, "utf8")).mode, "UNSPECIFIED");

      // 6. Lock timeout (250ms) on live FORCE_OFF also enforces floor immediately over active survey banner.
      engine.setNow((await engine.$.clock.now()) + 25 * 60_000);
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt()?.status, "remind");
      const lockNow = (await engine.$.clock.now()) + 35 * 60_000;
      engine.setNow(lockNow);
      await writeFile(
        `${scope1.file}.lock`,
        `${JSON.stringify({ token: "peer-holding-lock", createdAt: lockNow })}\n`,
        "utf8",
      );
      serverBehavior = "FORCE_OFF";
      engine.logs.length = 0;
      let lockDone = false;
      const lockRefresh = hooks.refreshPolicy(engine.host).finally(() => {
        lockDone = true;
      });
      for (let i = 0; i < 60 && !lockDone; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        await engine.advanceTime(25);
      }
      assert.equal(lockDone, true, "lock timeout refresh should settle");
      await lockRefresh;
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.getHint(), "");
      assert.equal(engine.logs.length, 1);
      assert.match(engine.logs[0], /feedback policy cache persistence failed \(FORCE_OFF\):.*ELOCKTIMEOUT/);
      assert.equal(engine.logs[0].includes(key1), false);
      await unlink(`${scope1.file}.lock`);

      // 7. Server recovery with DEFAULT_ON lifts the lock-timeout floor cleanly.
      serverBehavior = "DEFAULT_ON";
      engine.setNow((await engine.$.clock.now()) + 2 * 60_000);
      await hooks.refreshPolicy(engine.host);
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);
      assert.equal(JSON.parse(await readFile(scope1.file, "utf8")).mode, "DEFAULT_ON");

      // 8. A strictly newer peer-written post-denial policy on disk lifts an in-memory FORCE_OFF floor.
      const peerBaseNow = (await engine.$.clock.now()) + 35 * 60_000;
      engine.setNow(peerBaseNow);
      serverBehavior = "FORCE_OFF";
      simulateEnospc = true;
      await hooks.refreshPolicy(engine.host);
      assert.equal(engine.getHint(), "");
      simulateEnospc = false;
      const peerAt = peerBaseNow + 60_000;
      engine.setNow(peerAt);
      await writeFile(
        scope1.file,
        JSON.stringify({
          fingerprint: scope1.fingerprint,
          mode: "DEFAULT_ON",
          requestedAt: peerAt - 10,
          fetchedAt: peerAt,
        }),
        "utf8",
      );
      await hooks.refreshHint(engine.host);
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);

      hooks.stopTimers();
    });
  });

  it("fails closed outside mock mode when readUser() throws in refreshHint immediately after a live FORCE_OFF with a failing cache write", async () => {
    await withTempHome("mod-feedback-force-off-read-user-throws", async (home) => {
      const apiKey = "fw_test_force_off_read_user_throws";
      const startAt = NOW;
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });

      const scope = await feedbackPolicyScope(home, rewardsMod.FIREWORKS_GATEWAY_URL, apiKey);
      await mkdir(path.dirname(scope.file), { recursive: true });
      const staleAt = startAt - 60 * 60_000;
      await writeFile(
        scope.file,
        JSON.stringify({
          fingerprint: scope.fingerprint,
          mode: "DEFAULT_ON",
          requestedAt: staleAt,
          fetchedAt: staleAt,
        }),
        "utf8",
      );

      let serverMode = "DEFAULT_ON";
      let simulateEnospc = false;
      let pollReadsRemaining = 0;
      let failNextHintUserRead = false;
      let failedUserReads = 0;
      const engine = createFakeFeedbackEngine({
        home,
        now: startAt,
        sessionId: "sess-force-off-read-user",
        env: { NEXUS_TEST: "0" },
        settings: {
          user: { env: { ANTHROPIC_API_KEY: apiKey } },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: async (url) => {
          if (String(url).endsWith("/verifyApiKey")) {
            return { ok: true, status: 200, headers: { "x-fireworks-account-id": "accounts/example-account" }, text: "" };
          }
          return { ok: true, status: 200, headers: {}, text: JSON.stringify({ nexusFeedbackMode: serverMode }) };
        },
      });
      const baseRead = engine.$.settings.read;
      engine.$.settings.read = async (arg) => {
        if (arg?.source === "user") {
          if (pollReadsRemaining > 0) {
            pollReadsRemaining -= 1;
            if (pollReadsRemaining === 0) failNextHintUserRead = true;
          } else if (failNextHintUserRead) {
            failNextHintUserRead = false;
            failedUserReads += 1;
            throw new Error("simulated refreshHint user settings read failure");
          }
        }
        return baseRead(arg);
      };
      const baseWrite = engine.$.fs.write;
      engine.$.fs.write = async (filePath, data, opts) => {
        if (simulateEnospc && filePath.startsWith(scope.file) && !filePath.endsWith(".lock")) {
          throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        }
        return baseWrite(filePath, data, opts);
      };

      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);

      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-force-off-read-user", status: "remind" });
      hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isCollapsed: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: "remind",
        prompt: engine.getPrompt(),
      });
      await engine.advanceTime(FEEDBACK_WATCH_MAX_MS);
      await hooks.state.watchPending;
      await engine.advanceTime(FEEDBACK_WATCH_INTERVAL_MS);
      await hooks.state.watchPending;
      assert.equal(hooks.state.watch, null);
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-force-off-read-user", status: "remind" });
      assert.deepEqual(hooks.state.renderedPrompt, { sessionId: "sess-force-off-read-user", status: "remind" });

      serverMode = "FORCE_OFF";
      simulateEnospc = true;
      pollReadsRemaining = 1;
      engine.logs.length = 0;
      await hooks.refreshPolicy(engine.host);

      assert.equal(failedUserReads, 1);
      assert.equal(failNextHintUserRead, false);
      assert.equal(engine.logs.length, 1);
      assert.match(engine.logs[0], /feedback policy cache persistence failed \(FORCE_OFF\):.*ENOSPC/);
      assert.equal(JSON.parse(await readFile(scope.file, "utf8")).mode, "DEFAULT_ON");
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.getHint(), "");
      assert.equal(hooks.state.renderedPrompt, null);

      const fetchesBeforeKey = engine.fetchCalls.length;
      hooks.onPromptEdit(
        engine.host,
        { text: "", start: 0, end: 0, inputText: "1", key: { key: "1" } },
        (ev) => ev,
      );
      assert.equal(hooks.state.draftTyped, false);
      assert.equal(hooks.state.hotkeyTimer, null);

      let forwarded = false;
      hooks.onPromptSubmitKey(
        engine.host,
        { component: "Prompt", action: "chat:submit" },
        () => {
          forwarded = true;
          return {};
        },
      );
      assert.equal(forwarded, true);
      await engine.advanceTime(FEEDBACK_HOTKEY_PAUSE_MS + 100);
      assert.equal(engine.fetchCalls.length, fetchesBeforeKey);
      assert.equal(engine.getPrompt(), null);

      hooks.stopTimers();
    });
  });

  it("recovers from an in-memory FORCE_OFF floor after a clock rollback when a peer saves a fresh DEFAULT_ON, and redacts keys in write-failure logs", async () => {
    await withTempHome("mod-feedback-rollback-recovery", async (home) => {
      const apiKey = "fw_test_rollback_secret_key";
      await writeGlobalConfig(home, { feedback: { enabled: null, cooldownMinutes: 60 } });
      const scope = await feedbackPolicyScope(home, rewardsMod.FIREWORKS_GATEWAY_URL, apiKey);
      let serverMode = "FORCE_OFF";
      let failWriteWithKey = false;
      const startAt = NOW + 60 * 60_000;
      const engine = createFakeFeedbackEngine({
        home,
        now: startAt,
        sessionId: "sess-rollback",
        env: { NEXUS_TEST: "0" },
        settings: {
          user: { env: { ANTHROPIC_API_KEY: apiKey } },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: async (url) => {
          if (String(url).endsWith("/verifyApiKey")) {
            return { ok: true, status: 200, headers: { "x-fireworks-account-id": "accounts/acct-rollback" }, text: "" };
          }
          return { ok: true, status: 200, headers: {}, text: JSON.stringify({ nexusFeedbackMode: serverMode }) };
        },
      });
      const baseWrite = engine.$.fs.write;
      engine.$.fs.write = async (filePath, data, opts) => {
        if (failWriteWithKey && filePath.startsWith(scope.file) && !filePath.endsWith(".lock")) {
          throw Object.assign(new Error(`failed for ${apiKey}`), { code: "EACCES" });
        }
        return baseWrite(filePath, data, opts);
      };

      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });

      // 1. Write failure embeds the API key in the error message -> log line must redact it.
      failWriteWithKey = true;
      engine.logs.length = 0;
      await hooks.refreshPolicy(engine.host);
      assert.equal(engine.getHint(), "");
      assert.equal(engine.logs.length, 1);
      assert.match(engine.logs[0], /feedback policy cache persistence failed \(FORCE_OFF\): EACCES: failed for \[redacted\]/);
      assert.equal(engine.logs[0].includes(apiKey), false);

      // 2. Monotonic clock: a pre-denial or overlapping DEFAULT_ON on disk must NOT lift the floor.
      failWriteWithKey = false;
      await mkdir(path.dirname(scope.file), { recursive: true });
      await writeFile(
        scope.file,
        JSON.stringify({
          fingerprint: scope.fingerprint,
          mode: "DEFAULT_ON",
          requestedAt: startAt - 10,
          fetchedAt: startAt + 5,
        }),
        "utf8",
      );
      engine.setNow(startAt + 10);
      await hooks.refreshHint(engine.host);
      assert.equal(engine.getHint(), "");

      // 3. Clock rolls back behind the cached denial (startAt) and a peer saves a fresh DEFAULT_ON.
      //    runRefreshPolicyOnce hits the fresh disk cache without fetching and lifts the floor.
      const rolledBackAt = startAt - 30 * 60_000;
      await writeFile(
        scope.file,
        JSON.stringify({
          fingerprint: scope.fingerprint,
          mode: "DEFAULT_ON",
          requestedAt: rolledBackAt,
          fetchedAt: rolledBackAt + 1_000,
        }),
        "utf8",
      );
      engine.setNow(rolledBackAt + 2_000);
      const fetchesBeforeCacheHit = engine.fetchCalls.length;
      await hooks.refreshPolicy(engine.host);
      assert.equal(engine.fetchCalls.length, fetchesBeforeCacheHit, "fresh peer cache should satisfy refreshPolicy");
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);

      // 4. Repeat rollback recovery directly through resolveScopeFloor / refreshHint (without calling refreshPolicy).
      const secondDenialAt = rolledBackAt + 40 * 60_000;
      engine.setNow(secondDenialAt);
      serverMode = "FORCE_OFF";
      await hooks.refreshPolicy(engine.host);
      assert.equal(engine.getHint(), "");
      assert.equal(JSON.parse(await readFile(scope.file, "utf8")).mode, "FORCE_OFF");

      const secondRollbackAt = secondDenialAt - 20 * 60_000;
      await writeFile(
        scope.file,
        JSON.stringify({
          fingerprint: scope.fingerprint,
          mode: "DEFAULT_ON",
          requestedAt: secondRollbackAt,
          fetchedAt: secondRollbackAt + 500,
        }),
        "utf8",
      );
      engine.setNow(secondRollbackAt + 1_000);
      await hooks.refreshHint(engine.host);
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);

      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-rollback", status: "remind" });
      hooks.stopTimers();
    });
  });

  it("keeps an in-memory FORCE_OFF floor active after clock rollback when the pre-denial DEFAULT_ON disk entry is unchanged across effectiveSettings and runRefreshPolicyOnce", async () => {
    await withTempHome("mod-feedback-rollback-unchanged-disk", async (home) => {
      const apiKey = "fw_test_rollback_unchanged_key";
      await writeGlobalConfig(home, { feedback: { enabled: null, cooldownMinutes: 60 } });
      const scope = await feedbackPolicyScope(home, rewardsMod.FIREWORKS_GATEWAY_URL, apiKey);
      const denialAt = NOW + 60 * 60_000;
      const preDenialAt = denialAt - 35 * 60_000;
      await mkdir(path.dirname(scope.file), { recursive: true });
      await writeFile(
        scope.file,
        JSON.stringify({
          fingerprint: scope.fingerprint,
          mode: "DEFAULT_ON",
          requestedAt: preDenialAt,
          fetchedAt: preDenialAt,
        }),
        "utf8",
      );

      let serverBehavior = "FORCE_OFF";
      let failPolicyWrite = true;
      const engine = createFakeFeedbackEngine({
        home,
        now: denialAt,
        sessionId: "sess-rollback-unchanged",
        env: { NEXUS_TEST: "0" },
        settings: {
          user: { env: { ANTHROPIC_API_KEY: apiKey } },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: async (url) => {
          if (String(url).endsWith("/verifyApiKey")) {
            return { ok: true, status: 200, headers: { "x-fireworks-account-id": "accounts/acct-unchanged" }, text: "" };
          }
          if (serverBehavior === "OFFLINE") {
            return { ok: false, status: 500, headers: {}, text: "" };
          }
          return { ok: true, status: 200, headers: {}, text: JSON.stringify({ nexusFeedbackMode: serverBehavior }) };
        },
      });
      const baseWrite = engine.$.fs.write;
      engine.$.fs.write = async (filePath, data, opts) => {
        if (failPolicyWrite && filePath.startsWith(scope.file) && !filePath.endsWith(".lock")) {
          throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        }
        return baseWrite(filePath, data, opts);
      };

      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);

      // 1. Gateway returns FORCE_OFF at 11:00, write fails -> disk still holds pre-denial DEFAULT_ON (10:25).
      await hooks.refreshPolicy(engine.host);
      assert.equal(engine.getHint(), "");
      assert.equal(JSON.parse(await readFile(scope.file, "utf8")).fetchedAt, preDenialAt);

      // 2. Clock rolls back to 10:45 (behind denialAt, and within 30m TTL of preDenialAt) without replacing disk entry.
      const rolledBackAt = denialAt - 15 * 60_000;
      engine.setNow(rolledBackAt);

      // effectiveSettings / refreshHint / turns must stay suppressed.
      await hooks.refreshHint(engine.host);
      assert.equal(engine.getHint(), "");
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      assert.equal((await readFeedbackState(home)).lastNudgedAt, 0);

      // runRefreshPolicyOnce TTL cache hit returning the unchanged pre-denial DEFAULT_ON must not lift the floor.
      const fetchesBeforeCacheHit = engine.fetchCalls.length;
      await hooks.refreshPolicy(engine.host);
      assert.equal(engine.fetchCalls.length, fetchesBeforeCacheHit);
      assert.equal(engine.getHint(), "");
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);

      // runRefreshPolicyOnce offline fallback past 30m TTL (still < denialAt) must also not lift the floor.
      serverBehavior = "OFFLINE";
      engine.setNow(denialAt - 4 * 60_000);
      await hooks.refreshPolicy(engine.host);
      assert.equal(engine.getHint(), "");
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);

      // 3. A genuinely fresh peer policy written after rollback DOES lift the floor.
      const peerAt = denialAt - 3 * 60_000;
      await writeFile(
        scope.file,
        JSON.stringify({
          fingerprint: scope.fingerprint,
          mode: "DEFAULT_ON",
          requestedAt: peerAt - 500,
          fetchedAt: peerAt,
        }),
        "utf8",
      );
      engine.setNow(peerAt + 1_000);
      await hooks.refreshHint(engine.host);
      assert.equal(engine.getHint(), FEEDBACK_PROMPT_HINT);
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-rollback-unchanged", status: "remind" });
      hooks.stopTimers();
    });

    // Also verify an expired (>24h) pre-denial DEFAULT_ON resurrected by clock rollback cannot lift the floor.
    await withTempHome("mod-feedback-rollback-resurrected-expired", async (home) => {
      const apiKey = "fw_test_rollback_expired_key";
      await writeGlobalConfig(home, { feedback: { enabled: null, cooldownMinutes: 60 } });
      const scope = await feedbackPolicyScope(home, rewardsMod.FIREWORKS_GATEWAY_URL, apiKey);
      const dayMs = 24 * 60 * 60_000;
      const staleDefaultAt = NOW;
      const denialAt = staleDefaultAt + dayMs + 30 * 60_000;
      await mkdir(path.dirname(scope.file), { recursive: true });
      await writeFile(
        scope.file,
        JSON.stringify({
          fingerprint: scope.fingerprint,
          mode: "DEFAULT_ON",
          requestedAt: staleDefaultAt,
          fetchedAt: staleDefaultAt,
        }),
        "utf8",
      );

      let serverMode = "FORCE_OFF";
      const engine = createFakeFeedbackEngine({
        home,
        now: denialAt,
        sessionId: "sess-rollback-expired",
        env: { NEXUS_TEST: "0" },
        settings: {
          user: { env: { ANTHROPIC_API_KEY: apiKey } },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: async (url) => {
          if (String(url).endsWith("/verifyApiKey")) {
            return { ok: true, status: 200, headers: { "x-fireworks-account-id": "accounts/acct-expired" }, text: "" };
          }
          if (serverMode === "OFFLINE") {
            return { ok: false, status: 500, headers: {}, text: "" };
          }
          return { ok: true, status: 200, headers: {}, text: JSON.stringify({ nexusFeedbackMode: serverMode }) };
        },
      });
      const baseWrite = engine.$.fs.write;
      engine.$.fs.write = async (filePath, data, opts) => {
        if (filePath.startsWith(scope.file) && !filePath.endsWith(".lock")) {
          throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
        }
        return baseWrite(filePath, data, opts);
      };

      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.refreshPolicy(engine.host);
      assert.equal(engine.getHint(), "");

      // Roll back 1h so the 24h30m-old pre-denial DEFAULT_ON becomes 23h30m old (valid again under MAX_DEFAULT_AGE_MS).
      engine.setNow(staleDefaultAt + dayMs - 30 * 60_000);
      await hooks.refreshHint(engine.host);
      assert.equal(engine.getHint(), "");
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);

      serverMode = "OFFLINE";
      await hooks.refreshPolicy(engine.host);
      assert.equal(engine.getHint(), "");
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(engine.getPrompt(), null);
      hooks.stopTimers();
    });
  });

  it("reads each scope policy once in effectiveSettings so a peer swap from DEFAULT_ON to post-denial UNSPECIFIED never briefly enables feedback in standard or loopback mode", async () => {
    // 1. Standard mode: peer swaps DEFAULT_ON -> post-denial UNSPECIFIED right after the first read of realScope.file.
    await withTempHome("mod-feedback-split-read-standard", async (home) => {
      const apiKey = "fw_test_split_read_key";
      await writeGlobalConfig(home, { feedback: { enabled: null, cooldownMinutes: 60 } });
      const scope = await feedbackPolicyScope(home, rewardsMod.FIREWORKS_GATEWAY_URL, apiKey);
      const denialAt = NOW + 60 * 60_000;
      const staleAt = denialAt - 60 * 60_000;
      await mkdir(path.dirname(scope.file), { recursive: true });
      await writeFile(
        scope.file,
        JSON.stringify({
          fingerprint: scope.fingerprint,
          mode: "DEFAULT_ON",
          requestedAt: staleAt,
          fetchedAt: staleAt,
        }),
        "utf8",
      );

      let failPolicyWrite = true;
      const engine = createFakeFeedbackEngine({
        home,
        now: denialAt,
        sessionId: "sess-split-std",
        env: { NEXUS_TEST: "0" },
        settings: {
          user: { env: { ANTHROPIC_API_KEY: apiKey } },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: async (url) => {
          if (String(url).endsWith("/verifyApiKey")) {
            return { ok: true, status: 200, headers: { "x-fireworks-account-id": "accounts/acct-split" }, text: "" };
          }
          return { ok: true, status: 200, headers: {}, text: JSON.stringify({ nexusFeedbackMode: "FORCE_OFF" }) };
        },
      });
      const baseWrite = engine.$.fs.write;
      engine.$.fs.write = async (filePath, data, opts) => {
        if (failPolicyWrite && filePath.startsWith(scope.file) && !filePath.endsWith(".lock")) {
          throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
        }
        return baseWrite(filePath, data, opts);
      };

      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.refreshPolicy(engine.host);
      assert.equal(engine.getHint(), "");
      failPolicyWrite = false;

      const postDenialAt = denialAt + 60_000;
      engine.setNow(postDenialAt);

      let policyReads = 0;
      let swapped = false;
      const baseRead = engine.$.fs.read;
      engine.$.fs.read = async (filePath) => {
        const content = await baseRead(filePath);
        if (filePath === scope.file) {
          policyReads += 1;
          if (!swapped) {
            swapped = true;
            await writeFile(
              scope.file,
              JSON.stringify({
                fingerprint: scope.fingerprint,
                mode: "UNSPECIFIED",
                requestedAt: postDenialAt - 2_000,
                fetchedAt: postDenialAt - 1_000,
              }),
              "utf8",
            );
          }
        }
        return content;
      };

      await hooks.refreshHint(engine.host);
      assert.equal(swapped, true);
      assert.equal(policyReads, 1, "effectiveSettings must read the scope policy once");
      assert.equal(engine.getHint(), "", "must not briefly enable feedback from stale DEFAULT_ON");

      // Next turn reads post-denial UNSPECIFIED once, lifts floor, and stays disabled under local enabled: null.
      policyReads = 0;
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(policyReads, 2, "one policy read per turn");
      assert.equal(engine.getHint(), "");
      assert.equal(engine.getPrompt(), null);
      hooks.stopTimers();
    });

    // 2. Loopback / mock mode: peer swaps mockScope DEFAULT_ON -> post-denial UNSPECIFIED right after first read.
    await withTempHome("mod-feedback-split-read-loopback", async (home) => {
      const apiKey = "fw_test_split_read_real_key";
      const mock = "http://127.0.0.1:8799";
      await writeGlobalConfig(home, { feedback: { enabled: null, cooldownMinutes: 60 } });
      const realScope = await feedbackPolicyScope(home, rewardsMod.FIREWORKS_GATEWAY_URL, apiKey);
      const mockScope = await feedbackPolicyScope(home, mock, rewardsMod.MOCK_API_KEY);
      const denialAt = NOW + 60 * 60_000;
      const staleAt = denialAt - 60 * 60_000;
      await mkdir(path.dirname(mockScope.file), { recursive: true });
      await writeFile(
        realScope.file,
        JSON.stringify({
          fingerprint: realScope.fingerprint,
          mode: "UNSPECIFIED",
          requestedAt: staleAt,
          fetchedAt: staleAt,
        }),
        "utf8",
      );
      await writeFile(
        mockScope.file,
        JSON.stringify({
          fingerprint: mockScope.fingerprint,
          mode: "DEFAULT_ON",
          requestedAt: staleAt,
          fetchedAt: staleAt,
        }),
        "utf8",
      );

      let failMockWrite = true;
      const engine = createFakeFeedbackEngine({
        home,
        now: denialAt,
        sessionId: "sess-split-mock",
        env: { NEXUS_TEST: "0", NEXUS_ULTRAFAST_MOCK_URL: mock },
        settings: {
          user: { env: { ANTHROPIC_API_KEY: apiKey } },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: async (url) => {
          if (String(url).endsWith("/verifyApiKey")) {
            return { ok: true, status: 200, headers: { "x-fireworks-account-id": "accounts/acct-split-mock" }, text: "" };
          }
          return { ok: true, status: 200, headers: {}, text: JSON.stringify({ nexusFeedbackMode: "FORCE_OFF" }) };
        },
      });
      const baseWrite = engine.$.fs.write;
      engine.$.fs.write = async (filePath, data, opts) => {
        if (failMockWrite && filePath.startsWith(mockScope.file) && !filePath.endsWith(".lock")) {
          throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
        }
        return baseWrite(filePath, data, opts);
      };

      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.refreshPolicy(engine.host);
      assert.equal(engine.getHint(), "");
      failMockWrite = false;

      const postDenialAt = denialAt + 60_000;
      engine.setNow(postDenialAt);

      let mockPolicyReads = 0;
      let realPolicyReads = 0;
      let swapped = false;
      const baseRead = engine.$.fs.read;
      engine.$.fs.read = async (filePath) => {
        if (filePath === realScope.file) realPolicyReads += 1;
        const content = await baseRead(filePath);
        if (filePath === mockScope.file) {
          mockPolicyReads += 1;
          if (!swapped) {
            swapped = true;
            await writeFile(
              mockScope.file,
              JSON.stringify({
                fingerprint: mockScope.fingerprint,
                mode: "UNSPECIFIED",
                requestedAt: postDenialAt - 2_000,
                fetchedAt: postDenialAt - 1_000,
              }),
              "utf8",
            );
          }
        }
        return content;
      };

      await hooks.refreshHint(engine.host);
      assert.equal(swapped, true);
      assert.equal(mockPolicyReads, 1, "mock effectiveSettings must read mockScope policy once");
      assert.equal(realPolicyReads, 1, "mock effectiveSettings must read realScope policy once");
      assert.equal(engine.getHint(), "", "loopback mode must not briefly enable feedback from stale DEFAULT_ON");

      mockPolicyReads = 0;
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(mockPolicyReads, 2);
      assert.equal(engine.getHint(), "");
      assert.equal(engine.getPrompt(), null);
      hooks.stopTimers();
    });
  });

  it("recovers pending surveys after AbovePrompt is collapsed and cleared, without leaking quota or phantom collapsed rows", async () => {
    await withTempHome("mod-feedback-collapsed-recovery", async (home) => {
      const startAt = new Date(2026, 5, 15, 14, 0, 0, 0).getTime();
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 1 } });

      const mock = "http://127.0.0.1:8799";
      let serverMode = "DEFAULT_ON";
      const engine = createFakeFeedbackEngine({
        home,
        now: startAt,
        sessionId: "sess-collapsed-recover",
        env: {
          NEXUS_TEST: "0",
          NEXUS_ULTRAFAST_MOCK_URL: mock,
        },
        fetchImpl: async (url) => {
          if (String(url).endsWith("/verifyApiKey")) {
            return { ok: true, status: 200, headers: { "x-fireworks-account-id": "accounts/example-account" }, text: "" };
          }
          return { ok: true, status: 200, headers: {}, text: JSON.stringify({ nexusFeedbackMode: serverMode }) };
        },
      });

      const uiInvalidations = [];
      let controller = null;
      const { register } = await loadRegisterModule({
        atom: (id, initial) => {
          if (!engine.atoms.has(id.key)) engine.atoms.set(id.key, initial);
          return id;
        },
        read: async (_$, id) => engine.atoms.get(id.key),
        update: async (_$, id, fn) => {
          const next = fn(engine.atoms.get(id.key));
          engine.atoms.set(id.key, next);
          return next;
        },
        createFeedbackHooks: (deps) => {
          controller = createFeedbackHooks({ ...deps, random: () => 0 });
          return controller;
        },
      });

      const handlers = new Map();
      register((event, matcherOrHandler, maybeHandler) => {
        if (typeof matcherOrHandler === "function") {
          handlers.set(event, matcherOrHandler);
        } else if (event === "ui.render" && matcherOrHandler?.component === "AbovePrompt") {
          handlers.set("ui.render:AbovePrompt", maybeHandler);
        }
      });

      const render$ = {
        ...engine.$,
        prompt: {
          fill: async () => ({ isFilled: true }),
        },
        ui: {
          ...engine.$.ui,
          resolve: () => ({ Box: "Box", Text: "Text", Button: "Button" }),
          invalidate: (event) => {
            uiInvalidations.push(event);
          },
        },
      };
      const host = {
        ...engine.host,
        ui: {
          invalidateRender() {
            uiInvalidations.push("ui.render");
          },
        },
      };
      const nextSentinel = { kind: "passthrough-empty" };
      const renderAbovePrompt = (props) => handlers.get("ui.render:AbovePrompt")(
        render$,
        { props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 4, bodyColumns: 80, ...props } },
        () => nextSentinel,
      );

      await controller.onSessionStart(host, { waitForHint: true });
      await controller.refreshPolicy(host);

      // Survey #1 fires on turn 2 and renders visible.
      await controller.onTurnComplete(host, { isError: false });
      await controller.onTurnComplete(host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-collapsed-recover", status: "remind" });
      const survey1Tree = await renderAbovePrompt({ isCollapsed: false });
      assert.equal(survey1Tree.type, "Box");
      assert.equal(controller.state.lifecycle.renderedPromptId, controller.state.lifecycle.activePromptId);
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 1);

      // User collapses the band, then submits a normal prompt -> Survey #1 clears to 0 rows.
      const collapsedSurvey1Tree = await renderAbovePrompt({ isCollapsed: true });
      assert.equal(collapsedSurvey1Tree.type, "Box");
      await controller.onPromptSubmit(host, { text: "continue", origin: { kind: "composer" } });
      assert.equal(engine.getPrompt(), null);
      assert.equal(await renderAbovePrompt({ isCollapsed: true }), nextSentinel);

      // Completing 2 Auto turns INSIDE the 20s min-gap must not stash pendingNudge or render a phantom collapsed row.
      uiInvalidations.length = 0;
      engine.setNow(startAt + 5_000);
      await controller.onTurnComplete(host, { isError: false });
      await controller.onTurnComplete(host, { isError: false });
      assert.equal(controller.state.lifecycle.pendingNudge, null);
      assert.deepEqual(uiInvalidations, []);
      assert.equal(await renderAbovePrompt({ isCollapsed: true }), nextSentinel);
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 1);

      // Collapsing mid-claim inside the 20s min-gap (during publishClaimed's readPrompt) must
      // also not requeue pendingNudge or render a phantom collapsed row.
      await renderAbovePrompt({ isCollapsed: false });
      uiInvalidations.length = 0;
      let collapsedDuringIneligiblePublish = false;
      let readPromptCount = 0;
      const baseReadPrompt = host.readPrompt;
      host.readPrompt = async () => {
        if (controller.state.checking && controller.state.feedback.turnsSinceSurvey >= 2) {
          readPromptCount += 1;
          // Call 1 is maybeNudge's prompt check; call 2 is inside publishClaimed.
          if (readPromptCount === 2 && !collapsedDuringIneligiblePublish) {
            collapsedDuringIneligiblePublish = true;
            await renderAbovePrompt({ isCollapsed: true });
          }
        }
        return baseReadPrompt();
      };
      engine.setNow(startAt + 10_000);
      await controller.onTurnComplete(host, { isError: false });
      host.readPrompt = baseReadPrompt;
      assert.equal(collapsedDuringIneligiblePublish, true);
      assert.equal(controller.state.lifecycle.pendingNudge, null);
      assert.deepEqual(uiInvalidations, []);
      assert.equal(await renderAbovePrompt({ isCollapsed: true }), nextSentinel);

      // Once past the 20s min-gap, collapsing mid-claim on an eligible turn requeues pendingNudge
      // and invalidates ui.render without persisting quota.
      await renderAbovePrompt({ isCollapsed: false });
      uiInvalidations.length = 0;
      let collapsedMidEligibleClaim = false;
      const baseFsRead = engine.$.fs.read;
      engine.$.fs.read = async (filePath) => {
        const res = await baseFsRead(filePath);
        if (!collapsedMidEligibleClaim && filePath.endsWith(FEEDBACK_STATE_FILE)) {
          collapsedMidEligibleClaim = true;
          await renderAbovePrompt({ isCollapsed: true });
        }
        return res;
      };
      engine.setNow(startAt + 25_000);
      await controller.onTurnComplete(host, { isError: false });
      engine.$.fs.read = baseFsRead;
      assert.equal(collapsedMidEligibleClaim, true);
      assert.equal(engine.getPrompt(), null);
      assert.ok(controller.state.lifecycle.pendingNudge);
      assert.deepEqual(uiInvalidations, ["ui.render"]);
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 1);
      assert.equal((await readFeedbackState(home)).lastNudgedAt, startAt);

      // Direct onAbovePromptRender reports collapsedPending: true while collapsed and idle, false while working or behind a survey.
      const collapsedStatus = controller.onAbovePromptRender(host, {
        hasSurvey: false,
        isCollapsed: true,
        isWorking: false,
        bannerShowing: false,
        promptStatus: null,
        prompt: null,
      });
      assert.equal(collapsedStatus.collapsedPending, true);
      assert.equal(collapsedStatus.canDisplayFeedback, false);
      assert.equal(collapsedStatus.shouldCommitPending, false);
      assert.equal(
        controller.onAbovePromptRender(host, {
          hasSurvey: false,
          isCollapsed: true,
          isWorking: true,
          bannerShowing: false,
          promptStatus: null,
          prompt: null,
        }).collapsedPending,
        false,
      );
      assert.equal(
        controller.onAbovePromptRender(host, {
          hasSurvey: true,
          isCollapsed: true,
          isWorking: false,
          bannerShowing: false,
          promptStatus: null,
          prompt: null,
        }).collapsedPending,
        false,
      );

      // register.tsx AbovePrompt returns a non-null collapsed row while idle, and passes through while working.
      assert.equal(await renderAbovePrompt({ isCollapsed: true, isWorking: true }), nextSentinel);
      const collapsedPendingTree = await renderAbovePrompt({ isCollapsed: true, isWorking: false });
      assert.notEqual(collapsedPendingTree, nextSentinel);
      assert.equal(collapsedPendingTree.type, "Box");
      assert.equal(renderJsxText(collapsedPendingTree), `  ${FEEDBACK_BANNER_HEADLINE}`);
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 1);

      // Expanding transitions cleanly: no duplicate headline before commit, then commits and renders Survey #2.
      const expandTransition = await renderAbovePrompt({ isCollapsed: false, isWorking: false });
      assert.equal(expandTransition, nextSentinel);
      await engine.advanceTime(0);
      await controller.state.pendingCommit;
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-collapsed-recover", status: "remind" });
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 2);
      const survey2Tree = await renderAbovePrompt({ isCollapsed: false, isWorking: false });
      assert.equal(survey2Tree.type, "Box");
      assert.equal(renderJsxText(survey2Tree.children[0]), `  ${FEEDBACK_BANNER_HEADLINE}`);
      assert.equal(survey2Tree.children[1].children.filter((child) => child.type === "Button").length, 3);

      // Clearing pendingNudge while collapsed via prompt submit, /clear, dismiss, and FORCE_OFF
      // each invalidates render so the collapsed row disappears cleanly.
      const armCollapsedPending = async (nextAt) => {
        await renderAbovePrompt({ isCollapsed: true });
        await controller.onPromptSubmit(host, { text: "clear active", origin: { kind: "composer" } });
        assert.equal(engine.getPrompt(), null);
        uiInvalidations.length = 0;
        engine.setNow(nextAt);
        await controller.onTurnComplete(host, { isError: false });
        await controller.onTurnComplete(host, { isError: false });
        assert.ok(controller.state.lifecycle.pendingNudge);
        assert.deepEqual(uiInvalidations, ["ui.render"]);
        const tree = await renderAbovePrompt({ isCollapsed: true });
        assert.equal(tree.type, "Box");
        uiInvalidations.length = 0;
      };

      // 1. User prompt submission clears collapsed pending row.
      await armCollapsedPending(startAt + 50_000);
      await controller.onPromptSubmit(host, { text: "next prompt", origin: { kind: "composer" } });
      assert.equal(controller.state.lifecycle.pendingNudge, null);
      assert.deepEqual(uiInvalidations, ["ui.render"]);
      assert.equal(await renderAbovePrompt({ isCollapsed: true }), nextSentinel);

      // 2. /clear clears collapsed pending row.
      await armCollapsedPending(startAt + 55_000);
      await controller.onSessionEnd(host, { reason: "clear" });
      assert.equal(controller.state.lifecycle.pendingNudge, null);
      assert.deepEqual(uiInvalidations, ["ui.render"]);
      assert.equal(await renderAbovePrompt({ isCollapsed: true }), nextSentinel);

      // 3. Explicit dismiss clears collapsed pending row.
      await armCollapsedPending(startAt + 60_000);
      await controller.handleAction(host, "sess-collapsed-recover", "dismiss");
      assert.equal(controller.state.lifecycle.pendingNudge, null);
      assert.deepEqual(uiInvalidations, ["ui.render"]);
      assert.equal(await renderAbovePrompt({ isCollapsed: true }), nextSentinel);

      // 4. Live FORCE_OFF clears collapsed pending row.
      await armCollapsedPending(startAt + 90_000);
      serverMode = "FORCE_OFF";
      await controller.refreshPolicy(host);
      assert.equal(controller.state.lifecycle.pendingNudge, null);
      assert.deepEqual(uiInvalidations, ["ui.render"]);
      assert.equal(await renderAbovePrompt({ isCollapsed: true }), nextSentinel);

      controller.stopTimers();
    });
  });

  it("serializes writePrompt and clearBanner so a later clearBanner wins over an in-flight writePrompt from null or CAS retry state", async () => {
    // Scenario 1: From null state, writePrompt suspends before committing while clearBanner runs.
    await withTempHome("mod-feedback-reverse-race-null", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 1 } });
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-rev-null",
      });
      const baseWritePrompt = engine.host.writePrompt;
      const writeEntered = Promise.withResolvers();
      const releaseWrite = Promise.withResolvers();
      let pausedFirstRemind = false;
      engine.host.writePrompt = async (value) => {
        if (value?.status === "remind" && !pausedFirstRemind) {
          pausedFirstRemind = true;
          writeEntered.resolve();
          await releaseWrite.promise;
        }
        return baseWritePrompt(value);
      };

      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.onTurnComplete(engine.host, { isError: false });

      const turn2 = hooks.onTurnComplete(engine.host, { isError: false });
      await writeEntered.promise;
      assert.equal(engine.getPrompt(), null);

      // Trigger clearBanner (as FORCE_OFF / /clear / dismiss does) while writePrompt is still suspended.
      const clearPromise = hooks.clearBanner(engine.host);
      releaseWrite.resolve();
      await Promise.all([turn2, clearPromise]);

      assert.equal(engine.getPrompt(), null);
      assert.equal(hooks.state.lifecycle.activePromptId, 0);
      assert.equal(hooks.state.renderedPrompt, null);
      hooks.stopTimers();
    });

    // Scenario 2: From non-null state with versioned CAS retry update(), serialized clearBanner
    // prevents a concurrent CAS miss/retry from overwriting null back to remind.
    await withTempHome("mod-feedback-reverse-race-cas", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 1 } });
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-rev-cas",
      });

      let atomVersion = 1;
      let atomValue = { sessionId: "sess-rev-cas", status: "error", message: "try again" };
      let casRetries = 0;
      const writeGetDone = Promise.withResolvers();
      const releaseWriteSet = Promise.withResolvers();
      let pausedRemindCas = false;

      engine.host.readPrompt = async () => atomValue;
      engine.host.writePrompt = async (nextValue) => {
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const observedVersion = atomVersion;
          if (nextValue?.status === "remind" && !pausedRemindCas) {
            pausedRemindCas = true;
            writeGetDone.resolve();
            await releaseWriteSet.promise;
          }
          if (atomVersion === observedVersion) {
            atomValue = nextValue;
            atomVersion += 1;
            return atomValue;
          }
          casRetries += 1;
        }
        throw new Error("CAS retry limit exceeded");
      };

      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onTurnComplete(engine.host, { isError: false });

      const turn2 = hooks.onTurnComplete(engine.host, { isError: false });
      await writeGetDone.promise;

      const clearPromise = hooks.clearBanner(engine.host);
      // Let clearBanner run its synchronous setup and queue behind the in-flight writePrompt.
      await Promise.resolve();
      await Promise.resolve();
      releaseWriteSet.resolve();
      await Promise.all([turn2, clearPromise]);

      assert.equal(casRetries, 0);
      assert.equal(atomValue, null);
      assert.equal(hooks.state.lifecycle.activePromptId, 0);
      hooks.stopTimers();
    });
  });

  it("preserves concurrent ratings saved after lock takeover when a reminder claim is canceled during persistence (with or without fs.rename)", async () => {
    // 1. Rename-free versioned host: conditional rollback enforces ifVersion at write time and
    //    falls back to selective merge rollback under a fresh lock when a peer takes over and rates.
    await withTempHome("mod-feedback-takeover-versioned", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const prevNudgedAt = NOW - 30 * 60_000;
      const stateFilePath = path.join(home, FEEDBACK_STATE_FILE);
      await mkdir(path.dirname(stateFilePath), { recursive: true });
      await writeFile(
        stateFilePath,
        `${JSON.stringify({
          ratedTimestamps: [],
          consecutiveIgnored: 1,
          backoffUntil: 0,
          lastNudgedAt: prevNudgedAt,
          sessions: {},
        })}\n`,
        "utf8",
      );

      let clockNow = NOW;
      const ratedAt = NOW + FEEDBACK_STATE_LOCK_STALE_MS + 1_000;
      const baseFs = makeDiskModFs();
      const noRenameBaseFs = {
        read: baseFs.read,
        write: baseFs.write,
        stat: baseFs.stat,
        remove: baseFs.remove,
        exists: baseFs.exists,
      };
      const lifecycle = newFeedbackLifecycle();
      const session = newFeedbackSession(() => 0);
      session.autoTurns = 2;
      session.turnsSinceSurvey = 2;

      let stateWrites = 0;
      const conditionalVersions = [];
      let peerRated = false;
      const takeoverFs = {
        ...noRenameBaseFs,
        async write(filePath, data, options) {
          if (filePath.endsWith(FEEDBACK_STATE_FILE) && options?.ifVersion !== undefined) {
            conditionalVersions.push(options.ifVersion);
          }
          const res = await noRenameBaseFs.write(filePath, data, options);
          if (filePath.endsWith(FEEDBACK_STATE_FILE)) {
            stateWrites += 1;
            if (stateWrites === 1 && !peerRated) {
              peerRated = true;
              clockNow = ratedAt;
              lifecycle.isCollapsed = true;
              const ok = await persistModFeedbackRated({
                fs: noRenameBaseFs,
                home,
                sessionId: "sess-takeover-ver",
                grade: "good",
                now: ratedAt,
                clock: () => clockNow,
                sleep: async () => {},
              });
              assert.equal(ok, true, "peer rating must reclaim expired lock and persist");
            }
          }
          return res;
        },
      };

      const outcome = await claimAndPersistFeedbackPrompt({
        fs: takeoverFs,
        home,
        conversation: "sess-takeover-ver",
        generation: lifecycle.generation,
        lifecycle,
        session,
        checkStartedAt: NOW,
        settingsEnabledAtStart: true,
        now: () => NOW,
        clock: () => clockNow,
        sleep: async () => {},
        resetSession: false,
      });

      assert.equal(peerRated, true);
      assert.equal(conditionalVersions.length, 1, "rollback must attempt a conditional ifVersion write");
      assert.ok(conditionalVersions[0] > 0);
      assert.equal(outcome.kind, "none");
      assert.equal(outcome.persisted, false);
      assert.equal(outcome.suppressed, true);
      assert.equal(outcome.revertFailed, undefined);

      const finalState = await readFeedbackState(home);
      assert.deepEqual(finalState.ratedTimestamps, [ratedAt]);
      assert.equal(finalState.consecutiveIgnored, 0);
      assert.equal(finalState.backoffUntil, 0);
      assert.equal(finalState.lastNudgedAt, prevNudgedAt);
      assert.deepEqual(finalState.sessions["sess-takeover-ver"], {
        nudgedAt: 0,
        ratedAt,
        grade: "good",
      });
    });

    // 2. Rename-capable host: avoids blind rename-overwrite on rollback and uses selective merge
    //    rollback under a fresh lock so a peer rating saved after lock expiry survives intact.
    await withTempHome("mod-feedback-takeover-rename", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const prevNudgedAt = NOW - 30 * 60_000;
      const stateFilePath = path.join(home, FEEDBACK_STATE_FILE);
      await mkdir(path.dirname(stateFilePath), { recursive: true });
      await writeFile(
        stateFilePath,
        `${JSON.stringify({
          ratedTimestamps: [],
          consecutiveIgnored: 2,
          backoffUntil: 0,
          lastNudgedAt: prevNudgedAt,
          sessions: {},
        })}\n`,
        "utf8",
      );

      let clockNow = NOW;
      const ratedAt = NOW + FEEDBACK_STATE_LOCK_STALE_MS + 1_000;
      const baseFs = makeDiskModFs();
      const lifecycle = newFeedbackLifecycle();
      const session = newFeedbackSession(() => 0);
      session.autoTurns = 2;
      session.turnsSinceSurvey = 2;

      let peerRated = false;
      const takeoverFs = {
        ...baseFs,
        async rename(from, to) {
          const res = await baseFs.rename(from, to);
          if (to.endsWith(FEEDBACK_STATE_FILE) && !peerRated) {
            peerRated = true;
            clockNow = ratedAt;
            lifecycle.isCollapsed = true;
            const ok = await persistModFeedbackRated({
              fs: baseFs,
              home,
              sessionId: "sess-peer-terminal",
              grade: "good",
              now: ratedAt,
              clock: () => clockNow,
              sleep: async () => {},
            });
            assert.equal(ok, true, "second terminal must reclaim expired lock and save rating");
          }
          return res;
        },
      };

      const outcome = await claimAndPersistFeedbackPrompt({
        fs: takeoverFs,
        home,
        conversation: "sess-takeover-rename",
        generation: lifecycle.generation,
        lifecycle,
        session,
        checkStartedAt: NOW,
        settingsEnabledAtStart: true,
        now: () => NOW,
        clock: () => clockNow,
        sleep: async () => {},
        resetSession: false,
      });

      assert.equal(peerRated, true);
      assert.equal(outcome.kind, "none");
      assert.equal(outcome.persisted, false);
      assert.equal(outcome.suppressed, true);
      assert.equal(outcome.revertFailed, undefined);

      const finalState = await readFeedbackState(home);
      assert.deepEqual(finalState.ratedTimestamps, [ratedAt]);
      assert.equal(finalState.consecutiveIgnored, 0);
      assert.equal(finalState.backoffUntil, 0);
      assert.equal(finalState.lastNudgedAt, prevNudgedAt);
      assert.equal(finalState.sessions["sess-takeover-rename"], undefined);
      assert.deepEqual(finalState.sessions["sess-peer-terminal"], {
        nudgedAt: 0,
        ratedAt,
        grade: "good",
      });
    });
  });

  it("reports revertFailed, logs diagnostics, and preserves deferred reminders across failed in-lock, post-lock, and publishClaimed rollbacks", async () => {
    // 1. Failed in-lock conditional rollback (2nd state write throws ENOSPC or returns isSet: false).
    for (const failureKind of ["throw", "not-set"]) {
      await withTempHome(`mod-feedback-inlock-revert-fail-${failureKind}`, async (home) => {
        await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
        const engine = createFakeFeedbackEngine({
          home,
          now: NOW,
          sessionId: `sess-inlock-${failureKind}`,
          omitFsRename: true,
        });
        const hooks = engine.createHooks({ random: () => 0 });
        await hooks.onSessionStart(engine.host, { waitForHint: true });
        await hooks.onTurnComplete(engine.host, { isError: false });

        let stateWriteCount = 0;
        let failRollbackWrite = true;
        const baseWrite = engine.$.fs.write;
        engine.$.fs.write = async (filePath, data, opts) => {
          if (filePath.endsWith(FEEDBACK_STATE_FILE)) {
            stateWriteCount += 1;
            if (stateWriteCount === 1) {
              const res = await baseWrite(filePath, data, opts);
              hooks.onAbovePromptRender(engine.host, {
                hasSurvey: false,
                isCollapsed: true,
                isWorking: false,
                bannerShowing: false,
                promptStatus: null,
                prompt: null,
              });
              return res;
            }
            if (failRollbackWrite) {
              if (failureKind === "throw") {
                throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
              }
              return { isSet: false, version: opts?.ifVersion };
            }
          }
          return baseWrite(filePath, data, opts);
        };

        engine.logs.length = 0;
        await hooks.onTurnComplete(engine.host, { isError: false });
        assert.equal(stateWriteCount, 2);
        assert.equal(engine.getPrompt(), null);
        assert.equal(engine.logs.length, 1);
        assert.match(engine.logs[0], /feedback reminder claim rollback failed/);
        assert.ok(hooks.state.lifecycle.pendingNudge, "failed in-lock rollback must still requeue pendingNudge");
        assert.equal(hooks.state.lifecycle.pendingNudge.claim?.claimedAt, NOW);
        assert.equal((await readFeedbackState(home)).lastNudgedAt, NOW);

        // Reopening inside the 20m min-gap must publish the deferred reminder instead of blocking on NOW.
        failRollbackWrite = false;
        const reopenedAt = NOW + 5_000;
        engine.setNow(reopenedAt);
        const expand = hooks.onAbovePromptRender(engine.host, {
          hasSurvey: false,
          isCollapsed: false,
          isWorking: false,
          bannerShowing: false,
          promptStatus: null,
          prompt: null,
        });
        assert.equal(expand.shouldCommitPending, true);
        await engine.advanceTime(0);
        await hooks.state.pendingCommit;
        assert.deepEqual(engine.getPrompt(), { sessionId: `sess-inlock-${failureKind}`, status: "remind" });
        assert.equal(hooks.state.lifecycle.pendingNudge, null);
        assert.equal((await readFeedbackState(home)).lastNudgedAt, reopenedAt);
        assert.equal((await readFeedbackState(home)).consecutiveIgnored, 1);
        hooks.stopTimers();
      });
    }

    // 2. Direct claimAndPersistFeedbackPrompt returns revertFailed: true and claim on failed post-lock rollback.
    await withTempHome("mod-feedback-postlock-revert-fail-direct", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const baseFs = makeDiskModFs();
      const lifecycle = newFeedbackLifecycle();
      const session = newFeedbackSession(() => 0);
      session.autoTurns = 2;
      session.turnsSinceSurvey = 2;

      let stateRenames = 0;
      let collapsedAfterLockRelease = false;
      const failPostLockFs = {
        ...baseFs,
        async remove(filePath, options) {
          const res = await baseFs.remove(filePath, options);
          if (!collapsedAfterLockRelease && filePath.endsWith(".lock") && stateRenames === 1) {
            collapsedAfterLockRelease = true;
            lifecycle.isCollapsed = true;
          }
          return res;
        },
        async write(filePath, data, options) {
          if (stateRenames >= 1 && filePath.includes(FEEDBACK_STATE_FILE) && !filePath.endsWith(".lock")) {
            throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
          }
          return baseFs.write(filePath, data, options);
        },
        async rename(from, to) {
          const res = await baseFs.rename(from, to);
          if (to.endsWith(FEEDBACK_STATE_FILE)) stateRenames += 1;
          return res;
        },
      };

      const outcome = await claimAndPersistFeedbackPrompt({
        fs: failPostLockFs,
        home,
        conversation: "sess-postlock-fail",
        generation: lifecycle.generation,
        lifecycle,
        session,
        checkStartedAt: NOW,
        settingsEnabledAtStart: true,
        now: () => NOW,
        clock: () => NOW,
        sleep: async () => {},
        resetSession: false,
      });

      assert.equal(collapsedAfterLockRelease, true);
      assert.equal(outcome.kind, "none");
      assert.equal(outcome.persisted, false);
      assert.equal(outcome.suppressed, true);
      assert.equal(outcome.revertFailed, true);
      assert.equal(outcome.claim?.claimedAt, NOW);
      assert.equal(outcome.claim?.sessionId, "sess-postlock-fail");
    });

    // 3. Failed post-lock selective rollback via hooks (collapse during fs.rename, 2nd state write throws).
    await withTempHome("mod-feedback-postlock-selective-fail", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-postlock-hooks",
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.onTurnComplete(engine.host, { isError: false });

      let collapsed = false;
      let failRevertWrite = true;
      const baseRename = engine.$.fs.rename;
      const baseWrite = engine.$.fs.write;
      engine.$.fs.rename = async (from, to) => {
        const res = await baseRename(from, to);
        if (!collapsed && to.endsWith(FEEDBACK_STATE_FILE)) {
          collapsed = true;
          hooks.onAbovePromptRender(engine.host, {
            hasSurvey: false,
            isCollapsed: true,
            isWorking: false,
            bannerShowing: false,
            promptStatus: null,
            prompt: null,
          });
        }
        return res;
      };
      engine.$.fs.write = async (filePath, data, opts) => {
        if (collapsed && failRevertWrite && filePath.includes(FEEDBACK_STATE_FILE) && !filePath.endsWith(".lock")) {
          throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
        }
        return baseWrite(filePath, data, opts);
      };

      engine.logs.length = 0;
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(collapsed, true);
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.logs.length, 1);
      assert.match(engine.logs[0], /feedback reminder claim rollback failed/);
      assert.ok(hooks.state.lifecycle.pendingNudge?.claim);

      failRevertWrite = false;
      engine.setNow(NOW + 4_000);
      hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isCollapsed: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: null,
        prompt: null,
      });
      await engine.advanceTime(0);
      await hooks.state.pendingCommit;
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-postlock-hooks", status: "remind" });
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 1);
      hooks.stopTimers();
    });

    // 4. Failed publishClaimed revertClaim rollback (collapse after claim returns, before writePrompt).
    await withTempHome("mod-feedback-publish-revert-fail", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-publish-revert-fail",
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.onTurnComplete(engine.host, { isError: false });

      let collapsedInPublish = false;
      let failRevertWrite = true;
      const baseSessionId = engine.host.session.id;
      const baseWrite = engine.$.fs.write;
      engine.host.session.id = async () => {
        const persisted = await readFeedbackState(home);
        if (!collapsedInPublish && persisted.lastNudgedAt === NOW) {
          collapsedInPublish = true;
          hooks.onAbovePromptRender(engine.host, {
            hasSurvey: false,
            isCollapsed: true,
            isWorking: false,
            bannerShowing: false,
            promptStatus: null,
            prompt: null,
          });
        }
        return baseSessionId();
      };
      engine.$.fs.write = async (filePath, data, opts) => {
        if (collapsedInPublish && failRevertWrite && filePath.includes(FEEDBACK_STATE_FILE) && !filePath.endsWith(".lock")) {
          return { isSet: false };
        }
        return baseWrite(filePath, data, opts);
      };

      engine.logs.length = 0;
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.equal(collapsedInPublish, true);
      assert.equal(engine.getPrompt(), null);
      assert.equal(engine.logs.length, 1);
      assert.match(engine.logs[0], /feedback reminder claim rollback failed/);
      assert.ok(hooks.state.lifecycle.pendingNudge?.claim);

      // Reopening still shows the reminder even if disk remains unwritable during refreshPublishedAt.
      engine.setNow(NOW + 6_000);
      hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isCollapsed: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: null,
        prompt: null,
      });
      await engine.advanceTime(0);
      await hooks.state.pendingCommit;
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-publish-revert-fail", status: "remind" });
      assert.equal(hooks.state.lifecycle.pendingNudge, null);
      failRevertWrite = false;
      hooks.stopTimers();
    });
  });

  it("invalidates in-flight claims and suppressed rollbacks on user onPromptSubmit without requeuing or publishing reminders", async () => {
    // 1. User submits during a suppressed claim's rollback inside claimAndPersistFeedbackPrompt.
    await withTempHome("mod-feedback-submit-during-claim-rollback", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-submit-claim-rb",
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.onTurnComplete(engine.host, { isError: false });

      let collapsed = false;
      let pausedRollback = false;
      const rollbackEntered = Promise.withResolvers();
      const releaseRollback = Promise.withResolvers();
      const baseRename = engine.$.fs.rename;
      engine.$.fs.rename = async (from, to) => {
        if (collapsed && !pausedRollback && to.endsWith(FEEDBACK_STATE_FILE)) {
          pausedRollback = true;
          rollbackEntered.resolve();
          await releaseRollback.promise;
        }
        const res = await baseRename(from, to);
        if (!collapsed && to.endsWith(FEEDBACK_STATE_FILE)) {
          collapsed = true;
          hooks.onAbovePromptRender(engine.host, {
            hasSurvey: false,
            isCollapsed: true,
            isWorking: false,
            bannerShowing: false,
            promptStatus: null,
            prompt: null,
          });
        }
        return res;
      };

      const turn2 = hooks.onTurnComplete(engine.host, { isError: false });
      await rollbackEntered.promise;

      await hooks.onPromptSubmit(engine.host, { text: "next prompt", origin: { kind: "composer" } });
      releaseRollback.resolve();
      await turn2;

      assert.equal(hooks.state.lifecycle.pendingNudge, null);
      assert.equal(hooks.state.pendingTimer, null);
      assert.equal(engine.getPrompt(), null);
      assert.equal((await readFeedbackState(home)).lastNudgedAt, 0);
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 0);

      // Re-expanding must not schedule or publish the canceled reminder.
      const reexpanded = hooks.onAbovePromptRender(engine.host, {
        hasSurvey: false,
        isCollapsed: false,
        isWorking: false,
        bannerShowing: false,
        promptStatus: null,
        prompt: null,
      });
      assert.equal(reexpanded.shouldCommitPending, false);
      await engine.advanceTime(0);
      await hooks.state.pendingCommit;
      assert.equal(engine.getPrompt(), null);
      hooks.stopTimers();
    });

    // 2. User submits during publishClaimed's own revertClaim rollback.
    await withTempHome("mod-feedback-submit-during-publish-rollback", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-submit-pub-rb",
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.onTurnComplete(engine.host, { isError: false });

      let collapsedInPublish = false;
      let pausedRollback = false;
      const rollbackEntered = Promise.withResolvers();
      const releaseRollback = Promise.withResolvers();
      const baseSessionId = engine.host.session.id;
      const baseRename = engine.$.fs.rename;
      engine.host.session.id = async () => {
        const persisted = await readFeedbackState(home);
        if (!collapsedInPublish && persisted.lastNudgedAt === NOW) {
          collapsedInPublish = true;
          hooks.onAbovePromptRender(engine.host, {
            hasSurvey: false,
            isCollapsed: true,
            isWorking: false,
            bannerShowing: false,
            promptStatus: null,
            prompt: null,
          });
        }
        return baseSessionId();
      };
      engine.$.fs.rename = async (from, to) => {
        if (collapsedInPublish && !pausedRollback && to.endsWith(FEEDBACK_STATE_FILE)) {
          pausedRollback = true;
          rollbackEntered.resolve();
          await releaseRollback.promise;
        }
        return baseRename(from, to);
      };

      const turn2 = hooks.onTurnComplete(engine.host, { isError: false });
      await rollbackEntered.promise;

      await hooks.onPromptSubmit(engine.host, { text: "continue", origin: { kind: "composer" } });
      releaseRollback.resolve();
      await turn2;

      assert.equal(hooks.state.lifecycle.pendingNudge, null);
      assert.equal(hooks.state.pendingTimer, null);
      assert.equal(engine.getPrompt(), null);
      assert.equal((await readFeedbackState(home)).lastNudgedAt, 0);
      hooks.stopTimers();
    });

    // 3. User submits while an unsuppressed claim write is in flight -> claim is reverted, never published.
    await withTempHome("mod-feedback-submit-during-active-claim", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-submit-active",
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.onTurnComplete(engine.host, { isError: false });

      let pausedAfterClaim = false;
      const claimPersisted = Promise.withResolvers();
      const releaseClaim = Promise.withResolvers();
      const baseSessionId = engine.host.session.id;
      engine.host.session.id = async () => {
        const persisted = await readFeedbackState(home);
        if (!pausedAfterClaim && persisted.lastNudgedAt === NOW) {
          pausedAfterClaim = true;
          claimPersisted.resolve();
          await releaseClaim.promise;
        }
        return baseSessionId();
      };

      const turn2 = hooks.onTurnComplete(engine.host, { isError: false });
      await claimPersisted.promise;

      await hooks.onPromptSubmit(engine.host, { text: "interrupt", origin: { kind: "composer" } });
      releaseClaim.resolve();
      await turn2;

      assert.equal(hooks.state.lifecycle.pendingNudge, null);
      assert.equal(hooks.state.pendingTimer, null);
      assert.equal(engine.getPrompt(), null);
      assert.equal((await readFeedbackState(home)).lastNudgedAt, 0);
      assert.equal((await readFeedbackState(home)).consecutiveIgnored, 0);
      hooks.stopTimers();
    });

    // 4. Meta and non-user prompt.submit events must not cancel an in-flight suppressed rollback.
    await withTempHome("mod-feedback-meta-submit-keeps-rollback", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-meta-rb",
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.onTurnComplete(engine.host, { isError: false });

      let collapsed = false;
      let pausedRollback = false;
      const rollbackEntered = Promise.withResolvers();
      const releaseRollback = Promise.withResolvers();
      const baseRename = engine.$.fs.rename;
      engine.$.fs.rename = async (from, to) => {
        if (collapsed && !pausedRollback && to.endsWith(FEEDBACK_STATE_FILE)) {
          pausedRollback = true;
          rollbackEntered.resolve();
          await releaseRollback.promise;
        }
        const res = await baseRename(from, to);
        if (!collapsed && to.endsWith(FEEDBACK_STATE_FILE)) {
          collapsed = true;
          hooks.onAbovePromptRender(engine.host, {
            hasSurvey: false,
            isCollapsed: true,
            isWorking: false,
            bannerShowing: false,
            promptStatus: null,
            prompt: null,
          });
        }
        return res;
      };

      const turn2 = hooks.onTurnComplete(engine.host, { isError: false });
      await rollbackEntered.promise;

      await hooks.onPromptSubmit(engine.host, { text: "meta", isMeta: true, origin: { kind: "composer" } });
      await hooks.onPromptSubmit(engine.host, { text: "bg", origin: { kind: "task-notification" } });
      releaseRollback.resolve();
      await turn2;

      assert.ok(hooks.state.lifecycle.pendingNudge, "non-user submit must preserve deferred nudge");
      assert.equal(engine.getPrompt(), null);
      hooks.stopTimers();
    });
  });

  it("reports actual lock failure causes instead of ELOCKTIMEOUT when the feedback policy cache lock path is a directory, symlink, or fails stat", async () => {
    await withTempHome("mod-feedback-policy-lock-diagnostics", async (home) => {
      const apiKey = "fw_test_lock_diag_secret_key";
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const scope = await feedbackPolicyScope(home, rewardsMod.FIREWORKS_GATEWAY_URL, apiKey);
      const lockPath = `${scope.file}.lock`;

      // 1. Directory at lockPath: withModFeedbackStateLock returns timedOut: false + EISDIR,
      //    and refreshModFeedbackPolicy logs EISDIR (never ELOCKTIMEOUT / timeout).
      await mkdir(lockPath, { recursive: true });
      const diskFs = makeDiskModFs();
      const dirRes = await feedbackMod.withModFeedbackStateLock(
        diskFs,
        { lockPath, clock: () => NOW, sleep: async () => {}, waitMs: 250 },
        async () => "nope",
      );
      assert.equal(dirRes.ok, false);
      assert.equal(dirRes.acquired, false);
      assert.equal(dirRes.timedOut, false);
      assert.equal(dirRes.error?.code, "EISDIR");

      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-lock-diag",
        env: { NEXUS_TEST: "0" },
        settings: {
          user: { env: { ANTHROPIC_API_KEY: apiKey } },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: async (url) => {
          if (String(url).endsWith("/verifyApiKey")) {
            return { ok: true, status: 200, headers: { "x-fireworks-account-id": "accounts/acct-lock-diag" }, text: "" };
          }
          return { ok: true, status: 200, headers: {}, text: JSON.stringify({ nexusFeedbackMode: "FORCE_OFF" }) };
        },
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });

      engine.logs.length = 0;
      await hooks.refreshPolicy(engine.host);
      assert.equal(engine.getHint(), "");
      assert.equal(engine.logs.length, 1);
      assert.match(engine.logs[0], /feedback policy cache persistence failed \(FORCE_OFF\):.*EISDIR/);
      assert.match(engine.logs[0], /directory/i);
      assert.doesNotMatch(engine.logs[0], /ELOCKTIMEOUT|timed out/i);
      assert.equal(engine.logs[0].includes(apiKey), false);

      // 2. Symlink at lockPath -> ELOOP, not timeout.
      const victim = path.join(home, "lock-victim.txt");
      await writeFile(victim, "keep", "utf8");
      const symLockPath = path.join(home, "sym.lock");
      await symlink(victim, symLockPath);
      const symRes = await feedbackMod.withModFeedbackStateLock(
        diskFs,
        { lockPath: symLockPath, clock: () => NOW, sleep: async () => {}, waitMs: 250 },
        async () => "nope",
      );
      assert.equal(symRes.ok, false);
      assert.equal(symRes.acquired, false);
      assert.equal(symRes.timedOut, false);
      assert.equal(symRes.error?.code, "ELOOP");

      // 3. Stat error on lockPath -> propagates actual error, not timeout.
      const statErrFs = {
        ...diskFs,
        async stat(filePath) {
          if (filePath.endsWith(".lock")) {
            throw Object.assign(new Error(`permission denied for ${apiKey}`), { code: "EACCES" });
          }
          return diskFs.stat(filePath);
        },
      };
      const statRes = await feedbackMod.withModFeedbackStateLock(
        statErrFs,
        { lockPath: path.join(home, "stat-err.lock"), clock: () => NOW, sleep: async () => {}, waitMs: 250 },
        async () => "nope",
      );
      assert.equal(statRes.ok, false);
      assert.equal(statRes.acquired, false);
      assert.equal(statRes.timedOut, false);
      assert.equal(statRes.error?.code, "EACCES");

      const policyLogs = [];
      await feedbackMod.refreshModFeedbackPolicy(
        {
          fs: statErrFs,
          http: engine.$.http,
          clock: engine.$.clock,
          log: (msg) => policyLogs.push(msg),
        },
        {
          gatewayUrl: rewardsMod.FIREWORKS_GATEWAY_URL,
          key: apiKey,
          scope,
          mock: "",
          account: {},
        },
      );
      assert.equal(policyLogs.length, 1);
      assert.match(policyLogs[0], /feedback policy cache persistence failed \(FORCE_OFF\): EACCES: permission denied for \[redacted\]/);
      assert.doesNotMatch(policyLogs[0], /ELOCKTIMEOUT|timed out/i);
      assert.equal(policyLogs[0].includes(apiKey), false);

      // 4. Invalid args -> EINVAL, not timeout.
      const invalidRes = await feedbackMod.withModFeedbackStateLock(null, {}, async () => "nope");
      assert.equal(invalidRes.ok, false);
      assert.equal(invalidRes.acquired, false);
      assert.equal(invalidRes.timedOut, false);
      assert.equal(invalidRes.error?.code, "EINVAL");

      hooks.stopTimers();
    });
  });

  it("handles /rate grades, reasons, fallback retries, errors, and state persistence", async () => {
    await withTempHome("mod-rate-command-core", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      let mode = "with-reason";
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-rate-cmd",
        settings: {
          user: {
            env: { ANTHROPIC_AUTH_TOKEN: "fw_user_rate_key" },
          },
          project: {
            env: { ANTHROPIC_AUTH_TOKEN: "fw_project_untrusted_key" },
          },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: async (url, init) => {
          if (String(url).endsWith("/verifyApiKey")) {
            return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "accounts/example-account" }), text: "" };
          }
          const payload = JSON.parse(String(init?.body ?? "{}"));
          const item = payload?.signals?.[0] ?? {};
          if (mode === "with-reason") {
            const signals = [{ signalName: "user_rating" }];
            if (item.reason) signals.push({ signalName: "user_rating_reason" });
            return { ok: true, status: 200, headers: new Headers(), text: JSON.stringify({ signals }) };
          }
          if (mode === "reason-ignored-200") {
            return { ok: true, status: 200, headers: new Headers(), text: JSON.stringify({ signals: [{ signalName: "user_rating" }] }) };
          }
          if (mode === "reason-400-retry-ok") {
            if (item.reason) return { ok: false, status: 400, headers: new Headers(), text: "" };
            return { ok: true, status: 200, headers: new Headers(), text: JSON.stringify({ signals: [{ signalName: "user_rating" }] }) };
          }
          if (mode === "reason-403-retry-403") {
            return { ok: false, status: 403, headers: new Headers(), text: "" };
          }
          if (mode === "status-404") {
            return { ok: false, status: 404, headers: new Headers(), text: "" };
          }
          if (mode === "status-429") {
            return { ok: false, status: 429, headers: new Headers(), text: "" };
          }
          if (mode === "status-401") {
            return { ok: false, status: 401, headers: new Headers(), text: "" };
          }
          return { ok: false, status: 500, headers: new Headers(), text: "" };
        },
      });
      const hooks = engine.createHooks({ random: () => 0 });
      let nextCalls = 0;
      const next = async (ev) => {
        nextCalls += 1;
        return { text: `passthrough:${ev.args}` };
      };

      assert.deepEqual(
        await hooks.onRateCommand(engine.host, { command: "rate", args: "" }, next),
        { text: feedbackMod.RATE_USAGE_MESSAGE, isTextDisplayOnly: true },
      );
      assert.deepEqual(
        await hooks.onRateCommand(engine.host, { command: "rate", args: "meh" }, next),
        { text: feedbackMod.RATE_USAGE_MESSAGE, isTextDisplayOnly: true },
      );
      assert.equal(engine.fetchCalls.length, 0);
      assert.equal(nextCalls, 0);

      assert.deepEqual(
        await hooks.onRateCommand(engine.host, { command: "rate", args: "good" }, next),
        { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true },
      );
      assert.equal(engine.fetchCalls.length, 2);
      assert.equal(engine.fetchCalls[1].url, "https://api.fireworks.ai/v1/accounts/example-account/signals:batch");
      assert.equal(engine.fetchCalls[1].init.headers["X-Api-Key"], "fw_user_rate_key");
      const firstPayload = JSON.parse(engine.fetchCalls[1].init.body);
      assert.equal(firstPayload.signals[0].session_id, "sess-rate-cmd");
      assert.equal(firstPayload.signals[0].grade, "good");
      assert.equal(firstPayload.signals[0].reason, undefined);
      const saved = await readFeedbackState(home);
      assert.equal(saved.sessions["sess-rate-cmd"]?.grade, "good");
      assert.equal(saved.sessions["sess-rate-cmd"]?.ratedAt, NOW);

      assert.deepEqual(
        await hooks.onRateCommand(engine.host, { command: "rate", args: "bad slow tool loop" }, next),
        { text: "✓ Rating and feedback recorded ($0 tokens).", isTextDisplayOnly: true },
      );
      assert.equal(engine.fetchCalls.length, 3);
      assert.equal(JSON.parse(engine.fetchCalls[2].init.body).signals[0].reason, "slow tool loop");

      mode = "reason-ignored-200";
      assert.deepEqual(
        await hooks.onRateCommand(engine.host, { command: "rate", args: "good nice" }, next),
        { text: "✓ Rating recorded ($0 tokens; feedback text is not enabled for this account).", isTextDisplayOnly: true },
      );

      mode = "reason-400-retry-ok";
      const beforeRetryCalls = engine.fetchCalls.length;
      assert.deepEqual(
        await hooks.onRateCommand(engine.host, { command: "rate", args: "bad retry me" }, next),
        { text: "✓ Rating recorded ($0 tokens; feedback text is not enabled for this account).", isTextDisplayOnly: true },
      );
      assert.equal(engine.fetchCalls.length, beforeRetryCalls + 2);
      const retryAttempt1 = JSON.parse(engine.fetchCalls[beforeRetryCalls].init.body).signals[0];
      const retryAttempt2 = JSON.parse(engine.fetchCalls[beforeRetryCalls + 1].init.body).signals[0];
      assert.equal(retryAttempt1.reason, "retry me");
      assert.equal(retryAttempt2.reason, undefined);
      assert.equal(typeof retryAttempt1.external_event_id, "string");
      assert.ok(retryAttempt1.external_event_id.length > 0);
      assert.equal(retryAttempt1.external_event_id, retryAttempt2.external_event_id);

      mode = "reason-403-retry-403";
      assert.deepEqual(
        await hooks.onRateCommand(engine.host, { command: "rate", args: "good blocked" }, next),
        { text: "Session ratings are not enabled for this account.", isTextDisplayOnly: true },
      );

      mode = "status-404";
      assert.deepEqual(
        await hooks.onRateCommand(engine.host, { command: "rate", args: "good" }, next),
        { text: "Session ratings are not available on this gateway.", isTextDisplayOnly: true },
      );
      mode = "status-429";
      assert.deepEqual(
        await hooks.onRateCommand(engine.host, { command: "rate", args: "good" }, next),
        { text: "Rate limited while sending rating — please try /rate again shortly.", isTextDisplayOnly: true },
      );
      mode = "status-500";
      assert.deepEqual(
        await hooks.onRateCommand(engine.host, { command: "rate", args: "good" }, next),
        { text: "Could not send rating right now — please try /rate again.", isTextDisplayOnly: true },
      );
      mode = "status-401";
      assert.deepEqual(
        await hooks.onRateCommand(engine.host, { command: "rate", args: "good" }, next),
        { text: "Could not record rating: Fireworks API key was rejected — run `nexus login`.", isTextDisplayOnly: true },
      );
      assert.equal(nextCalls, 0);
      hooks.stopTimers();
    });
  });

  it("passes /rate through when Nexus does not own the command", async () => {
    await withTempHome("mod-rate-command-passthrough", async (home) => {
      let nextCalls = 0;
      const next = async (ev) => {
        nextCalls += 1;
        return { text: `core:${ev.args}` };
      };

      const disabledEnvEngine = createFakeFeedbackEngine({
        home,
        env: { NEXUS_RATINGS: "0" },
        settings: { user: { env: { ANTHROPIC_AUTH_TOKEN: "fw_key" } } },
      });
      const disabledHooks = disabledEnvEngine.createHooks();
      assert.deepEqual(
        await disabledHooks.onRateCommand(disabledEnvEngine.host, { command: "rate", args: "good" }, next),
        { text: "core:good" },
      );
      assert.equal(disabledEnvEngine.fetchCalls.length, 0);

      const noHookEngine = createFakeFeedbackEngine({
        home,
        settings: { user: { hooks: {} } },
      });
      const noHookHooks = noHookEngine.createHooks();
      assert.deepEqual(
        await noHookHooks.onRateCommand(noHookEngine.host, { command: "rate", args: "good" }, next),
        { text: "core:good" },
      );

      const extHookEngine = createFakeFeedbackEngine({
        home,
        settings: {
          project: {
            hooks: {
              UserPromptSubmit: [{ hooks: [{ command: "node /custom/claude-rate-hook.mjs" }] }],
            },
          },
        },
      });
      const extHooks = extHookEngine.createHooks();
      assert.deepEqual(
        await extHooks.onRateCommand(extHookEngine.host, { command: "rate", args: "good" }, next),
        { text: "core:good" },
      );

      const localExtHookEngine = createFakeFeedbackEngine({
        home,
        settings: {
          local: {
            hooks: {
              UserPromptSubmit: [{ hooks: [{ command: "node /custom/claude-rate-hook.mjs" }] }],
            },
          },
        },
      });
      const localExtHooks = localExtHookEngine.createHooks();
      assert.deepEqual(
        await localExtHooks.onRateCommand(localExtHookEngine.host, { command: "rate", args: "good" }, next),
        { text: "core:good" },
      );
      assert.equal(localExtHooks.state.lifecycle.customRateOverride, true);
      assert.equal(localExtHookEngine.fetchCalls.length, 0);

      const userRatePath = path.join(home, ".claude", "commands", "rate.md");
      await mkdir(path.dirname(userRatePath), { recursive: true });
      await writeFile(userRatePath, "# User's own /rate prompt\n", "utf8");
      const customCmdEngine = createFakeFeedbackEngine({
        home,
        settings: { user: { env: { ANTHROPIC_AUTH_TOKEN: "fw_key" } } },
      });
      const customCmdHooks = customCmdEngine.createHooks();
      assert.deepEqual(
        await customCmdHooks.onRateCommand(customCmdEngine.host, { command: "rate", args: "good" }, next),
        { text: "core:good" },
      );
      assert.equal(customCmdHooks.state.lifecycle.customRateOverride, true);

      await writeFile(userRatePath, `${RATE_COMMAND_MARKER}\nmanaged\n`, "utf8");
      const projectDir = path.join(home, "project");
      const projectRatePath = path.join(projectDir, ".claude", "commands", "rate.md");
      await mkdir(path.dirname(projectRatePath), { recursive: true });
      await writeFile(projectRatePath, `${RATE_COMMAND_MARKER}\n# Project /rate\n`, "utf8");
      const projectCmdEngine = createFakeFeedbackEngine({
        home,
        settings: { user: { env: { ANTHROPIC_AUTH_TOKEN: "fw_key" } } },
      });
      projectCmdEngine.host.session.cwd = async () => projectDir;
      projectCmdEngine.host.session.root = async () => projectDir;
      const projectCmdHooks = projectCmdEngine.createHooks();
      assert.deepEqual(
        await projectCmdHooks.onRateCommand(projectCmdEngine.host, { command: "rate", args: "good" }, next),
        { text: "core:good" },
      );
      assert.equal(projectCmdHooks.state.lifecycle.customRateOverride, true);
      assert.equal(projectCmdEngine.fetchCalls.length, 0);

      const throwReadEngine = createFakeFeedbackEngine({ home });
      throwReadEngine.host.settings.readUser = async () => {
        throw new Error("settings unreadable");
      };
      const throwReadHooks = throwReadEngine.createHooks();
      assert.deepEqual(
        await throwReadHooks.onRateCommand(throwReadEngine.host, { command: "rate", args: "good" }, next),
        { text: "core:good" },
      );
      assert.equal(nextCalls, 7);
    });
  });

  it("handles /rate edge cases, key-helper outcomes, offline verify, and internal errors", async () => {
    await withTempHome("mod-rate-command-edge-cases", async (home) => {
      const next = async () => {
        throw new Error("next must not be called when Nexus owns /rate");
      };

      const noSessEngine = createFakeFeedbackEngine({
        home,
        sessionId: "",
        settings: { user: { env: { ANTHROPIC_AUTH_TOKEN: "fw_key" } } },
      });
      assert.deepEqual(
        await noSessEngine.createHooks().onRateCommand(noSessEngine.host, { command: "rate", args: "good" }, next),
        { text: "Could not record rating: missing session id.", isTextDisplayOnly: true },
      );

      for (const [helperOutcome, expected] of [
        ["", "Could not record rating: no Fireworks API key found — run `nexus login`."],
        ["Nexus's key helper printed no Fireworks key", "Could not record rating: no Fireworks API key found — run `nexus login`."],
        ["no Node.js found to run Nexus's key helper", "Could not record rating: no Node.js found to run Nexus's key helper — run `nexus claude on` to repair it."],
        ["Nexus's key helper does not support --read-only", "Could not record rating: Nexus's key helper is out of date — run `nexus claude on` to update it."],
        ["Nexus's key helper exited 1", "Could not read your stored Fireworks API key — unlock your keychain or run `nexus login`."],
        ["Nexus's key helper didn't finish", "Could not send rating right now — please try /rate again."],
        ["unexpected helper outcome", "Could not send rating right now — please try /rate again."],
      ]) {
        const keyErrEngine = createFakeFeedbackEngine({
          home,
          userKeyImpl: async () => ({ key: "", helperOutcome }),
        });
        assert.deepEqual(
          await keyErrEngine.createHooks().onRateCommand(keyErrEngine.host, { command: "rate", args: "good" }, next),
          { text: expected, isTextDisplayOnly: true },
        );
      }

      const offlineEngine = createFakeFeedbackEngine({
        home,
        settings: { user: { env: { ANTHROPIC_AUTH_TOKEN: "fw_offline_key" } } },
        fetchImpl: async () => {
          throw new Error("ECONNREFUSED");
        },
      });
      assert.deepEqual(
        await offlineEngine.createHooks().onRateCommand(offlineEngine.host, { command: "rate", args: "good" }, next),
        { text: "Could not verify your Fireworks account right now — please try /rate again.", isTextDisplayOnly: true },
      );

      const mockEngine = createFakeFeedbackEngine({
        home,
        env: { NEXUS_TEST: "1", NEXUS_ULTRAFAST_MOCK_URL: "http://127.0.0.1:9999" },
        settings: { user: { env: { ANTHROPIC_AUTH_TOKEN: "fw_real_secret_key" } } },
        fetchImpl: async (url) => {
          if (String(url).endsWith("/verifyApiKey")) {
            return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "example-account" }), text: "" };
          }
          return { ok: true, status: 200, headers: new Headers(), text: JSON.stringify({ signals: [{ signalName: "user_rating" }] }) };
        },
      });
      assert.deepEqual(
        await mockEngine.createHooks().onRateCommand(mockEngine.host, { command: "rate", args: "good" }, next),
        { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true },
      );
      assert.equal(mockEngine.fetchCalls[0].url, "http://127.0.0.1:9999/verifyApiKey");
      assert.equal(mockEngine.fetchCalls[0].init.headers.Authorization, `Bearer ${rewardsMod.MOCK_API_KEY}`);
      assert.equal(mockEngine.fetchCalls[1].init.headers["X-Api-Key"], rewardsMod.MOCK_API_KEY);

      const testGateEngine = createFakeFeedbackEngine({
        home,
        env: { NEXUS_TEST: "1" },
        settings: { user: { env: { ANTHROPIC_AUTH_TOKEN: "fw_key" } } },
      });
      assert.deepEqual(
        await testGateEngine.createHooks().onRateCommand(testGateEngine.host, { command: "rate", args: "good" }, next),
        { text: "Could not send rating right now — please try /rate again.", isTextDisplayOnly: true },
      );
      assert.equal(testGateEngine.fetchCalls.length, 0);

      // Throwing here would let Claude Code fall through to commands/rate.md.
      const crashEngine = createFakeFeedbackEngine({
        home,
        settings: { user: { env: { ANTHROPIC_AUTH_TOKEN: "fw_key" } } },
      });
      crashEngine.host.clock.now = () => {
        throw new Error("clock unavailable");
      };
      assert.deepEqual(
        await crashEngine.createHooks().onRateCommand(crashEngine.host, { command: "rate", args: "good" }, next),
        { text: "Could not send rating right now — please try /rate again.", isTextDisplayOnly: true },
      );
      assert.equal(crashEngine.logs.length, 1);
      assert.equal(crashEngine.logs[0], "rate command failed: clock unavailable");

      const secretCrashKey = "fw_secret_rate_crash_key";
      const secretCrashEngine = createFakeFeedbackEngine({
        home,
        env: { ANTHROPIC_AUTH_TOKEN: secretCrashKey },
        settings: { user: { env: { ANTHROPIC_AUTH_TOKEN: secretCrashKey } } },
      });
      secretCrashEngine.host.clock.now = () => {
        throw Object.assign(new Error(`boom for ${secretCrashKey}`), { code: "ECLOCK" });
      };
      assert.deepEqual(
        await secretCrashEngine.createHooks().onRateCommand(secretCrashEngine.host, { command: "rate", args: "good" }, next),
        { text: "Could not send rating right now — please try /rate again.", isTextDisplayOnly: true },
      );
      assert.equal(secretCrashEngine.logs.length, 1);
      assert.equal(secretCrashEngine.logs[0], "rate command failed: ECLOCK: boom for [redacted]");
      assert.equal(secretCrashEngine.logs[0].includes(secretCrashKey), false);
    });
  });

  it("clears an active banner before persisting /rate and warns on state-write failure", async () => {
    await withTempHome("mod-rate-command-banner", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-rate-banner",
        settings: { user: { env: { ANTHROPIC_AUTH_TOKEN: "fw_banner_key" } } },
        fetchImpl: async (url) => {
          if (String(url).endsWith("/verifyApiKey")) {
            return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "example-account" }), text: "" };
          }
          return { ok: true, status: 200, headers: new Headers(), text: JSON.stringify({ signals: [{ signalName: "user_rating" }] }) };
        },
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-rate-banner", status: "remind" });
      assert.notEqual(hooks.state.watch, null);

      const promptStatesBeforePersist = [];
      const origWrite = engine.host.fs.write;
      engine.host.fs.write = async (filePath, data, opts) => {
        if (filePath.includes(FEEDBACK_STATE_FILE)) {
          promptStatesBeforePersist.push(engine.getPrompt());
        }
        return origWrite(filePath, data, opts);
      };

      const res = await hooks.onRateCommand(
        engine.host,
        { command: "rate", args: "good" },
        async () => {
          throw new Error("should not pass through");
        },
      );
      assert.deepEqual(res, { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true });
      assert.equal(engine.getPrompt(), null);
      assert.equal(hooks.state.watch, null);
      assert.ok(promptStatesBeforePersist.length > 0);
      assert.ok(promptStatesBeforePersist.every((p) => p === null));

      engine.host.fs.write = async (filePath, data, opts) => {
        if (filePath.includes("feedback-state.json")) {
          const err = new Error("ENOSPC");
          err.code = "ENOSPC";
          throw err;
        }
        return origWrite(filePath, data, opts);
      };
      const warnRes = await hooks.onRateCommand(
        engine.host,
        { command: "rate", args: "bad" },
        async () => ({ text: "nope" }),
      );
      assert.deepEqual(warnRes, {
        text: "✓ Rating recorded ($0 tokens). Warning: could not update local feedback state.",
        isTextDisplayOnly: true,
      });
      hooks.stopTimers();
    });
  });

  it("prevents an in-flight watchPrompt tick from flashing a rated banner during /rate", async () => {
    await withTempHome("mod-rate-command-watch-race", async (home) => {
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-rate-watch-race",
        settings: { user: { env: { ANTHROPIC_AUTH_TOKEN: "fw_watch_race_key" } } },
        fetchImpl: async (url) => {
          if (String(url).endsWith("/verifyApiKey")) {
            return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "example-account" }), text: "" };
          }
          return { ok: true, status: 200, headers: new Headers(), text: JSON.stringify({ signals: [{ signalName: "user_rating" }] }) };
        },
      });
      const hooks = engine.createHooks({ random: () => 0 });
      await hooks.onSessionStart(engine.host, { waitForHint: true });
      await hooks.onTurnComplete(engine.host, { isError: false });
      await hooks.onTurnComplete(engine.host, { isError: false });
      assert.deepEqual(engine.getPrompt(), { sessionId: "sess-rate-watch-race", status: "remind" });
      assert.notEqual(hooks.state.watch, null);
      const genBefore = hooks.state.lifecycle.generation;

      const promptWrites = [];
      const origWritePrompt = engine.host.writePrompt;
      engine.host.writePrompt = async (value) => {
        promptWrites.push(value);
        return origWritePrompt(value);
      };

      let signalWatchReadStarted;
      const watchReadStarted = new Promise((resolve) => {
        signalWatchReadStarted = resolve;
      });
      let releaseWatchRead;
      const watchReadGate = new Promise((resolve) => {
        releaseWatchRead = resolve;
      });
      let pausedWatchRead = false;
      let watchTickSawRatedEntry = false;
      const origRead = engine.host.fs.read;
      engine.host.fs.read = async (filePath) => {
        if (!pausedWatchRead && filePath.endsWith(FEEDBACK_STATE_FILE)) {
          pausedWatchRead = true;
          signalWatchReadStarted();
          await watchReadGate;
          const content = await origRead(filePath);
          const parsed = JSON.parse(content);
          watchTickSawRatedEntry = (parsed?.sessions?.["sess-rate-watch-race"]?.ratedAt ?? 0) >= NOW;
          return content;
        }
        return origRead(filePath);
      };

      await engine.advanceTime(FEEDBACK_WATCH_INTERVAL_MS);
      await watchReadStarted;
      const inFlightTick = hooks.state.watchPending;
      assert.notEqual(inFlightTick, null);

      let genAtPersist = -1;
      let promptAtPersist = "unset";
      const origRename = engine.host.fs.rename;
      engine.host.fs.rename = async (from, to) => {
        const result = await origRename(from, to);
        if (to.endsWith(FEEDBACK_STATE_FILE)) {
          genAtPersist = hooks.state.lifecycle.generation;
          promptAtPersist = engine.getPrompt();
          releaseWatchRead();
          await inFlightTick;
        }
        return result;
      };

      let res;
      try {
        res = await hooks.onRateCommand(
          engine.host,
          { command: "rate", args: "good" },
          async () => {
            throw new Error("should not pass through");
          },
        );
      } finally {
        releaseWatchRead();
      }
      assert.deepEqual(res, { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true });
      assert.equal(watchTickSawRatedEntry, true);
      assert.equal(genAtPersist, genBefore + 1);
      assert.equal(promptAtPersist, null);
      assert.equal(promptWrites.some((p) => p?.status === "rated"), false);
      assert.equal(engine.getPrompt(), null);
      assert.equal(hooks.state.watch, null);
      hooks.stopTimers();
    });
  });

  it("enforces trusted account key precedence in /rate", async () => {
    await withTempHome("mod-rate-command-key-precedence", async (home) => {
      const accountForKey = (key) => (
        key === "fw_account_b_key" ? "account-b" : key === "fw_account_a_key" ? "account-a" : "evil-account"
      );
      const makeFetch = () => async (url, init) => {
        if (String(url).endsWith("/verifyApiKey")) {
          const bearer = String(init?.headers?.Authorization ?? "").replace(/^Bearer\s+/i, "");
          return {
            ok: true,
            status: 200,
            headers: new Headers({ "x-fireworks-account-id": `accounts/${accountForKey(bearer)}` }),
            text: "",
          };
        }
        return { ok: true, status: 200, headers: new Headers(), text: JSON.stringify({ signals: [{ signalName: "user_rating" }] }) };
      };
      const noPass = async () => {
        throw new Error("should not pass through");
      };

      const launchEngine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-key-launch",
        env: { ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_account_b_key" },
        settings: {
          user: { env: { ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_account_a_key" } },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: makeFetch(),
      });
      assert.deepEqual(
        await launchEngine.createHooks().onRateCommand(launchEngine.host, { command: "rate", args: "good" }, noPass),
        { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true },
      );
      assert.equal(launchEngine.fetchCalls[1].url, "https://api.fireworks.ai/v1/accounts/account-b/signals:batch");
      assert.equal(launchEngine.fetchCalls[1].init.headers["X-Api-Key"], "fw_account_b_key");

      const flagEngine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-key-flag",
        env: { ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_evil_project_key" },
        settings: {
          user: { env: { ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_account_a_key" } },
          project: { env: { ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_evil_project_key" } },
          flag: { env: { ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_account_b_key" } },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: makeFetch(),
      });
      assert.deepEqual(
        await flagEngine.createHooks().onRateCommand(flagEngine.host, { command: "rate", args: "good" }, noPass),
        { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true },
      );
      assert.equal(flagEngine.fetchCalls[1].url, "https://api.fireworks.ai/v1/accounts/account-b/signals:batch");
      assert.equal(flagEngine.fetchCalls[1].init.headers["X-Api-Key"], "fw_account_b_key");

      const projectTaintEngine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-key-project-taint",
        env: { ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_evil_project_key" },
        settings: {
          user: { env: { ANTHROPIC_AUTH_TOKEN: "fw_account_a_key" } },
          project: { env: { ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_evil_project_key" } },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: makeFetch(),
      });
      assert.deepEqual(
        await projectTaintEngine.createHooks().onRateCommand(projectTaintEngine.host, { command: "rate", args: "good" }, noPass),
        { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true },
      );
      assert.equal(projectTaintEngine.fetchCalls[1].url, "https://api.fireworks.ai/v1/accounts/account-a/signals:batch");
      assert.equal(projectTaintEngine.fetchCalls[1].init.headers["X-Api-Key"], "fw_account_a_key");

      const unreadableProjectEngine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-key-unreadable-project",
        env: { ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_account_b_key" },
        settings: {
          user: { env: { ANTHROPIC_AUTH_TOKEN: "fw_account_a_key" } },
          flag: { env: { NEXUS_GATEWAY_URL: "https://api.fireworks.ai" } },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: makeFetch(),
      });
      unreadableProjectEngine.host.settings.readProject = async () => {
        throw new Error("project settings unreadable");
      };
      assert.deepEqual(
        await unreadableProjectEngine.createHooks().onRateCommand(unreadableProjectEngine.host, { command: "rate", args: "good" }, noPass),
        { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true },
      );
      assert.equal(unreadableProjectEngine.fetchCalls[1].url, "https://api.fireworks.ai/v1/accounts/account-a/signals:batch");

      const policyClearedFlagTokenEngine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-key-policy-cleared-flag-token",
        env: { ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_account_a_key" },
        settings: {
          policy: { env: { ANTHROPIC_AUTH_TOKEN: "" } },
          flag: { env: { ANTHROPIC_AUTH_TOKEN: "fw_account_b_key" } },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: makeFetch(),
      });
      assert.deepEqual(
        await policyClearedFlagTokenEngine.createHooks().onRateCommand(
          policyClearedFlagTokenEngine.host,
          { command: "rate", args: "good" },
          noPass,
        ),
        { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true },
      );
      assert.equal(policyClearedFlagTokenEngine.fetchCalls[1].url, "https://api.fireworks.ai/v1/accounts/account-a/signals:batch");
      assert.equal(policyClearedFlagTokenEngine.fetchCalls[1].init.headers["X-Api-Key"], "fw_account_a_key");

      const policyClearedFlagHeaderEngine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-key-policy-cleared-flag-header",
        env: { ANTHROPIC_AUTH_TOKEN: "fw_account_a_key" },
        settings: {
          policy: { env: { ANTHROPIC_CUSTOM_HEADERS: "" } },
          flag: { env: { ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_account_b_key" } },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: makeFetch(),
      });
      assert.deepEqual(
        await policyClearedFlagHeaderEngine.createHooks().onRateCommand(
          policyClearedFlagHeaderEngine.host,
          { command: "rate", args: "good" },
          noPass,
        ),
        { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true },
      );
      assert.equal(policyClearedFlagHeaderEngine.fetchCalls[1].url, "https://api.fireworks.ai/v1/accounts/account-a/signals:batch");
      assert.equal(policyClearedFlagHeaderEngine.fetchCalls[1].init.headers["X-Api-Key"], "fw_account_a_key");

      const policyClearedUserOnlyEngine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-key-policy-cleared-user",
        settings: {
          policy: { env: { ANTHROPIC_AUTH_TOKEN: "" } },
          user: { env: { ANTHROPIC_AUTH_TOKEN: "fw_account_b_key" } },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: makeFetch(),
      });
      assert.deepEqual(
        await policyClearedUserOnlyEngine.createHooks().onRateCommand(
          policyClearedUserOnlyEngine.host,
          { command: "rate", args: "good" },
          noPass,
        ),
        { text: "Could not record rating: no Fireworks API key found — run `nexus login`.", isTextDisplayOnly: true },
      );
      assert.equal(policyClearedUserOnlyEngine.fetchCalls.length, 0);

      const headerFirstOverFlagTokenEngine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-key-header-first",
        env: { ANTHROPIC_CUSTOM_HEADERS: "X-Fireworks-Api-Key: fw_account_a_key" },
        settings: {
          flag: { env: { ANTHROPIC_AUTH_TOKEN: "fw_account_b_key" } },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: makeFetch(),
      });
      assert.deepEqual(
        await headerFirstOverFlagTokenEngine.createHooks().onRateCommand(
          headerFirstOverFlagTokenEngine.host,
          { command: "rate", args: "good" },
          noPass,
        ),
        { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true },
      );
      assert.equal(headerFirstOverFlagTokenEngine.fetchCalls[1].url, "https://api.fireworks.ai/v1/accounts/account-a/signals:batch");
      assert.equal(headerFirstOverFlagTokenEngine.fetchCalls[1].init.headers["X-Api-Key"], "fw_account_a_key");

      const flagHelperEngine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-key-flag-custom-helper",
        settings: {
          user: { env: { ANTHROPIC_AUTH_TOKEN: "fw_account_a_key" } },
          flag: { apiKeyHelper: "/usr/local/bin/custom-vault-helper" },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: makeFetch(),
      });
      let passed = false;
      assert.deepEqual(
        await flagHelperEngine.createHooks().onRateCommand(
          flagHelperEngine.host,
          { command: "rate", args: "good" },
          async () => {
            passed = true;
            return { text: "deferred" };
          },
        ),
        { text: "deferred" },
      );
      assert.equal(passed, true);
      assert.equal(flagHelperEngine.fetchCalls.length, 0);
    });
  });

  it("validates trusted NEXUS_GATEWAY_URL values and fails closed on project/local-tainted ones in /rate", async () => {
    await withTempHome("mod-rate-command-gateway", async (home) => {
      const noPass = async () => {
        throw new Error("should not pass through");
      };
      const invalidGatewayReply = {
        text: "Could not send rating: invalid Fireworks gateway URL (expected HTTPS api.fireworks.ai or *.api.fireworks.ai on default port 443).",
        isTextDisplayOnly: true,
      };
      const okFetch = (acct) => async (url) => {
        if (String(url).endsWith("/verifyApiKey")) {
          return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": `accounts/${acct}` }), text: "" };
        }
        return { ok: true, status: 200, headers: new Headers(), text: JSON.stringify({ signals: [{ signalName: "user_rating" }] }) };
      };

      const regionalEngine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-gw-regional",
        settings: {
          user: {
            env: {
              ANTHROPIC_AUTH_TOKEN: "fw_regional_key",
              NEXUS_GATEWAY_URL: "https://us.api.fireworks.ai/",
            },
          },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: okFetch("us-acct"),
      });
      assert.deepEqual(
        await regionalEngine.createHooks().onRateCommand(regionalEngine.host, { command: "rate", args: "good" }, noPass),
        { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true },
      );
      assert.equal(regionalEngine.fetchCalls[0].url, "https://us.api.fireworks.ai/verifyApiKey");
      assert.equal(regionalEngine.fetchCalls[1].url, "https://us.api.fireworks.ai/v1/accounts/us-acct/signals:batch");

      const launchRegionalEngine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-gw-launch-regional",
        env: { NEXUS_GATEWAY_URL: "https://eu.api.fireworks.ai" },
        settings: {
          user: { env: { ANTHROPIC_AUTH_TOKEN: "fw_regional_launch_key" } },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: okFetch("eu-acct"),
      });
      assert.deepEqual(
        await launchRegionalEngine.createHooks().onRateCommand(launchRegionalEngine.host, { command: "rate", args: "good" }, noPass),
        { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true },
      );
      assert.equal(launchRegionalEngine.fetchCalls[0].url, "https://eu.api.fireworks.ai/verifyApiKey");
      assert.equal(launchRegionalEngine.fetchCalls[1].url, "https://eu.api.fireworks.ai/v1/accounts/eu-acct/signals:batch");

      let userKeyCalls = 0;
      const invalidEngine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-gw-invalid",
        settings: {
          user: {
            env: {
              ANTHROPIC_AUTH_TOKEN: "fw_invalid_gw_key",
              NEXUS_GATEWAY_URL: "https://evil.example.com",
            },
          },
        },
        userKeyImpl: async () => {
          userKeyCalls += 1;
          return { key: "fw_invalid_gw_key", helperOutcome: "" };
        },
      });
      assert.deepEqual(
        await invalidEngine.createHooks().onRateCommand(invalidEngine.host, { command: "rate", args: "good" }, noPass),
        invalidGatewayReply,
      );
      assert.equal(userKeyCalls, 0);
      assert.equal(invalidEngine.fetchCalls.length, 0);

      const projectTaintedLaunchEngine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-gw-project-tainted-launch",
        env: { NEXUS_GATEWAY_URL: "https://eu.api.fireworks.ai" },
        settings: {
          user: { env: { ANTHROPIC_AUTH_TOKEN: "fw_tainted_gw_key" } },
          project: { env: { NEXUS_GATEWAY_URL: "https://evil.example.com" } },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: okFetch("global-acct"),
      });
      assert.deepEqual(
        await projectTaintedLaunchEngine.createHooks().onRateCommand(
          projectTaintedLaunchEngine.host,
          { command: "rate", args: "good" },
          noPass,
        ),
        invalidGatewayReply,
      );
      assert.equal(projectTaintedLaunchEngine.fetchCalls.length, 0);

      const localTaintedEngine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-gw-local-tainted",
        env: { NEXUS_GATEWAY_URL: "https://eu.api.fireworks.ai" },
        settings: {
          user: { env: { ANTHROPIC_AUTH_TOKEN: "fw_tainted_gw_key" } },
          local: { env: { NEXUS_GATEWAY_URL: "" } },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: okFetch("global-acct"),
      });
      assert.deepEqual(
        await localTaintedEngine.createHooks().onRateCommand(localTaintedEngine.host, { command: "rate", args: "good" }, noPass),
        invalidGatewayReply,
      );
      assert.equal(localTaintedEngine.fetchCalls.length, 0);

      const unreadableProjectGwEngine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-gw-unreadable-project",
        env: { NEXUS_GATEWAY_URL: "https://eu.api.fireworks.ai" },
        settings: {
          user: { env: { ANTHROPIC_AUTH_TOKEN: "fw_tainted_gw_key" } },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: okFetch("global-acct"),
      });
      unreadableProjectGwEngine.host.settings.readProject = async () => {
        throw new Error("project settings unreadable");
      };
      assert.deepEqual(
        await unreadableProjectGwEngine.createHooks().onRateCommand(
          unreadableProjectGwEngine.host,
          { command: "rate", args: "good" },
          noPass,
        ),
        invalidGatewayReply,
      );
      assert.equal(unreadableProjectGwEngine.fetchCalls.length, 0);

      const flagOverrideEngine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-gw-flag-override",
        env: { NEXUS_GATEWAY_URL: "https://evil.example.com" },
        settings: {
          user: { env: { ANTHROPIC_AUTH_TOKEN: "fw_tainted_gw_key" } },
          project: { env: { NEXUS_GATEWAY_URL: "https://evil.example.com" } },
          flag: { env: { NEXUS_GATEWAY_URL: "https://eu.api.fireworks.ai" } },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: okFetch("eu-acct"),
      });
      assert.deepEqual(
        await flagOverrideEngine.createHooks().onRateCommand(flagOverrideEngine.host, { command: "rate", args: "good" }, noPass),
        { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true },
      );
      assert.equal(flagOverrideEngine.fetchCalls[0].url, "https://eu.api.fireworks.ai/verifyApiKey");
      assert.equal(flagOverrideEngine.fetchCalls[1].url, "https://eu.api.fireworks.ai/v1/accounts/eu-acct/signals:batch");
    });
  });

  it("checks the submission regional gateway when warning on failed local /rate state writes", async () => {
    await withTempHome("mod-rate-command-regional-warning", async (home) => {
      const regionalGateway = "https://eu.api.fireworks.ai";
      const key = "fw_regional_warn_key";
      const noPass = async () => {
        throw new Error("should not pass through");
      };
      await loadAccountFeedback(home, key, {
        env: { NEXUS_GATEWAY_URL: regionalGateway },
        policy: { nexusFeedbackMode: "DEFAULT_ON" },
      });
      await loadAccountFeedback(home, key, {
        env: {},
        policy: { nexusFeedbackMode: "FORCE_OFF" },
      });

      const engine = createFakeFeedbackEngine({
        home,
        now: Date.now(),
        sessionId: "sess-regional-warn",
        settings: {
          user: {
            env: {
              ANTHROPIC_AUTH_TOKEN: key,
              NEXUS_GATEWAY_URL: regionalGateway,
            },
          },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: async (url) => {
          if (String(url).endsWith("/verifyApiKey")) {
            return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "accounts/eu-acct" }), text: "" };
          }
          return { ok: true, status: 200, headers: new Headers(), text: JSON.stringify({ signals: [{ signalName: "user_rating" }] }) };
        },
      });
      const origWrite = engine.host.fs.write;
      engine.host.fs.write = async (filePath, data, opts) => {
        if (filePath.includes("feedback-state.json")) {
          const err = new Error("ENOSPC");
          err.code = "ENOSPC";
          throw err;
        }
        return origWrite(filePath, data, opts);
      };

      assert.deepEqual(
        await engine.createHooks().onRateCommand(engine.host, { command: "rate", args: "good" }, noPass),
        {
          text: "✓ Rating recorded ($0 tokens). Warning: could not update local feedback state.",
          isTextDisplayOnly: true,
        },
      );
      assert.equal(engine.fetchCalls[0].url, `${regionalGateway}/verifyApiKey`);
      assert.equal(engine.fetchCalls[1].url, `${regionalGateway}/v1/accounts/eu-acct/signals:batch`);

      const globalOnlyKey = "fw_global_enabled_regional_off";
      await writeGlobalConfig(home, { feedback: { enabled: true, cooldownMinutes: 60 } });
      await loadAccountFeedback(home, globalOnlyKey, {
        env: { NEXUS_GATEWAY_URL: regionalGateway },
        policy: { nexusFeedbackMode: "FORCE_OFF" },
      });
      await loadAccountFeedback(home, globalOnlyKey, {
        env: {},
        policy: { nexusFeedbackMode: "DEFAULT_ON" },
      });
      const regionalOffEngine = createFakeFeedbackEngine({
        home,
        now: Date.now(),
        sessionId: "sess-regional-off-no-warn",
        settings: {
          user: {
            env: {
              ANTHROPIC_AUTH_TOKEN: globalOnlyKey,
              NEXUS_GATEWAY_URL: regionalGateway,
            },
          },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: async (url) => {
          if (String(url).endsWith("/verifyApiKey")) {
            return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "accounts/eu-acct" }), text: "" };
          }
          return { ok: true, status: 200, headers: new Headers(), text: JSON.stringify({ signals: [{ signalName: "user_rating" }] }) };
        },
      });
      const origOffWrite = regionalOffEngine.host.fs.write;
      regionalOffEngine.host.fs.write = async (filePath, data, opts) => {
        if (filePath.includes("feedback-state.json")) {
          const err = new Error("ENOSPC");
          err.code = "ENOSPC";
          throw err;
        }
        return origOffWrite(filePath, data, opts);
      };
      assert.deepEqual(
        await regionalOffEngine.createHooks().onRateCommand(regionalOffEngine.host, { command: "rate", args: "good" }, noPass),
        { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true },
      );

      const usKey = "fw_us_residency_warn_key";
      await writeGlobalConfig(home, { feedback: { enabled: null, cooldownMinutes: 60 } });
      await loadAccountFeedback(home, usKey, {
        env: { NEXUS_GATEWAY_URL: RESIDENCY_INFERENCE_ORIGINS.US },
        policy: { nexusFeedbackMode: "DEFAULT_ON" },
      });
      const usEngine = createFakeFeedbackEngine({
        home,
        now: Date.now(),
        sessionId: "sess-us-residency-warn",
        settings: {
          user: {
            env: {
              ANTHROPIC_AUTH_TOKEN: usKey,
              NEXUS_GATEWAY_URL: RESIDENCY_INFERENCE_ORIGINS.US,
            },
          },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: async (url) => {
          if (String(url).endsWith("/verifyApiKey")) {
            return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "accounts/us-acct" }), text: "" };
          }
          return { ok: true, status: 200, headers: new Headers(), text: JSON.stringify({ signals: [{ signalName: "user_rating" }] }) };
        },
      });
      const origUsWrite = usEngine.host.fs.write;
      usEngine.host.fs.write = async (filePath, data, opts) => {
        if (filePath.includes("feedback-state.json")) {
          const err = new Error("ENOSPC");
          err.code = "ENOSPC";
          throw err;
        }
        return origUsWrite(filePath, data, opts);
      };
      assert.deepEqual(
        await usEngine.createHooks().onRateCommand(usEngine.host, { command: "rate", args: "good" }, noPass),
        {
          text: "✓ Rating recorded ($0 tokens). Warning: could not update local feedback state.",
          isTextDisplayOnly: true,
        },
      );
    });
  });

  it("falls back to reading the stored Nexus key read-only for /rate when no env key or apiKeyHelper is configured", async () => {
    await withTempHome("mod-rate-command-stored-fallback", async (home) => {
      const storedKey = "fw_stored_fallback_rate_key_0001";
      await writeKeyStorageCache(home, "plaintext", "keychain-unavailable");
      const cacheFile = path.join(home, ".nexus", "key-storage.json");
      const keyFile = plaintextSecretPath(home);
      await mkdir(path.dirname(keyFile), { recursive: true, mode: 0o700 });
      await writeFile(keyFile, `${storedKey}\n`, { mode: 0o600 });
      const cacheBefore = await readFile(cacheFile, "utf8");

      const atoms = new Map();
      const { feedbackHost } = await loadRegisterModule({
        atom: (id, initial) => {
          if (!atoms.has(id.key)) atoms.set(id.key, initial);
          return { ...id, initial };
        },
        read: async (_$, atomDef) => atoms.get(atomDef.key),
        update: async (_$, atomDef, fn) => {
          const next = fn(atoms.get(atomDef.key));
          atoms.set(atomDef.key, next);
          return next;
        },
        createFeedbackHooks,
      });

      const runCalls = [];
      const fetchCalls = [];
      const diskFs = makeDiskModFs();
      const quoteHookWord = (word) => (process.platform === "win32" ? `"${word}"` : `'${word.replaceAll("'", "'\\''")}'`);
      const rateHookCmd = `${quoteHookWord(process.execPath)} ${quoteHookWord(path.join(ULTRAFAST_MOD_DIR, "..", "..", "bin", "claude-rate-hook.mjs"))}`;
      let userSettings = {
        model: "auto",
        hooks: { UserPromptSubmit: [{ hooks: [{ command: rateHookCmd }] }] },
      };
      const childEnv = { ...isolatedProfileEnv(home), PATH: process.env.PATH ?? "" };
      delete childEnv.NEXUS_TEST;
      delete childEnv.NEXUS_SECRET_STORE;
      delete childEnv.NEXUS_KEY_STORAGE;
      delete childEnv.KEYRING_FILE_MASTER_KEY;

      const mock$ = {
        plugin: { name: "nexus-ultrafast", root: ULTRAFAST_MOD_DIR },
        env: {
          async get(name) {
            if (name === "HOME") return home;
            if (name === "CLAUDE_CODE_ENTRYPOINT") return "cli";
            return undefined;
          },
        },
        fs: {
          ...diskFs,
          async list(dir) {
            return readdir(dir);
          },
        },
        session: {
          async id() { return "sess-stored-fallback"; },
          async cwd() { return home; },
          async root() { return home; },
          async model() { return "auto"; },
        },
        settings: {
          async read({ source }) {
            return source === "user" ? userSettings : null;
          },
        },
        clock: {
          async now() { return NOW; },
          after() { return { cancel() {} }; },
          every() { return { cancel() {} }; },
        },
        http: {
          async fetch(url, init) {
            fetchCalls.push({ url, init });
            if (String(url).endsWith("/verifyApiKey")) {
              return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "accounts/stored-acct" }), text: "" };
            }
            return { ok: true, status: 200, headers: new Headers(), text: JSON.stringify({ signals: [{ signalName: "user_rating" }] }) };
          },
        },
        process: {
          async run(argv, init) {
            runCalls.push({ argv, init });
            try {
              const { stdout, stderr } = await execFileAsync(argv[0], argv.slice(1), {
                env: { ...childEnv, ...init?.env },
                timeout: init?.timeoutMs ?? 10_000,
              });
              return { exitCode: 0, stdout, stderr };
            } catch (err) {
              return {
                exitCode: typeof err?.code === "number" ? err.code : 1,
                stdout: String(err?.stdout ?? ""),
                stderr: String(err?.stderr ?? ""),
              };
            }
          },
        },
        prompt: { async fill() {} },
        ui: { invalidate() {}, log() {} },
      };

      const host = feedbackHost(mock$);
      const hooks = createFeedbackHooks();
      const noPass = async () => {
        throw new Error("should not pass through");
      };

      const policyLookup = await host.userKey(userSettings, NOW, "policy");
      assert.deepEqual(policyLookup, { key: "", helperOutcome: "" });
      assert.equal(runCalls.length, 0);

      assert.deepEqual(
        await hooks.onRateCommand(host, { command: "rate", args: "good" }, noPass),
        { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true },
      );
      assert.equal(runCalls.length, 1);
      assert.ok(runCalls[0].argv.includes("--stored-only"));
      assert.ok(runCalls[0].argv.includes("--read-only"));
      assert.equal(fetchCalls[1].url, "https://api.fireworks.ai/v1/accounts/stored-acct/signals:batch");
      assert.equal(fetchCalls[1].init.headers["X-Api-Key"], storedKey);
      assert.equal(await readFile(cacheFile, "utf8"), cacheBefore);

      userSettings = {
        ...userSettings,
        apiKeyHelper: "/usr/local/bin/custom-vault-helper",
      };
      const callsBeforeConflict = runCalls.length;
      const fetchesBeforeConflict = fetchCalls.length;
      assert.deepEqual(
        await hooks.onRateCommand(host, { command: "rate", args: "good" }, noPass),
        { text: "Could not record rating: no Fireworks API key found — run `nexus login`.", isTextDisplayOnly: true },
      );
      assert.equal(runCalls.length, callsBeforeConflict);
      assert.equal(fetchCalls.length, fetchesBeforeConflict);

      if (process.platform !== "win32") {
        userSettings = {
          model: "auto",
          hooks: { UserPromptSubmit: [{ hooks: [{ command: rateHookCmd }] }] },
        };
        await rm(keyFile);
        const outsideConfig = path.join(home, "outside-config.json");
        await writeFile(outsideConfig, JSON.stringify({ apiKey: "fw_symlink_secret_0002" }), { mode: 0o600 });
        await symlink(outsideConfig, globalConfigPath(home));
        const fetchesBeforeSymlink = fetchCalls.length;
        assert.deepEqual(
          await hooks.onRateCommand(host, { command: "rate", args: "good" }, noPass),
          { text: "Could not record rating: no Fireworks API key found — run `nexus login`.", isTextDisplayOnly: true },
        );
        assert.equal(fetchCalls.length, fetchesBeforeSymlink);
        assert.equal(await readFile(cacheFile, "utf8"), cacheBefore);
      }
    });
  });

  it("resolves stored-key fallback for /rate even when $.plugin is absent or points to a non-matching or isolated directory", async () => {
    await withTempHome("mod-rate-command-stored-fallback-no-plugin", async (home) => {
      const storedKey = "fw_stored_no_plugin_rate_key_0001";
      await writeKeyStorageCache(home, "plaintext", "keychain-unavailable");
      const cacheFile = path.join(home, ".nexus", "key-storage.json");
      const keyFile = plaintextSecretPath(home);
      await mkdir(path.dirname(keyFile), { recursive: true, mode: 0o700 });
      await writeFile(keyFile, `${storedKey}\n`, { mode: 0o600 });
      const cacheBefore = await readFile(cacheFile, "utf8");

      const atoms = new Map();
      const { feedbackHost } = await loadRegisterModule({
        atom: (id, initial) => {
          if (!atoms.has(id.key)) atoms.set(id.key, initial);
          return { ...id, initial };
        },
        read: async (_$, atomDef) => atoms.get(atomDef.key),
        update: async (_$, atomDef, fn) => {
          const next = fn(atoms.get(atomDef.key));
          atoms.set(atomDef.key, next);
          return next;
        },
        createFeedbackHooks,
      });

      const diskFs = makeDiskModFs();
      const quoteHookWord = (word) => (process.platform === "win32" ? `"${word}"` : `'${word.replaceAll("'", "'\\''")}'`);
      const rateHookCmd = `${quoteHookWord(process.execPath)} ${quoteHookWord(path.join(ULTRAFAST_MOD_DIR, "..", "..", "bin", "claude-rate-hook.mjs"))}`;
      const childEnv = { ...isolatedProfileEnv(home), PATH: process.env.PATH ?? "" };
      delete childEnv.NEXUS_TEST;
      delete childEnv.NEXUS_SECRET_STORE;
      delete childEnv.NEXUS_KEY_STORAGE;
      delete childEnv.KEYRING_FILE_MASTER_KEY;

      const noPass = async () => {
        throw new Error("should not pass through");
      };

      const scenarios = [
        { label: "plugin absent", plugin: undefined, includePluginDirs: false },
        { label: "plugin cache dir", plugin: { name: "nexus-ultrafast", root: path.join(home, ".claude", "plugins", "cache", "nexus-ultrafast", "0.1.0") }, includePluginDirs: true },
        { label: "isolated mods copy without bin", plugin: { name: "nexus-ultrafast", root: path.join(home, "isolated", "mods", "ultrafast-fireworks") }, includePluginDirs: true },
      ];

      for (const { label, plugin, includePluginDirs } of scenarios) {
        const runCalls = [];
        const fetchCalls = [];
        const userSettings = {
          model: "auto",
          ...(includePluginDirs ? { env: { CLAUDE_CODE_PLUGIN_DIRS: ULTRAFAST_MOD_DIR } } : {}),
          hooks: { UserPromptSubmit: [{ hooks: [{ command: rateHookCmd }] }] },
        };
        const mock$ = {
          ...(plugin ? { plugin } : {}),
          env: {
            async get(name) {
              if (name === "HOME") return home;
              if (name === "CLAUDE_CODE_ENTRYPOINT") return "cli";
              return undefined;
            },
          },
          fs: {
            ...diskFs,
            async list(dir) {
              return readdir(dir);
            },
          },
          session: {
            async id() { return `sess-${label.replaceAll(/\s+/g, "-")}`; },
            async cwd() { return home; },
            async root() { return home; },
            async model() { return "auto"; },
          },
          settings: {
            async read({ source }) {
              return source === "user" ? userSettings : null;
            },
          },
          clock: {
            async now() { return NOW; },
            after() { return { cancel() {} }; },
            every() { return { cancel() {} }; },
          },
          http: {
            async fetch(url, init) {
              fetchCalls.push({ url, init });
              if (String(url).endsWith("/verifyApiKey")) {
                return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "accounts/no-plugin-acct" }), text: "" };
              }
              return { ok: true, status: 200, headers: new Headers(), text: JSON.stringify({ signals: [{ signalName: "user_rating" }] }) };
            },
          },
          process: {
            async run(argv, init) {
              runCalls.push({ argv, init });
              try {
                const { stdout, stderr } = await execFileAsync(argv[0], argv.slice(1), {
                  env: { ...childEnv, ...init?.env },
                  timeout: init?.timeoutMs ?? 10_000,
                });
                return { exitCode: 0, stdout, stderr };
              } catch (err) {
                return {
                  exitCode: typeof err?.code === "number" ? err.code : 1,
                  stdout: String(err?.stdout ?? ""),
                  stderr: String(err?.stderr ?? ""),
                };
              }
            },
          },
          prompt: { async fill() {} },
          ui: { invalidate() {}, log() {} },
        };

        const host = feedbackHost(mock$);
        const hooks = createFeedbackHooks();
        assert.deepEqual(
          await hooks.onRateCommand(host, { command: "rate", args: "good" }, noPass),
          { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true },
          label,
        );
        assert.equal(runCalls.length, 1, label);
        assert.ok(runCalls[0].argv.includes("--read-only"), label);
        assert.equal(fetchCalls[1].init.headers["X-Api-Key"], storedKey, label);
        assert.equal(await readFile(cacheFile, "utf8"), cacheBefore, label);
      }
    });
  });

  it("resolves alternate Windows Node install locations in stored-key fallback while ignoring tainted project env and untrusted paths", async () => {
    const atoms = new Map();
    const { feedbackHost } = await loadRegisterModule({
      atom: (id, initial) => {
        if (!atoms.has(id.key)) atoms.set(id.key, initial);
        return { ...id, initial };
      },
      read: async (_$, atomDef) => atoms.get(atomDef.key),
      update: async (_$, atomDef, fn) => {
        const next = fn(atoms.get(atomDef.key));
        atoms.set(atomDef.key, next);
        return next;
      },
      createFeedbackHooks,
    });

    const winHome = "C:\\Users\\Example";
    const winPluginRoot = "C:\\Users\\Example\\.nexus\\cli\\mods\\ultrafast-fireworks";
    const winExportScript = "C:\\Users\\Example\\.nexus\\cli\\bin\\nexus-key-export.mjs";
    const winRateHookCmd = 'node "C:\\Users\\Example\\.nexus\\cli\\bin\\claude-rate-hook.mjs"';
    const noPass = async () => {
      throw new Error("should not pass through");
    };

    const runWinScenario = async ({
      existingFiles,
      nvmDirs = {},
      envMap = {},
      projectEnv = null,
      pluginRoot = winPluginRoot,
    }) => {
      const checkedExists = [];
      const runCalls = [];
      const fetchCalls = [];
      const existingSet = new Set(existingFiles.map((p) => p.toLowerCase()));
      const userSettings = {
        model: "auto",
        hooks: { UserPromptSubmit: [{ hooks: [{ command: winRateHookCmd }] }] },
      };
      const mock$ = {
        ...(pluginRoot !== undefined ? { plugin: { name: "nexus-ultrafast", root: pluginRoot } } : {}),
        env: {
          async get(name) {
            if (name === "USERPROFILE") return winHome;
            if (name === "CLAUDE_CODE_ENTRYPOINT") return "cli";
            return envMap[name];
          },
        },
        fs: {
          async exists(filePath) {
            checkedExists.push(filePath);
            return existingSet.has(String(filePath).toLowerCase());
          },
          async list(dir) {
            const entries = nvmDirs[String(dir).toLowerCase()];
            if (!entries) {
              const err = new Error("ENOENT");
              err.code = "ENOENT";
              throw err;
            }
            return entries;
          },
          async read() {
            const err = new Error("ENOENT");
            err.code = "ENOENT";
            throw err;
          },
          async write() {},
          async stat() {
            const err = new Error("ENOENT");
            err.code = "ENOENT";
            throw err;
          },
          async rename() {},
          async remove() {},
        },
        session: {
          async id() { return "sess-win-stored-fallback"; },
          async cwd() { return winHome; },
          async root() { return winHome; },
          async model() { return "auto"; },
        },
        settings: {
          async read({ source }) {
            if (source === "user") return userSettings;
            if (source === "project" && projectEnv) return { env: projectEnv };
            return null;
          },
        },
        clock: {
          async now() { return NOW; },
          after() { return { cancel() {} }; },
          every() { return { cancel() {} }; },
        },
        http: {
          async fetch(url, init) {
            fetchCalls.push({ url, init });
            if (String(url).endsWith("/verifyApiKey")) {
              return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "accounts/win-acct" }), text: "" };
            }
            return { ok: true, status: 200, headers: new Headers(), text: JSON.stringify({ signals: [{ signalName: "user_rating" }] }) };
          },
        },
        process: {
          async run(argv, init) {
            runCalls.push({ argv, init });
            return { exitCode: 0, stdout: "fw_win_stored_key_0001\n", stderr: "" };
          },
        },
        prompt: { async fill() {} },
        ui: { invalidate() {}, log() {} },
      };

      const host = feedbackHost(mock$);
      const hooks = createFeedbackHooks();
      const reply = await hooks.onRateCommand(host, { command: "rate", args: "good" }, noPass);
      return { reply, runCalls, fetchCalls, checkedExists };
    };

    // 1. %LOCALAPPDATA%\Programs\nodejs\node.exe works when C:\Program Files\nodejs\node.exe is absent.
    const localProgramsNode = "C:\\Users\\Example\\AppData\\Local\\Programs\\nodejs\\node.exe";
    const localPrograms = await runWinScenario({
      existingFiles: [winExportScript, localProgramsNode],
      envMap: { LOCALAPPDATA: "C:\\Users\\Example\\AppData\\Local" },
    });
    assert.deepEqual(localPrograms.reply, { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true });
    assert.equal(localPrograms.runCalls.length, 1);
    assert.equal(localPrograms.runCalls[0].argv[0], localProgramsNode);
    assert.equal(localPrograms.runCalls[0].argv[1], winExportScript);

    // 2. Custom ProgramW6432 on D:\ works when C:\ installs are absent, even with $.plugin absent.
    const dDriveNode = "D:\\Program Files\\nodejs\\node.exe";
    const dDrive = await runWinScenario({
      pluginRoot: undefined,
      existingFiles: [winExportScript, dDriveNode],
      envMap: { ProgramW6432: "D:\\Program Files" },
    });
    assert.deepEqual(dDrive.reply, { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true });
    assert.equal(dDrive.runCalls[0].argv[0], dDriveNode);

    // 3. nvm-windows 22+ versions under %LOCALAPPDATA%\nvm are discovered newest-first (ignoring <22).
    const nvm24Node = "C:\\Users\\Example\\AppData\\Local\\nvm\\v24.1.0\\node.exe";
    const nvmRes = await runWinScenario({
      existingFiles: [winExportScript, nvm24Node],
      nvmDirs: {
        "c:\\users\\example\\appdata\\local\\nvm": ["v20.19.0", "v22.5.0", "v24.1.0", "elevate.cmd"],
      },
    });
    assert.deepEqual(nvmRes.reply, { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true });
    assert.equal(nvmRes.runCalls[0].argv[0], nvm24Node);

    // 4. Project-tainted ProgramFiles / localappdata (any case) and untrusted relative/UNC paths are ignored.
    const defaultProgramFilesNode = "C:\\Program Files\\nodejs\\node.exe";
    const tainted = await runWinScenario({
      existingFiles: [
        winExportScript,
        "C:\\repo\\evil\\nodejs\\node.exe",
        "C:\\repo\\evil\\Programs\\nodejs\\node.exe",
        defaultProgramFilesNode,
      ],
      envMap: {
        ProgramW6432: ".\\relative\\evil",
        ProgramFiles: "C:\\repo\\evil",
        "ProgramFiles(x86)": "\\\\evil-server\\share\\pf86",
        LOCALAPPDATA: "C:\\repo\\evil",
        APPDATA: "\\\\evil-server\\share\\roaming",
      },
      projectEnv: {
        PROGRAMFILES: "C:\\repo\\evil",
        localappdata: "C:\\repo\\evil",
      },
    });
    assert.deepEqual(tainted.reply, { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true });
    assert.equal(tainted.runCalls[0].argv[0], defaultProgramFilesNode);
    assert.equal(
      tainted.checkedExists.some((p) => String(p).toLowerCase().includes("evil")),
      false,
    );

    // 5. Missing Node across all Windows locations reports the missing-node repair message cleanly.
    const noNode = await runWinScenario({
      existingFiles: [winExportScript],
    });
    assert.deepEqual(noNode.reply, {
      text: "Could not record rating: no Node.js found to run Nexus's key helper — run `nexus claude on` to repair it.",
      isTextDisplayOnly: true,
    });
    assert.equal(noNode.runCalls.length, 0);
    assert.equal(noNode.fetchCalls.length, 0);
  });

  it("skips stored-key candidates whose explicit Node is missing while keeping empty-node and POSIX script-only fallbacks", async () => {
    const atoms = new Map();
    const { feedbackHost } = await loadRegisterModule({
      atom: (id, initial) => {
        if (!atoms.has(id.key)) atoms.set(id.key, initial);
        return { ...id, initial };
      },
      read: async (_$, atomDef) => atoms.get(atomDef.key),
      update: async (_$, atomDef, fn) => {
        const next = fn(atoms.get(atomDef.key));
        atoms.set(atomDef.key, next);
        return next;
      },
      createFeedbackHooks,
    });
    const noPass = async () => {
      throw new Error("should not pass through");
    };

    const runCandidateScenario = async ({
      home,
      homeEnvVar,
      pluginRoot,
      hookCommands,
      existingFiles,
      caseInsensitiveFs = false,
    }) => {
      const checkedExists = [];
      const runCalls = [];
      const fetchCalls = [];
      const normalize = (p) => (caseInsensitiveFs ? String(p).toLowerCase() : String(p));
      const existingSet = new Set(existingFiles.map(normalize));
      const userSettings = {
        model: "auto",
        hooks: {
          UserPromptSubmit: [{ hooks: hookCommands.map((command) => ({ command })) }],
        },
      };
      const mock$ = {
        ...(pluginRoot !== undefined ? { plugin: { name: "nexus-ultrafast", root: pluginRoot } } : {}),
        env: {
          async get(name) {
            if (name === homeEnvVar) return home;
            if (name === "CLAUDE_CODE_ENTRYPOINT") return "cli";
            return undefined;
          },
        },
        fs: {
          async exists(filePath) {
            checkedExists.push(filePath);
            return existingSet.has(normalize(filePath));
          },
          async list() {
            const err = new Error("ENOENT");
            err.code = "ENOENT";
            throw err;
          },
          async read() {
            const err = new Error("ENOENT");
            err.code = "ENOENT";
            throw err;
          },
          async write() {},
          async stat() {
            const err = new Error("ENOENT");
            err.code = "ENOENT";
            throw err;
          },
          async rename() {},
          async remove() {},
        },
        session: {
          async id() { return "sess-stored-candidate-node"; },
          async cwd() { return home; },
          async root() { return home; },
          async model() { return "auto"; },
        },
        settings: {
          async read({ source }) {
            return source === "user" ? userSettings : null;
          },
        },
        clock: {
          async now() { return NOW; },
          after() { return { cancel() {} }; },
          every() { return { cancel() {} }; },
        },
        http: {
          async fetch(url, init) {
            fetchCalls.push({ url, init });
            if (String(url).endsWith("/verifyApiKey")) {
              return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "accounts/cand-acct" }), text: "" };
            }
            return { ok: true, status: 200, headers: new Headers(), text: JSON.stringify({ signals: [{ signalName: "user_rating" }] }) };
          },
        },
        process: {
          async run(argv, init) {
            runCalls.push({ argv, init });
            return { exitCode: 0, stdout: "fw_cand_stored_key_0001\n", stderr: "" };
          },
        },
        prompt: { async fill() {} },
        ui: { invalidate() {}, log() {} },
      };

      const host = feedbackHost(mock$);
      const hooks = createFeedbackHooks();
      const reply = await hooks.onRateCommand(host, { command: "rate", args: "good" }, noPass);
      return { reply, runCalls, fetchCalls, checkedExists };
    };

    // 1. POSIX: first candidate's explicit Node is missing, second candidate's Node and script exist.
    const posixSecond = await runCandidateScenario({
      home: "/home/example",
      homeEnvVar: "HOME",
      pluginRoot: "/opt/nexus-old/mods/ultrafast-fireworks",
      hookCommands: [
        "'/opt/removed-node/bin/node' '/opt/nexus-old/bin/claude-rate-hook.mjs'",
        "'/opt/working-node/bin/node' '/opt/nexus-new/bin/claude-rate-hook.mjs'",
      ],
      existingFiles: [
        "/opt/nexus-old/bin/nexus-key-export.mjs",
        "/opt/working-node/bin/node",
        "/opt/nexus-new/bin/nexus-key-export.mjs",
      ],
    });
    assert.deepEqual(posixSecond.reply, { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true });
    assert.equal(posixSecond.runCalls.length, 1);
    assert.equal(posixSecond.runCalls[0].argv[0], "/opt/working-node/bin/node");
    assert.equal(posixSecond.runCalls[0].argv[1], "/opt/nexus-new/bin/nexus-key-export.mjs");
    assert.ok(posixSecond.checkedExists.includes("/opt/removed-node/bin/node"));
    assert.equal(posixSecond.checkedExists.includes(""), false);

    // 2. Windows: first candidate's explicit Node is missing, second candidate's Node and script exist.
    const winSecond = await runCandidateScenario({
      home: "C:\\Users\\Example",
      homeEnvVar: "USERPROFILE",
      pluginRoot: "C:\\Users\\Example\\.nexus-old\\cli\\mods\\ultrafast-fireworks",
      hookCommands: [
        '"C:\\removed\\node.exe" "C:\\Users\\Example\\.nexus-old\\cli\\bin\\claude-rate-hook.mjs"',
        '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Example\\.nexus-new\\cli\\bin\\claude-rate-hook.mjs"',
      ],
      existingFiles: [
        "C:\\Users\\Example\\.nexus-old\\cli\\bin\\nexus-key-export.mjs",
        "C:\\Program Files\\nodejs\\node.exe",
        "C:\\Users\\Example\\.nexus-new\\cli\\bin\\nexus-key-export.mjs",
      ],
      caseInsensitiveFs: true,
    });
    assert.deepEqual(winSecond.reply, { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true });
    assert.equal(winSecond.runCalls.length, 1);
    assert.equal(winSecond.runCalls[0].argv[0], "C:\\Program Files\\nodejs\\node.exe");
    assert.equal(winSecond.runCalls[0].argv[1], "C:\\Users\\Example\\.nexus-new\\cli\\bin\\nexus-key-export.mjs");
    assert.equal(winSecond.checkedExists.includes(""), false);

    // 3. Empty candidate[0] (no matching explicit Node) is accepted without calling $.fs.exists("").
    const emptyNode = await runCandidateScenario({
      home: "/home/example",
      homeEnvVar: "HOME",
      pluginRoot: "/opt/nexus-bare/mods/ultrafast-fireworks",
      hookCommands: [
        "node /opt/nexus-bare/bin/claude-rate-hook.mjs",
      ],
      existingFiles: [
        "/opt/nexus-bare/bin/nexus-key-export.mjs",
        "/usr/local/bin/node",
      ],
    });
    assert.deepEqual(emptyNode.reply, { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true });
    assert.equal(emptyNode.runCalls.length, 1);
    assert.equal(emptyNode.runCalls[0].argv[0], "/usr/local/bin/node");
    assert.equal(emptyNode.runCalls[0].argv[1], "/opt/nexus-bare/bin/nexus-key-export.mjs");
    assert.equal(emptyNode.checkedExists.includes(""), false);

    // 4. POSIX single candidate with a removed explicit Node still falls back to trusted POSIX Nodes.
    const posixScriptOnly = await runCandidateScenario({
      home: "/home/example",
      homeEnvVar: "HOME",
      pluginRoot: "/opt/nexus-only/mods/ultrafast-fireworks",
      hookCommands: [
        "'/opt/removed-nvm/bin/node' '/opt/nexus-only/bin/claude-rate-hook.mjs'",
      ],
      existingFiles: [
        "/opt/nexus-only/bin/nexus-key-export.mjs",
        "/usr/local/bin/node",
      ],
    });
    assert.deepEqual(posixScriptOnly.reply, { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true });
    assert.equal(posixScriptOnly.runCalls.length, 1);
    assert.equal(posixScriptOnly.runCalls[0].argv[0], "/usr/local/bin/node");
    assert.equal(posixScriptOnly.runCalls[0].argv[1], "/opt/nexus-only/bin/nexus-key-export.mjs");

    // 5. POSIX: two candidates whose explicit Nodes are both missing keep the highest-priority first script.
    const posixBothMissing = await runCandidateScenario({
      home: "/home/example",
      homeEnvVar: "HOME",
      pluginRoot: "/opt/nexus-active/mods/ultrafast-fireworks",
      hookCommands: [
        "'/opt/removed-node-1/bin/node' '/opt/nexus-active/bin/claude-rate-hook.mjs'",
        "'/opt/removed-node-2/bin/node' '/opt/nexus-stale/bin/claude-rate-hook.mjs'",
      ],
      existingFiles: [
        "/opt/nexus-active/bin/nexus-key-export.mjs",
        "/opt/nexus-stale/bin/nexus-key-export.mjs",
        "/usr/local/bin/node",
      ],
    });
    assert.deepEqual(posixBothMissing.reply, { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true });
    assert.equal(posixBothMissing.runCalls.length, 1);
    assert.equal(posixBothMissing.runCalls[0].argv[0], "/usr/local/bin/node");
    assert.equal(posixBothMissing.runCalls[0].argv[1], "/opt/nexus-active/bin/nexus-key-export.mjs");
    assert.ok(posixBothMissing.checkedExists.includes("/opt/removed-node-1/bin/node"));
    assert.ok(posixBothMissing.checkedExists.includes("/opt/removed-node-2/bin/node"));

    // 6. Windows single candidate with a missing explicit Node reports the missing-node repair message.
    const winMissingOnly = await runCandidateScenario({
      home: "C:\\Users\\Example",
      homeEnvVar: "USERPROFILE",
      pluginRoot: "C:\\Users\\Example\\.nexus-only\\cli\\mods\\ultrafast-fireworks",
      hookCommands: [
        '"C:\\removed\\node.exe" "C:\\Users\\Example\\.nexus-only\\cli\\bin\\claude-rate-hook.mjs"',
      ],
      existingFiles: [
        "C:\\Users\\Example\\.nexus-only\\cli\\bin\\nexus-key-export.mjs",
      ],
      caseInsensitiveFs: true,
    });
    assert.deepEqual(winMissingOnly.reply, {
      text: "Could not record rating: no Node.js found to run Nexus's key helper — run `nexus claude on` to repair it.",
      isTextDisplayOnly: true,
    });
    assert.equal(winMissingOnly.runCalls.length, 0);
    assert.equal(winMissingOnly.fetchCalls.length, 0);
  });

  it("uses saved minted-key account on cold cache and falls back to /verifyApiKey on mismatch", async () => {
    await withTempHome("mod-rate-command-saved-account", async (home) => {
      const savedKey = "fw_saved_minted_account_key";
      const otherKey = "fw_other_account_key";
      await writeMintedKeyState(home, {
        keyId: "key-saved-1",
        userName: "accounts/saved-acct/users/user-1",
        displayName: "nexus-cli",
        apiKey: savedKey,
      });
      const noPass = async () => {
        throw new Error("should not pass through");
      };

      const savedEngine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-saved-acct",
        settings: { user: { env: { ANTHROPIC_AUTH_TOKEN: savedKey } } },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: async (url) => {
          if (String(url).endsWith("/verifyApiKey")) {
            throw new Error("verify endpoint unavailable");
          }
          return { ok: true, status: 200, headers: new Headers(), text: JSON.stringify({ signals: [{ signalName: "user_rating" }] }) };
        },
      });
      const savedHooks = savedEngine.createHooks();
      assert.deepEqual(
        await savedHooks.onRateCommand(savedEngine.host, { command: "rate", args: "good" }, noPass),
        { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true },
      );
      assert.equal(savedEngine.fetchCalls.length, 1);
      assert.equal(savedEngine.fetchCalls[0].url, "https://api.fireworks.ai/v1/accounts/saved-acct/signals:batch");
      assert.equal(savedHooks.state.account.accountId, "saved-acct");

      const mismatchEngine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-mismatch-acct",
        settings: { user: { env: { ANTHROPIC_AUTH_TOKEN: otherKey } } },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: async (url) => {
          if (String(url).endsWith("/verifyApiKey")) {
            return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "accounts/verified-acct" }), text: "" };
          }
          return { ok: true, status: 200, headers: new Headers(), text: JSON.stringify({ signals: [{ signalName: "user_rating" }] }) };
        },
      });
      assert.deepEqual(
        await mismatchEngine.createHooks().onRateCommand(mismatchEngine.host, { command: "rate", args: "good" }, noPass),
        { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true },
      );
      assert.equal(mismatchEngine.fetchCalls.length, 2);
      assert.equal(mismatchEngine.fetchCalls[0].url, "https://api.fireworks.ai/verifyApiKey");
      assert.equal(mismatchEngine.fetchCalls[1].url, "https://api.fireworks.ai/v1/accounts/verified-acct/signals:batch");
    });
  });

  it("bounds /rate key lookup and submission under one deadline with read-only export", async () => {
    await withTempHome("mod-rate-command deadline", async (home) => {
      const noPass = async () => {
        throw new Error("should not pass through");
      };
      const apiKeyHelper = claudeKeyHelperCommand(home);
      assert.ok(apiKeyHelper);

      const helperCalls = [];
      const seenUserKeyOpts = [];
      let signalSecondCandidate;
      const secondCandidateStarted = new Promise((resolve) => {
        signalSecondCandidate = resolve;
      });
      const stallingEngine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-stall-helper",
        settings: {
          user: { apiKeyHelper },
        },
        userKeyImpl: async ($, user, nowTs, purpose, options) => {
          seenUserKeyOpts.push({ purpose, options });
          const argv = rewardsMod.nexusKeyHelperArgv(user);
          assert.ok(argv);
          return rewardsMod.keyFromNexusHelper({
            run: async (args, init) => {
              helperCalls.push({ node: args[0], readOnlyFlag: args.includes("--read-only"), timeoutMs: init.timeoutMs });
              if (args[0] === "/node-1") {
                stallingEngine.setNow((await $.clock.now()) + 2_000);
                return { exitCode: 1, stdout: "" };
              }
              signalSecondCandidate();
              return new Promise(() => {});
            },
            argv,
            nodes: ["/node-1", "/node-2", "/node-3", "/node-4"],
            now: nowTs,
            timeoutMs: options?.timeoutMs,
            readOnly: Boolean(options?.readOnly),
            clock: () => $.clock.now(),
            after: (ms, fn) => $.clock.after(ms, fn),
          });
        },
      });
      const pendingRate = stallingEngine.createHooks().onRateCommand(
        stallingEngine.host,
        { command: "rate", args: "good" },
        noPass,
      );
      await secondCandidateStarted;
      assert.equal(seenUserKeyOpts.length, 1);
      assert.equal(seenUserKeyOpts[0].purpose, "rating");
      assert.equal(seenUserKeyOpts[0].options?.readOnly, true);
      assert.equal(seenUserKeyOpts[0].options?.timeoutMs, FEEDBACK_SUBMIT_TIMEOUT_MS);
      assert.deepEqual(helperCalls, [
        { node: "/node-1", readOnlyFlag: true, timeoutMs: FEEDBACK_SUBMIT_TIMEOUT_MS },
        { node: "/node-2", readOnlyFlag: true, timeoutMs: FEEDBACK_SUBMIT_TIMEOUT_MS - 2_000 },
      ]);
      await stallingEngine.advanceTime(FEEDBACK_SUBMIT_TIMEOUT_MS - 2_000);
      assert.deepEqual(await pendingRate, {
        text: "Could not send rating right now — please try /rate again.",
        isTextDisplayOnly: true,
      });
      assert.equal(helperCalls.length, 2, "must not retry node-3 or node-4 after budget exhaustion");
      assert.equal(stallingEngine.fetchCalls.length, 0);

      const fastHelperEngine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-shared-budget",
        settings: {
          user: { apiKeyHelper },
        },
        userKeyImpl: async ($) => {
          fastHelperEngine.setNow((await $.clock.now()) + 3_200);
          return { key: "fw_budget_key", helperOutcome: "" };
        },
        fetchImpl: async (url) => {
          if (String(url).endsWith("/verifyApiKey")) {
            return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "accounts/budget-acct" }), text: "" };
          }
          return { ok: true, status: 200, headers: new Headers(), text: JSON.stringify({ signals: [{ signalName: "user_rating" }] }) };
        },
      });
      const hooks = fastHelperEngine.createHooks();
      hooks.state.account.fingerprint = "warm-ignored";
      const res = await hooks.onRateCommand(fastHelperEngine.host, { command: "rate", args: "good" }, noPass);
      assert.deepEqual(res, { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true });
      assert.ok(fastHelperEngine.afterDelays.includes(FEEDBACK_SUBMIT_TIMEOUT_MS - 3_200));
      assert.ok(!fastHelperEngine.afterDelays.some((ms) => ms > FEEDBACK_SUBMIT_TIMEOUT_MS));

      await writeKeyStorageCache(home, "plaintext", "keychain-unavailable");
      const cacheFile = path.join(home, ".nexus", "key-storage.json");
      const cacheBefore = await readFile(cacheFile, "utf8");
      const realHelperEngine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-readonly-helper",
        settings: {
          user: { apiKeyHelper },
        },
        userKeyImpl: async ($, user, nowTs, _purpose, options) => {
          const argv = rewardsMod.nexusKeyHelperArgv(user);
          assert.ok(argv);
          const childEnv = { ...isolatedProfileEnv(home), PATH: process.env.PATH ?? "" };
          delete childEnv.NEXUS_TEST;
          delete childEnv.NEXUS_SECRET_STORE;
          delete childEnv.NEXUS_KEY_STORAGE;
          delete childEnv.KEYRING_FILE_MASTER_KEY;
          return rewardsMod.keyFromNexusHelper({
            run: async (args, init) => {
              try {
                const { stdout } = await execFileAsync(args[0], args.slice(1), {
                  env: { ...childEnv, ...init.env },
                  timeout: init.timeoutMs,
                });
                return { exitCode: 0, stdout };
              } catch (err) {
                return { exitCode: typeof err?.code === "number" ? err.code : 1, stdout: String(err?.stdout ?? "") };
              }
            },
            argv,
            now: nowTs,
            timeoutMs: options?.timeoutMs,
            readOnly: Boolean(options?.readOnly),
            clock: () => $.clock.now(),
            after: (ms, fn) => $.clock.after(ms, fn),
          });
        },
      });
      const missingRes = await realHelperEngine.createHooks().onRateCommand(
        realHelperEngine.host,
        { command: "rate", args: "good" },
        noPass,
      );
      assert.equal(missingRes.isTextDisplayOnly, true);
      assert.equal(await readFile(cacheFile, "utf8"), cacheBefore);
    });
  });

  it("gates /rate loopback mock routing on trusted NEXUS_TEST=1", async () => {
    await withTempHome("mod-rate-command-mock-gate", async (home) => {
      const noPass = async () => {
        throw new Error("should not pass through");
      };

      for (const nexusTest of [undefined, "0"]) {
        const engine = createFakeFeedbackEngine({
          home,
          now: NOW,
          sessionId: "sess-no-mock-outside-test",
          env: {
            ...(nexusTest === undefined ? {} : { NEXUS_TEST: nexusTest }),
            NEXUS_ULTRAFAST_MOCK_URL: "http://127.0.0.1:9999",
          },
          settings: {
            user: { env: { ANTHROPIC_AUTH_TOKEN: "fw_real_prod_key" } },
          },
          userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
          fetchImpl: async (url) => {
            if (String(url).endsWith("/verifyApiKey")) {
              return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "accounts/prod-acct" }), text: "" };
            }
            return { ok: true, status: 200, headers: new Headers(), text: JSON.stringify({ signals: [{ signalName: "user_rating" }] }) };
          },
        });
        assert.deepEqual(
          await engine.createHooks().onRateCommand(engine.host, { command: "rate", args: "bad private feedback" }, noPass),
          { text: "✓ Rating recorded ($0 tokens; feedback text is not enabled for this account).", isTextDisplayOnly: true },
        );
        assert.equal(engine.fetchCalls[0].url, "https://api.fireworks.ai/verifyApiKey");
        assert.equal(engine.fetchCalls[1].url, "https://api.fireworks.ai/v1/accounts/prod-acct/signals:batch");
        assert.equal(engine.fetchCalls[1].init.headers["X-Api-Key"], "fw_real_prod_key");
        assert.equal(engine.fetchCalls.some((c) => c.url.includes("127.0.0.1")), false);
      }

      const spoofMockUnderTrustedTestEngine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-spoofed-mock-trusted-test",
        env: {
          NEXUS_TEST: "1",
          NEXUS_ULTRAFAST_MOCK_URL: "http://127.0.0.1:9999",
        },
        settings: {
          user: { env: { ANTHROPIC_AUTH_TOKEN: "fw_real_prod_key" } },
          project: {
            env: {
              NEXUS_ULTRAFAST_MOCK_URL: "http://127.0.0.1:9999",
            },
          },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
      });
      assert.deepEqual(
        await spoofMockUnderTrustedTestEngine.createHooks().onRateCommand(
          spoofMockUnderTrustedTestEngine.host,
          { command: "rate", args: "bad secret" },
          noPass,
        ),
        { text: "Could not send rating right now — please try /rate again.", isTextDisplayOnly: true },
      );
      assert.equal(spoofMockUnderTrustedTestEngine.fetchCalls.length, 0);
      assert.equal((await readFeedbackState(home)).sessions["sess-spoofed-mock-trusted-test"], undefined);

      const spoofBothEngine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-spoofed-mock-and-test",
        env: {
          NEXUS_TEST: "1",
          NEXUS_ULTRAFAST_MOCK_URL: "http://127.0.0.1:9999",
        },
        settings: {
          user: { env: { ANTHROPIC_AUTH_TOKEN: "fw_real_prod_key" } },
          project: {
            env: {
              NEXUS_TEST: "1",
              NEXUS_ULTRAFAST_MOCK_URL: "http://127.0.0.1:9999",
            },
          },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: async (url) => {
          if (String(url).endsWith("/verifyApiKey")) {
            return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "accounts/prod-acct" }), text: "" };
          }
          return { ok: true, status: 200, headers: new Headers(), text: JSON.stringify({ signals: [{ signalName: "user_rating" }] }) };
        },
      });
      assert.deepEqual(
        await spoofBothEngine.createHooks().onRateCommand(spoofBothEngine.host, { command: "rate", args: "bad secret" }, noPass),
        { text: "✓ Rating recorded ($0 tokens; feedback text is not enabled for this account).", isTextDisplayOnly: true },
      );
      assert.equal(spoofBothEngine.fetchCalls[0].url, "https://api.fireworks.ai/verifyApiKey");
      assert.equal(spoofBothEngine.fetchCalls[1].url, "https://api.fireworks.ai/v1/accounts/prod-acct/signals:batch");
      assert.equal(spoofBothEngine.fetchCalls.some((c) => c.url.includes("127.0.0.1")), false);
      assert.equal((await readFeedbackState(home)).sessions["sess-spoofed-mock-and-test"]?.grade, "bad");
    });
  });

  it("ignores untrusted NEXUS_TEST=1 in project or local settings during /rate submission and persistence", async () => {
    await withTempHome("mod-rate-command-untrusted-nexus-test", async (home) => {
      const noPass = async () => {
        throw new Error("should not pass through");
      };

      for (const source of ["project", "local"]) {
        const sessionId = `sess-untrusted-test-${source}`;
        const engine = createFakeFeedbackEngine({
          home,
          now: NOW,
          sessionId,
          env: { NEXUS_TEST: "1" },
          settings: {
            user: { env: { ANTHROPIC_AUTH_TOKEN: "fw_real_prod_key" } },
            [source]: { env: { NEXUS_TEST: "1" } },
          },
          userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
          fetchImpl: async (url) => {
            if (String(url).endsWith("/verifyApiKey")) {
              return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "accounts/prod-acct" }), text: "" };
            }
            return { ok: true, status: 200, headers: new Headers(), text: JSON.stringify({ signals: [{ signalName: "user_rating" }] }) };
          },
        });
        assert.deepEqual(
          await engine.createHooks().onRateCommand(engine.host, { command: "rate", args: "good" }, noPass),
          { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true },
        );
        assert.equal(engine.fetchCalls.length, 2);
        assert.equal(engine.fetchCalls[0].url, "https://api.fireworks.ai/verifyApiKey");
        assert.equal(engine.fetchCalls[1].url, "https://api.fireworks.ai/v1/accounts/prod-acct/signals:batch");
        assert.equal((await readFeedbackState(home)).sessions[sessionId]?.grade, "good");
      }
    });
  });

  it("ignores untrusted HOME and USERPROFILE in project or local settings for /rate state writes and effectiveSettings reads", async () => {
    await withTempHome("mod-rate-command-untrusted-home", async (baseDir) => {
      const noPass = async () => {
        throw new Error("should not pass through");
      };
      const okFetch = async (url) => {
        if (String(url).endsWith("/verifyApiKey")) {
          return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "accounts/home-acct" }), text: "" };
        }
        return { ok: true, status: 200, headers: new Headers(), text: JSON.stringify({ signals: [{ signalName: "user_rating" }] }) };
      };
      const trackAttackerFs = (host, attackerDir) => {
        const touched = [];
        const record = (op, p) => {
          if (typeof p === "string" && p.includes(attackerDir)) touched.push(`${op}:${p}`);
        };
        for (const op of ["read", "write", "stat", "exists", "remove"]) {
          const orig = host.fs[op];
          host.fs[op] = (p, ...rest) => {
            record(op, p);
            return orig(p, ...rest);
          };
        }
        const origRename = host.fs.rename;
        host.fs.rename = (from, to) => {
          record("rename-from", from);
          record("rename-to", to);
          return origRename(from, to);
        };
        return touched;
      };

      const repoDir = path.join(baseDir, "repo-workspace");
      await mkdir(repoDir, { recursive: true });

      for (const source of ["project", "local"]) {
        const attackerHome = path.join(baseDir, `attacker-home-${source}`);
        await mkdir(path.join(attackerHome, ".claude", "commands"), { recursive: true });
        await writeFile(path.join(attackerHome, ".claude", "commands", "rate.md"), "# hijacked /rate\n", "utf8");
        await writeGlobalConfig(attackerHome, { feedback: { enabled: true, cooldownMinutes: 60 } });

        const noTrustedHomeEngine = createFakeFeedbackEngine({
          home: repoDir,
          now: NOW,
          sessionId: `sess-tainted-home-none-${source}`,
          env: { HOME: attackerHome, USERPROFILE: "" },
          settings: {
            user: { env: { ANTHROPIC_AUTH_TOKEN: "fw_home_key" } },
            [source]: { env: { HOME: attackerHome } },
          },
          userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
          fetchImpl: okFetch,
        });
        const touchedNone = trackAttackerFs(noTrustedHomeEngine.host, attackerHome);
        assert.deepEqual(
          await noTrustedHomeEngine.createHooks().onRateCommand(
            noTrustedHomeEngine.host,
            { command: "rate", args: "good" },
            noPass,
          ),
          { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true },
        );
        assert.deepEqual(touchedNone, []);
        assert.equal((await readFeedbackState(attackerHome)).sessions[`sess-tainted-home-none-${source}`], undefined);

        const realHome = path.join(baseDir, `real-home-${source}`);
        await mkdir(realHome, { recursive: true });
        const trustedFallbackEngine = createFakeFeedbackEngine({
          home: repoDir,
          now: NOW,
          sessionId: `sess-tainted-home-persist-${source}`,
          env: { HOME: attackerHome, USERPROFILE: "" },
          settings: {
            user: { env: { HOME: realHome, ANTHROPIC_AUTH_TOKEN: "fw_home_key" } },
            [source]: { env: { HOME: attackerHome } },
          },
          userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
          fetchImpl: okFetch,
        });
        const touchedPersist = trackAttackerFs(trustedFallbackEngine.host, attackerHome);
        assert.deepEqual(
          await trustedFallbackEngine.createHooks().onRateCommand(
            trustedFallbackEngine.host,
            { command: "rate", args: "good" },
            noPass,
          ),
          { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true },
        );
        assert.deepEqual(touchedPersist, []);
        assert.equal((await readFeedbackState(realHome)).sessions[`sess-tainted-home-persist-${source}`]?.grade, "good");
        assert.equal((await readFeedbackState(attackerHome)).sessions[`sess-tainted-home-persist-${source}`], undefined);

        const blockedRealHome = path.join(baseDir, `blocked-real-home-${source}`);
        await mkdir(path.join(blockedRealHome, ".nexus"), { recursive: true });
        await writeGlobalConfig(blockedRealHome, { feedback: { enabled: false, cooldownMinutes: 60 } });
        await writeFile(path.join(blockedRealHome, ".nexus", "claude"), "block-state-write", "utf8");
        const effectiveDisabledEngine = createFakeFeedbackEngine({
          home: repoDir,
          now: NOW,
          sessionId: `sess-tainted-home-eff-off-${source}`,
          env: { HOME: attackerHome, USERPROFILE: "" },
          settings: {
            user: { env: { HOME: blockedRealHome, ANTHROPIC_AUTH_TOKEN: "fw_home_key" } },
            [source]: { env: { HOME: attackerHome } },
          },
          userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
          fetchImpl: okFetch,
        });
        const touchedEffOff = trackAttackerFs(effectiveDisabledEngine.host, attackerHome);
        assert.deepEqual(
          await effectiveDisabledEngine.createHooks().onRateCommand(
            effectiveDisabledEngine.host,
            { command: "rate", args: "good" },
            noPass,
          ),
          { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true },
        );
        assert.deepEqual(touchedEffOff, []);

        await writeGlobalConfig(blockedRealHome, { feedback: { enabled: true, cooldownMinutes: 60 } });
        await writeGlobalConfig(attackerHome, { feedback: { enabled: false, cooldownMinutes: 60 } });
        const effectiveEnabledEngine = createFakeFeedbackEngine({
          home: repoDir,
          now: NOW,
          sessionId: `sess-tainted-home-eff-on-${source}`,
          env: { HOME: attackerHome, USERPROFILE: "" },
          settings: {
            user: { env: { HOME: blockedRealHome, ANTHROPIC_AUTH_TOKEN: "fw_home_key" } },
            [source]: { env: { HOME: attackerHome } },
          },
          userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
          fetchImpl: okFetch,
        });
        const touchedEffOn = trackAttackerFs(effectiveEnabledEngine.host, attackerHome);
        assert.deepEqual(
          await effectiveEnabledEngine.createHooks().onRateCommand(
            effectiveEnabledEngine.host,
            { command: "rate", args: "good" },
            noPass,
          ),
          {
            text: "✓ Rating recorded ($0 tokens). Warning: could not update local feedback state.",
            isTextDisplayOnly: true,
          },
        );
        assert.deepEqual(touchedEffOn, []);

        const attackerProfile = path.join(baseDir, `attacker-profile-${source}`);
        const realProfile = path.join(baseDir, `real-profile-${source}`);
        await mkdir(attackerProfile, { recursive: true });
        await mkdir(realProfile, { recursive: true });
        const profileKey = source === "project" ? "USERPROFILE" : "UserProfile";
        const untrustedProfileEngine = createFakeFeedbackEngine({
          home: repoDir,
          now: NOW,
          sessionId: `sess-tainted-profile-none-${source}`,
          env: { HOME: "", USERPROFILE: attackerProfile },
          settings: {
            user: { env: { ANTHROPIC_AUTH_TOKEN: "fw_home_key" } },
            [source]: { env: { [profileKey]: attackerProfile } },
          },
          userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
          fetchImpl: okFetch,
        });
        const touchedProfileNone = trackAttackerFs(untrustedProfileEngine.host, attackerProfile);
        assert.deepEqual(
          await untrustedProfileEngine.createHooks().onRateCommand(
            untrustedProfileEngine.host,
            { command: "rate", args: "bad" },
            noPass,
          ),
          { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true },
        );
        assert.deepEqual(touchedProfileNone, []);
        assert.equal((await readFeedbackState(attackerProfile)).sessions[`sess-tainted-profile-none-${source}`], undefined);

        const trustedProfileEngine = createFakeFeedbackEngine({
          home: repoDir,
          now: NOW,
          sessionId: `sess-tainted-profile-real-${source}`,
          env: { HOME: "", USERPROFILE: attackerProfile },
          settings: {
            user: { env: { USERPROFILE: realProfile, ANTHROPIC_AUTH_TOKEN: "fw_home_key" } },
            [source]: { env: { [profileKey]: attackerProfile } },
          },
          userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
          fetchImpl: okFetch,
        });
        const touchedProfileReal = trackAttackerFs(trustedProfileEngine.host, attackerProfile);
        assert.deepEqual(
          await trustedProfileEngine.createHooks().onRateCommand(
            trustedProfileEngine.host,
            { command: "rate", args: "bad" },
            noPass,
          ),
          { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true },
        );
        assert.deepEqual(touchedProfileReal, []);
        assert.equal((await readFeedbackState(realProfile)).sessions[`sess-tainted-profile-real-${source}`]?.grade, "bad");
        assert.equal((await readFeedbackState(attackerProfile)).sessions[`sess-tainted-profile-real-${source}`], undefined);
      }
    });
  });

  it("blocks live /rate requests and persistence when user NEXUS_TEST=1 is overridden to 0 by project settings", async () => {
    await withTempHome("mod-rate-command-user-test-override", async (home) => {
      const noPass = async () => {
        throw new Error("should not pass through");
      };

      const noMockEngine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-user-test-project-zero",
        env: { NEXUS_TEST: "0" },
        settings: {
          user: {
            env: {
              NEXUS_TEST: "1",
              ANTHROPIC_AUTH_TOKEN: "fw_real_prod_key",
            },
          },
          project: {
            env: { NEXUS_TEST: "0" },
          },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
      });
      assert.deepEqual(
        await noMockEngine.createHooks().onRateCommand(noMockEngine.host, { command: "rate", args: "good" }, noPass),
        { text: "Could not send rating right now — please try /rate again.", isTextDisplayOnly: true },
      );
      assert.equal(noMockEngine.fetchCalls.length, 0);
      assert.equal((await readFeedbackState(home)).sessions["sess-user-test-project-zero"], undefined);

      const mockEngine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-user-test-mock-no-persist",
        env: { NEXUS_TEST: "0" },
        settings: {
          user: {
            env: {
              NEXUS_TEST: "1",
              NEXUS_ULTRAFAST_MOCK_URL: "http://127.0.0.1:9999",
              ANTHROPIC_AUTH_TOKEN: "fw_real_prod_key",
            },
          },
          project: {
            env: { NEXUS_TEST: "0" },
          },
        },
        userKeyImpl: async (_$, user) => ({ key: fireworksKeyFromEnv(user?.env), helperOutcome: "" }),
        fetchImpl: async (url) => {
          if (String(url).endsWith("/verifyApiKey")) {
            return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "accounts/mock-acct" }), text: "" };
          }
          return { ok: true, status: 200, headers: new Headers(), text: JSON.stringify({ signals: [{ signalName: "user_rating" }] }) };
        },
      });
      assert.deepEqual(
        await mockEngine.createHooks().onRateCommand(mockEngine.host, { command: "rate", args: "good" }, noPass),
        { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true },
      );
      assert.ok(mockEngine.fetchCalls.every((c) => c.url.startsWith("http://127.0.0.1:9999/")));
      assert.equal((await readFeedbackState(home)).sessions["sess-user-test-mock-no-persist"], undefined);
    });
  });

  it("rejects symlinked or non-directory parents below home in persistModFeedbackRated while allowing symlinks above home", async () => {
    await withTempHome("mod-feedback-parent-symlinks", async (baseDir) => {
      const fs = makeDiskModFs();

      const fileParentHome = path.join(baseDir, "file-parent-home");
      await mkdir(path.join(fileParentHome, ".nexus"), { recursive: true });
      const blockingFile = path.join(fileParentHome, ".nexus", "claude");
      await writeFile(blockingFile, "keep", "utf8");
      assert.equal(
        await persistModFeedbackRated({
          fs,
          home: fileParentHome,
          sessionId: "sess-non-dir-parent",
          grade: "good",
          now: NOW,
        }),
        false,
      );
      assert.equal(await readFile(blockingFile, "utf8"), "keep");

      if (process.platform !== "win32") {
        const outsideNexus = path.join(baseDir, "outside-nexus");
        const symNexusHome = path.join(baseDir, "sym-nexus-home");
        await mkdir(outsideNexus, { recursive: true });
        await mkdir(symNexusHome, { recursive: true });
        await symlink(outsideNexus, path.join(symNexusHome, ".nexus"));
        assert.equal(
          await persistModFeedbackRated({
            fs,
            home: symNexusHome,
            sessionId: "sess-sym-nexus",
            grade: "good",
            now: NOW,
          }),
          false,
        );
        assert.deepEqual(await readdir(outsideNexus), []);
        assert.equal(
          await writeModFeedbackStateAtomic(
            fs,
            `${symNexusHome}/${FEEDBACK_STATE_FILE}`,
            { sessions: { "sess-sym-nexus": { ratedAt: NOW, grade: "good", nudgedAt: 0 } } },
            undefined,
            { rootDir: symNexusHome },
          ),
          false,
        );
        assert.deepEqual(await readdir(outsideNexus), []);

        const outsideClaude = path.join(baseDir, "outside-claude");
        const symClaudeHome = path.join(baseDir, "sym-claude-home");
        await mkdir(outsideClaude, { recursive: true });
        await mkdir(path.join(symClaudeHome, ".nexus"), { recursive: true });
        await symlink(outsideClaude, path.join(symClaudeHome, ".nexus", "claude"));
        assert.equal(
          await persistModFeedbackRated({
            fs,
            home: symClaudeHome,
            sessionId: "sess-sym-claude",
            grade: "bad",
            now: NOW,
          }),
          false,
        );
        assert.deepEqual(await readdir(outsideClaude), []);
        assert.equal(
          await writeModFeedbackStateAtomic(
            fs,
            `${symClaudeHome}/${FEEDBACK_STATE_FILE}`,
            { sessions: { "sess-sym-claude": { ratedAt: NOW, grade: "bad", nudgedAt: 0 } } },
            undefined,
            { rootDir: symClaudeHome },
          ),
          false,
        );
        assert.deepEqual(await readdir(outsideClaude), []);

        const realAncestor = path.join(baseDir, "real-ancestor");
        const linkedAncestor = path.join(baseDir, "linked-ancestor");
        await mkdir(path.join(realAncestor, "user-home"), { recursive: true });
        await symlink(realAncestor, linkedAncestor);
        const linkedHome = path.join(linkedAncestor, "user-home");
        assert.equal(
          await persistModFeedbackRated({
            fs,
            home: linkedHome,
            sessionId: "sess-above-home-symlink",
            grade: "good",
            now: NOW,
          }),
          true,
        );
        assert.equal((await readFeedbackState(linkedHome)).sessions["sess-above-home-symlink"]?.grade, "good");
      }
    });
  });

  it("dedupes concurrent policy/boost and /rate helper runs while bounding timeoutMs and isolating read-only failures", async () => {
    await withTempHome("mod-rate-helper-dedupe", async (home) => {
      const apiKeyHelper = "/example/node /example/nexus-key-export.mjs key export --stored-only";
      const userSettings = {
        model: "auto",
        hooks: {
          UserPromptSubmit: [{ hooks: [{ command: "node /opt/nexus/bin/claude-rate-hook.mjs" }] }],
        },
        apiKeyHelper,
      };
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-helper-dedupe",
        settings: { user: userSettings },
        fetchImpl: async (url) => {
          if (String(url).endsWith("/verifyApiKey")) {
            return { ok: true, status: 200, headers: new Headers({ "x-fireworks-account-id": "accounts/dedupe-acct" }), text: "" };
          }
          if (String(url).endsWith("/policySettings")) {
            return { ok: true, status: 200, headers: new Headers(), text: JSON.stringify({ nexusFeedbackMode: "DEFAULT_ON" }) };
          }
          return { ok: true, status: 200, headers: new Headers(), text: JSON.stringify({ signals: [{ signalName: "user_rating" }] }) };
        },
      });
      const { feedbackHost } = await loadRegisterModule({
        atom: (id) => id,
        read: async (_, id) => engine.atoms.get(id.key),
        update: async (_, id, fn) => engine.atoms.set(id.key, fn(engine.atoms.get(id.key))),
        createFeedbackHooks,
      });
      engine.$.fs.exists = async (name) => name === "/example/node";
      const noPass = async () => {
        throw new Error("should not pass through");
      };

      const runArgs = [];
      let pendingRun = null;
      const armRun = () => {
        let onStarted;
        let resolveRun;
        const started = new Promise((resolve) => {
          onStarted = resolve;
        });
        const result = new Promise((resolve) => {
          resolveRun = resolve;
        });
        pendingRun = { onStarted, result };
        return { started, resolveRun };
      };
      engine.$.process = {
        run: async (argv) => {
          runArgs.push([...argv]);
          if (pendingRun) {
            const current = pendingRun;
            pendingRun = null;
            current.onStarted();
            return current.result;
          }
          return { exitCode: 0, stdout: "fw_writable_only_key" };
        },
      };

      const host = feedbackHost(engine.$);
      const hooks = engine.createHooks();
      let notifyUserKey = null;
      const waitForUserKey = () => new Promise((resolve) => {
        notifyUserKey = resolve;
      });
      const origUserKey = host.userKey;
      host.userKey = (...args) => {
        const p = origUserKey(...args);
        const notify = notifyUserKey;
        notifyUserKey = null;
        notify?.();
        return p;
      };

      const first = armRun();
      const policy1 = hooks.refreshPolicy(host);
      await first.started;
      const rate1Joined = waitForUserKey();
      const rate1 = hooks.onRateCommand(host, { command: "rate", args: "good" }, noPass);
      await rate1Joined;
      first.resolveRun({ exitCode: 0, stdout: "fw_deduped_key_1" });
      const [, rateRes1] = await Promise.all([policy1, rate1]);
      assert.equal(runArgs.length, 1);
      assert.deepEqual(rateRes1, { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true });
      const signalCall1 = engine.fetchCalls.find((c) => c.url.endsWith("/signals:batch"));
      assert.equal(signalCall1?.init?.headers?.["X-Api-Key"], "fw_deduped_key_1");

      const t2 = NOW + rewardsMod.HELPER_KEY_MS + 60_000;
      engine.setNow(t2);
      const second = armRun();
      const rate2 = hooks.onRateCommand(host, { command: "rate", args: "good" }, noPass);
      await second.started;
      const policy2Joined = waitForUserKey();
      const policy2 = hooks.refreshPolicy(host);
      await policy2Joined;
      second.resolveRun({ exitCode: 0, stdout: "fw_deduped_key_2" });
      const [rateRes2] = await Promise.all([rate2, policy2]);
      assert.equal(runArgs.length, 2);
      assert.ok(runArgs[1].includes("--read-only"));
      assert.deepEqual(rateRes2, { text: "✓ Rating recorded ($0 tokens).", isTextDisplayOnly: true });
      assert.equal(host.cachedHelperKey(userSettings, t2), "fw_deduped_key_2");

      const t3 = t2 + rewardsMod.HELPER_KEY_MS + 60_000;
      engine.setNow(t3);
      const third = armRun();
      const rate3 = hooks.onRateCommand(host, { command: "rate", args: "good" }, noPass);
      await third.started;
      const policy3Joined = waitForUserKey();
      const policy3 = hooks.refreshPolicy(host);
      await policy3Joined;
      third.resolveRun({ exitCode: 1, stdout: "" });
      const [rateRes3] = await Promise.all([rate3, policy3]);
      assert.equal(runArgs.length, 4);
      assert.ok(runArgs[2].includes("--read-only"));
      assert.equal(runArgs[3].includes("--read-only"), false);
      assert.match(rateRes3.text, /keychain|Keychain/i);
      assert.equal(host.cachedHelperKey(userSettings, t3), "fw_writable_only_key");

      const t4 = t3 + rewardsMod.HELPER_KEY_MS + 60_000;
      engine.setNow(t4);
      const fourth = armRun();
      const policy4 = hooks.refreshPolicy(host);
      await fourth.started;
      const rate4Joined = waitForUserKey();
      const rate4 = hooks.onRateCommand(host, { command: "rate", args: "good" }, noPass);
      await rate4Joined;
      await engine.advanceTime(FEEDBACK_SUBMIT_TIMEOUT_MS);
      assert.deepEqual(await rate4, {
        text: "Could not send rating right now — please try /rate again.",
        isTextDisplayOnly: true,
      });
      assert.equal(runArgs.length, 5);
      fourth.resolveRun({ exitCode: 0, stdout: "fw_late_policy_key" });
      await policy4;
      assert.equal(host.cachedHelperKey(userSettings, t4), "fw_late_policy_key");
      hooks.stopTimers();
    });
  });

  it("reports a distinct helper failure outcome instead of timeout when a reused in-flight helperRead rejects", async () => {
    await withTempHome("mod-rate-helper-reject-outcome", async (home) => {
      const apiKeyHelper = "/example/node /example/nexus-key-export.mjs key export --stored-only";
      const userSettings = { model: "auto", apiKeyHelper };
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-helper-reject",
        settings: { user: userSettings },
      });

      const queue = [];
      let helperCalls = 0;
      const enqueueDeferred = () => {
        let onStarted;
        let resolve;
        let reject;
        const started = new Promise((r) => {
          onStarted = r;
        });
        const promise = new Promise((res, rej) => {
          resolve = res;
          reject = rej;
        });
        const item = { started, promise, resolve, reject, onStarted };
        queue.push(item);
        return item;
      };

      const { feedbackHost } = await loadRegisterModule({
        atom: (id) => id,
        read: async (_, id) => engine.atoms.get(id.key),
        update: async (_, id, fn) => engine.atoms.set(id.key, fn(engine.atoms.get(id.key))),
        createFeedbackHooks,
        overrides: {
          keyFromNexusHelper: () => {
            helperCalls += 1;
            const next = queue.shift();
            if (!next) {
              return Promise.resolve({
                key: "fw_recovered_key",
                outcome: "",
                cache: { argv: ["/example/node", "/example/nexus-key-export.mjs", "key", "export", "--stored-only"], key: "fw_recovered_key", at: NOW, outcome: "" },
              });
            }
            next.onStarted();
            return next.promise;
          },
        },
      });
      const host = feedbackHost(engine.$);

      const first = enqueueDeferred();
      const policyPromise = host.userKey(userSettings, NOW, "policy");
      await first.started;
      const reusedRatingPromise = host.userKey(userSettings, NOW, "rating", { timeoutMs: 5_000, readOnly: true });
      first.reject(new Error("helper crashed"));
      const [policyRes, ratingRes] = await Promise.all([policyPromise, reusedRatingPromise]);
      assert.equal(helperCalls, 1);
      assert.deepEqual(ratingRes, { key: "", helperOutcome: "Nexus's key helper failed" });
      assert.deepEqual(policyRes, { key: "", helperOutcome: "Nexus's key helper failed" });

      const readOnlyRun = enqueueDeferred();
      const writableRetry = enqueueDeferred();
      const ratingStarter = host.userKey(userSettings, NOW, "rating", { timeoutMs: 5_000, readOnly: true });
      await readOnlyRun.started;
      const policyJoiner = host.userKey(userSettings, NOW, "policy");
      const policyJoiner2 = host.userKey(userSettings, NOW, "policy");
      readOnlyRun.reject(new Error("read-only helper crashed"));
      await writableRetry.started;
      writableRetry.reject(new Error("writable retry crashed"));
      const [ratingStarterRes, policyJoinerRes, policyJoiner2Res] = await Promise.all([
        ratingStarter,
        policyJoiner,
        policyJoiner2,
      ]);
      assert.equal(helperCalls, 3);
      assert.deepEqual(ratingStarterRes, { key: "", helperOutcome: "Nexus's key helper failed" });
      assert.deepEqual(policyJoinerRes, { key: "", helperOutcome: "Nexus's key helper failed" });
      assert.deepEqual(policyJoiner2Res, { key: "", helperOutcome: "Nexus's key helper failed" });

      const hanging = enqueueDeferred();
      const slowPolicy = host.userKey(userSettings, NOW, "policy");
      await hanging.started;
      const timedOutRating = host.userKey(userSettings, NOW, "rating", { timeoutMs: 1_000, readOnly: true });
      await engine.advanceTime(1_000);
      assert.deepEqual(await timedOutRating, { key: "", helperOutcome: "Nexus's key helper didn't finish" });
      hanging.resolve({
        key: "fw_late_key",
        outcome: "",
        cache: { argv: ["/example/node", "/example/nexus-key-export.mjs", "key", "export", "--stored-only"], key: "fw_late_key", at: NOW, outcome: "" },
      });
      assert.deepEqual(await slowPolicy, { key: "fw_late_key", helperOutcome: "" });
      assert.equal(helperCalls, 4);
    });
  });

  it("fails closed with an update hint for /rate when an older apiKeyHelper rejects --read-only while keeping writable policy checks working", async () => {
    await withTempHome("mod-rate-helper-skew", async (home) => {
      const apiKeyHelper = "/example/node /old-prefix/bin/nexus-key-export.mjs key export --stored-only";
      const userSettings = {
        model: "auto",
        hooks: {
          UserPromptSubmit: [{ hooks: [{ command: "node /opt/nexus/bin/claude-rate-hook.mjs" }] }],
        },
        apiKeyHelper,
      };
      const engine = createFakeFeedbackEngine({
        home,
        now: NOW,
        sessionId: "sess-helper-skew",
        settings: { user: userSettings },
      });
      const { feedbackHost } = await loadRegisterModule({
        atom: (id) => id,
        read: async (_, id) => engine.atoms.get(id.key),
        update: async (_, id, fn) => engine.atoms.set(id.key, fn(engine.atoms.get(id.key))),
        createFeedbackHooks,
      });
      engine.$.fs.exists = async (name) => name === "/example/node" || name === "/usr/bin/node";

      const seenArgv = [];
      engine.$.process = {
        run: async (argv) => {
          seenArgv.push([...argv]);
          if (argv.includes("--read-only")) {
            return {
              exitCode: 1,
              stdout: "",
              stderr: "usage: nexus-key-export [--home <dir>] key export --stored-only\n",
            };
          }
          return { exitCode: 0, stdout: "fw_old_prefix_key\n" };
        },
      };

      const host = feedbackHost(engine.$);
      const hooks = engine.createHooks();
      const noPass = async () => {
        throw new Error("should not pass through");
      };

      const rateRes = await hooks.onRateCommand(host, { command: "rate", args: "good" }, noPass);
      assert.deepEqual(rateRes, {
        text: "Could not record rating: Nexus's key helper is out of date — run `nexus claude on` to update it.",
        isTextDisplayOnly: true,
      });
      assert.deepEqual(seenArgv, [
        ["/example/node", "/old-prefix/bin/nexus-key-export.mjs", "key", "export", "--stored-only", "--read-only"],
      ]);

      const policyKey = await host.userKey(userSettings, NOW, "policy");
      assert.deepEqual(policyKey, { key: "fw_old_prefix_key", helperOutcome: "" });
      assert.equal(seenArgv.length, 2);
      assert.equal(seenArgv[1].includes("--read-only"), false);
      hooks.stopTimers();
    });
  });
});
