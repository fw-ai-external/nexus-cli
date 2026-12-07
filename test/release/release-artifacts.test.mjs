import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, execSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const tmpBase = path.join(repoRoot, 'tmp');
fs.mkdirSync(tmpBase, { recursive: true });
const outDir = fs.mkdtempSync(path.join(tmpBase, 'release-artifacts-'));

test('release artifacts: zip contents, SHA256SUMS format, npm pack files', (t) => {
  t.after(() => {
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  // Run builder, then checksum writer, against the temp output dir.
  execFileSync(process.execPath, [path.join(repoRoot, 'scripts', 'release', 'build-release.mjs'), outDir], {
    stdio: 'pipe',
  });
  execFileSync(process.execPath, [path.join(repoRoot, 'scripts', 'release', 'write-checksums.mjs'), outDir], {
    stdio: 'pipe',
  });

  // Locate the single zip artifact.
  const zipNames = fs.readdirSync(outDir).filter((n) => n.startsWith('nexus-cli-') && n.endsWith('.zip'));
  assert.equal(zipNames.length, 1, 'exactly one zip artifact expected');
  const zipName = zipNames[0];
  const zipBuf = fs.readFileSync(path.join(outDir, zipName));

  // Parse the ZIP central directory in pure Node.
  const names = parseZipNames(zipBuf);
  assert.ok(names.includes('packages/setup-cli/bin/nexus.mjs'), 'zip must contain packages/setup-cli/bin/nexus.mjs');
  assert.ok(names.includes('packages/setup-cli/README.md'), 'zip must contain packages/setup-cli/README.md');
  assert.ok(names.includes('packages/setup-cli/LICENSE'), 'zip must contain packages/setup-cli/LICENSE');
  const modNames = names.filter((n) => n.startsWith('packages/setup-cli/mods/'));
  assert.ok(modNames.length > 0, 'zip must contain entries under packages/setup-cli/mods/');
  for (const name of names) {
    assert.ok(name.startsWith('packages/setup-cli/'), `unexpected entry outside durable tree: ${name}`);
  }

  // SHA256SUMS: one line per artifact, `<64 lowercase hex>  <file name>` (two spaces).
  const sums = fs.readFileSync(path.join(outDir, 'SHA256SUMS'), 'utf8');
  const lines = sums.split('\n').filter((l) => l.length > 0);
  const matching = lines.filter((l) => l.endsWith(`  ${zipName}`));
  assert.equal(matching.length, 1, 'exactly one SHA256SUMS line for the zip');
  const line = matching[0];
  assert.match(line, /^[0-9a-f]{64} {2}\S+$/);
  const expectedHash = createHash('sha256').update(zipBuf).digest('hex');
  assert.equal(line.slice(0, 64), expectedHash, 'SHA256SUMS hash must equal node:crypto hash of the zip');

  // npm pack --dry-run must list README.md and LICENSE.
  const pkgDir = path.join(repoRoot, 'packages', 'setup-cli');
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  // Do not quote the npm command: cmd.exe mis-resolves a quoted npm.cmd
  // (nvm shim) and Node needs the unquoted name resolved through PATH.
  const packOut = execSync(`${npmCmd} pack --dry-run --json --pack-destination "${outDir}"`, {
    cwd: pkgDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const packed = JSON.parse(packOut);
  const pkgInfo = Array.isArray(packed)
    ? packed[0]
    : Object.keys(packed).length === 1 && typeof packed === 'object'
      ? Object.values(packed)[0]
      : packed;
  const filePaths = (pkgInfo.files ?? []).map((f) => f.path);
  const has = (name) => filePaths.some((p) => p === name || p.endsWith(`/${name}`) || p === `package/${name}`);
  assert.ok(has('README.md'), 'npm pack must list README.md');
  assert.ok(has('LICENSE'), 'npm pack must list LICENSE');
});

// Minimal ZIP reader: walk the end-of-central-directory record, then central directory entries.
function parseZipNames(buf) {
  const eocdSig = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50 && buf.subarray(i, i + 4).equals(eocdSig)) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, 'end of central directory record not found');

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  let offset = buf.readUInt32LE(eocdOffset + 16);
  const names = [];
  for (let i = 0; i < totalEntries; i++) {
    assert.equal(buf.readUInt32LE(offset), 0x02014b50, 'central directory header signature mismatch');
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    names.push(name);
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}