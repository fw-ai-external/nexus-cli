#!/usr/bin/env node

/**
 * Codex `UserPromptSubmit` hook for `/rate` or `$rate good|bad [reason]`.
 *
 * Exits silently on non-rate prompts with zero disk or network I/O.
 * Emits strict Codex-compatible `{ decision: "block", reason }` JSON and never
 * writes to stderr or exits non-zero so Codex CLI / Desktop never stalls.
 */

import "../lib/system/legacy-env.mjs";
import { Buffer } from "node:buffer";
import process from "node:process";
import { DOLLAR_OPERATOR_RE, matchCodexRatePrompt } from "../lib/harnesses/codex/rate-prompt.mjs";

process.removeAllListeners("warning");
process.on("warning", () => {});

const MAX_STDIN_BYTES = 64 * 1024;
const STDIN_TIMEOUT_MS = 500;
const JSON_WS = "(?:\\s|\\\\[ntrf]|\\\\u00(?:0[9a-dA-D]|20))";
const JSON_WS_RUN_RE = new RegExp(`^(?:${JSON_WS})+`);
const SLASH_RATE_PREFIX_RE = new RegExp(
  `(?:^|[{,])\\s*"prompt"\\s*:\\s*"${JSON_WS}*(?:\\\\u002f|\\\\\\/|\\/)rate(?:${JSON_WS}|"|$)`,
  "i",
);
const DOLLAR_RATE_PREFIX_RE = new RegExp(
  `(?:^|[{,])\\s*"prompt"\\s*:\\s*"${JSON_WS}*(?:\\\\u0024|\\$)rate(?=${JSON_WS}|"|$)`,
  "i",
);
const HINT_SPACED_SLASH_PREFIX_RE = new RegExp(
  `(?:^|[{,])\\s*"prompt"\\s*:\\s*"${JSON_WS}+(?:\\\\u002f|\\\\\\/|\\/)rate(?:${JSON_WS}|"|$)`,
  "i",
);

function decodeSmallJsonPrefix(s) {
  const slice = s.slice(0, 80);
  let out = "";
  for (let i = 0; i < slice.length; i += 1) {
    const ch = slice[i];
    if (ch === '"') break;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = slice[i + 1];
    if (next === undefined) break;
    if (next === "u") {
      const hex = slice.slice(i + 2, i + 6);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        out += String.fromCharCode(parseInt(hex, 16));
        i += 5;
        continue;
      }
    }
    switch (next) {
      case '"': out += '"'; i += 1; break;
      case "\\": out += "\\"; i += 1; break;
      case "/": out += "/"; i += 1; break;
      case "b": out += "\b"; i += 1; break;
      case "f": out += "\f"; i += 1; break;
      case "n": out += "\n"; i += 1; break;
      case "r": out += "\r"; i += 1; break;
      case "t": out += "\t"; i += 1; break;
      default: out += ch; break;
    }
  }
  return out;
}

function matchRawDollarRate(raw) {
  const match = DOLLAR_RATE_PREFIX_RE.exec(raw);
  if (!match) return false;
  const tail = raw.slice(match.index + match[0].length);
  const ws = JSON_WS_RUN_RE.exec(tail);
  if (!ws) return true;
  const afterWs = decodeSmallJsonPrefix(tail.slice(ws[0].length));
  return !DOLLAR_OPERATOR_RE.test(afterWs);
}

function classifyRawRatePrompt(raw) {
  if (matchRawDollarRate(raw)) {
    return { matched: true, commandName: "$rate" };
  }
  if (SLASH_RATE_PREFIX_RE.test(raw)) {
    return {
      matched: true,
      commandName: HINT_SPACED_SLASH_PREFIX_RE.test(raw) ? "$rate" : "/rate",
    };
  }
  return { matched: false, commandName: "/rate" };
}

function retryMessage(commandName = "/rate") {
  return `Could not send rating right now — please try ${commandName} again.`;
}

function configPathFromArgv(argv) {
  const index = argv.indexOf("--config-path");
  return index >= 0 && typeof argv[index + 1] === "string" ? argv[index + 1].trim() : "";
}

function readBoundedStdin() {
  if (process.stdin.isTTY) {
    return Promise.resolve({ raw: "", truncated: false, timedOut: false });
  }
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.destroy();
      resolve({ raw: Buffer.concat(chunks, total).toString("utf8"), truncated, timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      done();
    }, STDIN_TIMEOUT_MS);
    timer.unref?.();
    process.stdin.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = MAX_STDIN_BYTES - total;
      if (remaining > 0) {
        const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
        chunks.push(slice);
        total += slice.length;
      }
      if (buf.length > remaining) {
        truncated = true;
        done();
      }
    });
    process.stdin.on("end", done);
    process.stdin.on("error", done);
  });
}

function writeJsonAndExit(obj) {
  return new Promise((resolve) => {
    try {
      process.stdout.write(`${JSON.stringify(obj)}\n`, () => {
        resolve();
        process.exit(0);
      });
    } catch {
      resolve();
      process.exit(0);
    }
  });
}

async function main() {
  const { raw, truncated, timedOut } = await readBoundedStdin();
  if (process.env.NEXUS_RATINGS === "0") return;
  if (!raw.trim()) return;
  if (truncated) {
    if (classifyRawRatePrompt(raw).matched) {
      await writeJsonAndExit({ decision: "block", reason: "Rating prompt is too large." });
    }
    return;
  }
  if (timedOut) {
    const rawRate = classifyRawRatePrompt(raw);
    if (rawRate.matched) {
      await writeJsonAndExit({
        decision: "block",
        reason: retryMessage(rawRate.commandName),
      });
    }
    return;
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    const rawRate = classifyRawRatePrompt(raw);
    if (rawRate.matched) {
      await writeJsonAndExit({
        decision: "block",
        reason: retryMessage(rawRate.commandName),
      });
    }
    return;
  }
  if (!payload || typeof payload !== "object") return;
  const promptMatch = matchCodexRatePrompt(payload.prompt);
  if (!promptMatch) {
    return;
  }
  const { commandName } = promptMatch;
  try {
    const { executeCodexRateHook } = await import("../lib/harnesses/codex/rate-hook.mjs");
    const home = process.env.HOME?.trim()
      || (process.platform === "win32" ? process.env.USERPROFILE?.trim() || "" : "");
    const configPath = configPathFromArgv(process.argv.slice(2));
    const result = await executeCodexRateHook(payload, { home, configPath, env: process.env });
    if (result) {
      await writeJsonAndExit(result);
    }
  } catch {
    await writeJsonAndExit({
      decision: "block",
      reason: retryMessage(commandName),
    });
  }
}

main().catch(() => {});
