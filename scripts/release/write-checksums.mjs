// Write SHA256SUMS for release artifacts.
// One line per zip artifact: `<64 lowercase hex><two spaces><archive file name>`
// Also emits an optional scoop manifest reusing the same hash.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..', '..');

const dir = path.resolve(process.argv[2] ?? path.join(repoRoot, 'tmp', 'release'));

const zips = fs
  .readdirSync(dir)
  .filter((name) => name.endsWith('.zip'))
  .sort();

if (zips.length === 0) {
  console.error(`No zip artifacts found in ${dir}`);
  process.exit(1);
}

const pkg = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'packages', 'setup-cli', 'package.json'), 'utf8'),
);

const lines = [];
for (const name of zips) {
  const buf = fs.readFileSync(path.join(dir, name));
  const hash = createHash('sha256').update(buf).digest('hex');
  lines.push(`${hash}  ${name}`);

  // Optional scoop manifest reusing the same hash (one per zip).
  if (name === `nexus-cli-${pkg.version}.zip`) {
    const manifest = {
      version: pkg.version,
      url: `https://example.invalid/${name}`,
      hash,
    };
    const manifestPath = path.join(dir, `nexus-cli-${pkg.version}.scoop.json`);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    console.log(`Wrote ${manifestPath}`);
  }
}

const sumsPath = path.join(dir, 'SHA256SUMS');
fs.writeFileSync(sumsPath, lines.join('\n') + '\n');
console.log(`Wrote ${sumsPath} (${lines.length} line(s))`);