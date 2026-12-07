#!/usr/bin/env node
/**
 * `nexus --home <dir> key export --stored-only`, without the rest of the CLI:
 * prints the stored Fireworks key for a harness that fetches it per session
 * (Codex's `gateway_oauth.credential_export`, set up by `nexus codex on`).
 * Accepts only that argument shape, so the config keeps reading as the
 * `nexus key export` it stands for. Exit 1 with a message on stderr otherwise.
 */
import "../lib/system/legacy-env.mjs";
import { realpathSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { exportFireworksApiKey } from "../lib/keys/export-key.mjs";

/** @param {string[]} argv @returns {string | null} the home, or null when the shape is wrong */
export function parseKeyExportArgs(argv) {
  const args = [...argv];
  let home = process.env.HOME ?? "";
  if (args[0] === "--home") {
    if (!args[1]) return null;
    home = args[1];
    args.splice(0, 2);
  }
  return args.join(" ") === "key export --stored-only" ? home : null;
}

async function main() {
  const home = parseKeyExportArgs(process.argv.slice(2));
  if (home === null) {
    process.stderr.write("usage: nexus-key-export [--home <dir>] key export --stored-only\n");
    process.exitCode = 1;
    return;
  }
  if (!home) {
    process.stderr.write("HOME is not set; pass --home or set HOME\n");
    process.exitCode = 1;
    return;
  }
  try {
    process.stdout.write(await exportFireworksApiKey(home, { storedOnly: true }));
  } catch (error) {
    process.stderr.write(`${error?.message ?? error}\n`);
    process.exitCode = 1;
  }
}

function isEntryPoint() {
  try {
    return realpathSync(process.argv[1] ?? "") === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  await main();
}
