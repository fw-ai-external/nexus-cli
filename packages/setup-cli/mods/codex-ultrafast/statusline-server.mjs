#!/usr/bin/env node
/**
 * Entry point Codex runs for the Ultra-fast status line (registered by
 * `nexus codex on`; see server.mjs for what it does). This file only wires the
 * real clock, network, files and terminal probe into the server.
 *
 * Environment (set by `on` in the MCP table, or passed through by Codex):
 *   NEXUS_CODEX_CONFIG       Codex's config.toml: the Fireworks key `on` wrote there, or the
 *                            `nexus key export` command Codex runs to get it
 *   NEXUS_CODEX_PET_DIR      the Nexus pet folder (absent when the user chose their own pet)
 *   NEXUS_CODEX_STATUS_CACHE the last boost status, in Nexus's data folder (kept across `off` and `on`)
 *   NEXUS_ULTRAFAST_STATUS=0 no boost check (the footer shows model and folder only)
 *   NEXUS_ULTRAFAST_MOCK_URL a loopback stand-in for the status API (development)
 *   NEXUS_CODEX_ULTRAFAST_WIDTH=0  no terminal width probe (the badge follows the text)
 */

import { stat } from "node:fs/promises";
import os from "node:os";

import { keyExportEntryArgs } from "../../lib/harnesses/codex/key-export.mjs";
import { parseToml } from "../../lib/harnesses/codex/toml.mjs";
import { readText, writeAtomic } from "./files.mjs";
import { httpFetch } from "./http.mjs";
import { storedKeyForExport } from "./key-source.mjs";
import { createStatusServer } from "./server.mjs";
import { probeColumns } from "./terminal.mjs";

/** The key Nexus's key export (as named in Codex's config) would print, read in this process. */
const runKeyExport = (command, args) => storedKeyForExport(keyExportEntryArgs(command, args));

const server = createStatusServer({
  env: process.env,
  now: Date.now,
  fetch: httpFetch,
  readText,
  writeAtomic,
  mtime: async (file) => (await stat(file)).mtimeMs,
  parseToml,
  probeColumns,
  send: (message) => process.stdout.write(`${JSON.stringify(message)}\n`),
  home: os.homedir(),
  setInterval,
  clearInterval,
  // Codex keeps an MCP server's stderr in its own logs; stdout is the protocol.
  log: (line) => process.stderr.write(`nexus codex ultrafast: ${line}\n`),
  runKeyExport,
});

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => server.receive(chunk));
process.stdin.on("end", () => {
  server.stop();
  process.exit(0);
});
process.on("uncaughtException", () => {});
process.on("unhandledRejection", () => {});
server.start();
