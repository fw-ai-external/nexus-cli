import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

function repoRoot() {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 10; i += 1) {
    if (existsSync(path.join(dir, "install.sh")) && existsSync(path.join(dir, "packages", "setup-cli"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("repo root not found");
}

async function collectMjsFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectMjsFiles(fullPath)));
    } else if (entry.isFile() && entry.name.endsWith(".mjs")) {
      files.push(fullPath);
    }
  }
  return files;
}

test("install.sh and packages/setup-cli/lib/**/*.mjs are LF-only (no CRLF bytes)", async () => {
  const root = repoRoot();
  const targets = [path.join(root, "install.sh")];
  targets.push(...(await collectMjsFiles(path.join(root, "packages", "setup-cli", "lib"))));
  assert.ok(targets.length > 1, "expected install.sh plus lib .mjs files to scan");

  const offenders = [];
  for (const filePath of targets) {
    const bytes = await readFile(filePath); // read-only; this test never rewrites files
    for (let i = 0; i < bytes.length - 1; i += 1) {
      if (bytes[i] === 0x0d && bytes[i + 1] === 0x0a) {
        offenders.push(`${path.relative(root, filePath)} (byte offset ${i})`);
        break; // one report per file is enough
      }
    }
  }
  assert.deepEqual(
    offenders,
    [],
    "CRLF (0x0D 0x0A) line endings found; these files must stay LF-only:\n" + offenders.join("\n"),
  );
});