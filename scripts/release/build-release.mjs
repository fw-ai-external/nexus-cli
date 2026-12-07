// Build nexus-cli-<version>.zip containing the durable tree:
//   packages/setup-cli/bin/**, packages/setup-cli/lib/**, packages/setup-cli/mods/**, packages/setup-cli/package.json, packages/setup-cli/README.md, packages/setup-cli/LICENSE
// Pure Node ZIP writer (zlib deflateRaw + local headers + central directory). No dependencies.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..', '..');

const outDir = path.resolve(process.argv[2] ?? path.join(repoRoot, 'tmp', 'release'));

// --- version ---
const pkgPath = path.join(repoRoot, 'packages', 'setup-cli', 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
const version = pkg.version;

// --- CRC-32 (zlib.crc32 when available, manual table fallback) ---
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// --- DOS date/time ---
function dosDateTime(date) {
  const year = Math.max(date.getFullYear(), 1980);
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const day = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, day };
}

// --- collect entries ---
function walk(dirAbs, zipPrefix, entries) {
  for (const name of fs.readdirSync(dirAbs)) {
    const abs = path.join(dirAbs, name);
    const st = fs.statSync(abs);
    if (st.isDirectory()) {
      walk(abs, zipPrefix + name + '/', entries);
    } else if (st.isFile()) {
      entries.push({
        abs,
        name: zipPrefix + name,
        mtime: st.mtime,
        size: st.size,
      });
    }
  }
}

const entries = [];
walk(path.join(repoRoot, 'packages', 'setup-cli', 'bin'), 'packages/setup-cli/bin/', entries);
walk(path.join(repoRoot, 'packages', 'setup-cli', 'lib'), 'packages/setup-cli/lib/', entries);
walk(path.join(repoRoot, 'packages', 'setup-cli', 'mods'), 'packages/setup-cli/mods/', entries);
const readmePath = path.join(repoRoot, 'packages', 'setup-cli', 'README.md');
const licensePath = path.join(repoRoot, 'packages', 'setup-cli', 'LICENSE');
entries.push({
  abs: pkgPath,
  name: 'packages/setup-cli/package.json',
  mtime: fs.statSync(pkgPath).mtime,
  size: fs.statSync(pkgPath).size,
});
entries.push({
  abs: readmePath,
  name: 'packages/setup-cli/README.md',
  mtime: fs.statSync(readmePath).mtime,
  size: fs.statSync(readmePath).size,
});
entries.push({
  abs: licensePath,
  name: 'packages/setup-cli/LICENSE',
  mtime: fs.statSync(licensePath).mtime,
  size: fs.statSync(licensePath).size,
});
entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

// --- ZIP writer ---
const localParts = [];
const centralParts = [];
let offset = 0;

for (const entry of entries) {
  const data = fs.readFileSync(entry.abs);
  const compressed = zlib.deflateRawSync(data, { level: 9 });
  const nameBuf = Buffer.from(entry.name, 'utf8');
  const crc = crc32(data);
  const { time, day } = dosDateTime(entry.mtime);

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); // local file header signature
  local.writeUInt16LE(20, 4); // version needed to extract
  local.writeUInt16LE(0, 6); // general purpose flag
  local.writeUInt16LE(8, 8); // compression method: deflate
  local.writeUInt16LE(time, 10);
  local.writeUInt16LE(day, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  local.writeUInt16LE(0, 28); // extra field length

  localParts.push(local, nameBuf, compressed);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); // central directory header signature
  central.writeUInt16LE(20, 4); // version made by
  central.writeUInt16LE(20, 6); // version needed to extract
  central.writeUInt16LE(0, 8); // general purpose flag
  central.writeUInt16LE(8, 10); // compression method
  central.writeUInt16LE(time, 12);
  central.writeUInt16LE(day, 14);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt16LE(0, 30); // extra field length
  central.writeUInt16LE(0, 32); // file comment length
  central.writeUInt16LE(0, 34); // disk number start
  central.writeUInt16LE(0, 36); // internal file attributes
  central.writeUInt32LE(0, 38); // external file attributes
  central.writeUInt32LE(offset, 42); // relative offset of local header
  centralParts.push(central, nameBuf);

  offset += local.length + nameBuf.length + compressed.length;
}

const centralBuf = Buffer.concat(centralParts);
const eocd = Buffer.alloc(22);
eocd.writeUInt32LE(0x06054b50, 0); // end of central directory signature
eocd.writeUInt16LE(0, 4); // disk number
eocd.writeUInt16LE(0, 6); // disk with start of central directory
eocd.writeUInt16LE(entries.length, 8); // entries on this disk
eocd.writeUInt16LE(entries.length, 10); // total entries
eocd.writeUInt32LE(centralBuf.length, 12);
eocd.writeUInt32LE(offset, 16);
eocd.writeUInt16LE(0, 20); // comment length

const zip = Buffer.concat([...localParts, centralBuf, eocd]);

fs.mkdirSync(outDir, { recursive: true });
const outPath = path.join(outDir, `nexus-cli-${version}.zip`);
fs.writeFileSync(outPath, zip);
console.log(`Wrote ${outPath} (${entries.length} entries, ${zip.length} bytes)`);