#!/usr/bin/env node
// Syntax gate for the CLI library. Every packages/setup-cli/lib/**/*.mjs file
// must parse: `node --check` reads the file and reports a syntax error without
// running it, so a broken module fails here instead of in a spec that never
// imports it. Run with `npm run lint`.
import { spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TARGET_DIR = path.join(PACKAGE_ROOT, "lib");
// `node --check` costs a process start each, so run a batch at a time instead of
// one at a time or all at once.
const CONCURRENCY = 16;

/**
 * Every .mjs file under `dir`, in stable order.
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
async function listMjsFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const found = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...(await listMjsFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith(".mjs")) {
      found.push(full);
    }
  }
  return found;
}

/**
 * `node --check` one file.
 * @param {string} file
 * @returns {Promise<{ file: string, ok: boolean, output: string }>}
 */
function checkFile(file) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--check", file], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("error", (error) => resolve({ file, ok: false, output: String(error?.message ?? error) }));
    child.on("close", (code) => resolve({ file, ok: code === 0, output }));
  });
}

const files = (await listMjsFiles(TARGET_DIR)).sort();
if (files.length === 0) {
  console.error(`no .mjs files found under ${TARGET_DIR}`);
  process.exitCode = 1;
} else {
  const results = [];
  for (let i = 0; i < files.length; i += CONCURRENCY) {
    results.push(...(await Promise.all(files.slice(i, i + CONCURRENCY).map(checkFile))));
  }
  const failed = results.filter((result) => !result.ok);
  for (const result of failed) {
    console.error(`\n${path.relative(PACKAGE_ROOT, result.file)}`);
    console.error(result.output.trimEnd());
  }
  console.log(
    failed.length === 0
      ? `lint: ${results.length} file(s) parsed`
      : `lint: ${failed.length} of ${results.length} file(s) failed`,
  );
  if (failed.length > 0) process.exitCode = 1;
}