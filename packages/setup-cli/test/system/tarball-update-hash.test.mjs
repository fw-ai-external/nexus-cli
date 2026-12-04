import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import { downloadCliTarball } from "../../lib/system/tarball-update.mjs";

function setChecksum(header) {
  header.fill(32, 148, 156);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "utf8");
  return header;
}

// Hand-build minimal ustar entries so tests control the archive byte-for-byte
// (system `tar` refuses to create path-traversal entries).
function tarEntry(name, data = Buffer.alloc(0), type = "0") {
  const header = Buffer.alloc(512);
  header.write(name.slice(0, 99), 0, "utf8");
  header.write("0000644\0", 100, "utf8"); // mode
  header.write("0000000\0", 108, "utf8"); // uid
  header.write("0000000\0", 116, "utf8"); // gid
  header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, "utf8"); // size
  header.write("00000000000\0", 136, "utf8"); // mtime
  header.write(type, 156, "utf8");
  header.write("ustar\0", 258, "utf8"); // magic
  setChecksum(header);
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([header, data, padding]);
}

function gzipTarball(...entries) {
  return gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
}

function fakeFetchFor(bytes) {
  return async () => new Response(bytes);
}

async function withRoot(callback) {
  const root = await mkdtemp(path.join(os.tmpdir(), "nexus-hash-"));
  try {
    return await callback(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("downloadCliTarball SHA-256 verification", () => {
  it("extracts the archive when the published SHA-256 matches", async () => {
    await withRoot(async (root) => {
      const staging = path.join(root, "staging");
      const archive = gzipTarball(
        tarEntry("nexus-cli-main/packages/setup-cli/bin/nexus.mjs", Buffer.from("// downloaded\n")),
      );
      const digest = createHash("sha256").update(archive).digest("hex");

      await downloadCliTarball(staging, { fetchImpl: fakeFetchFor(archive), expectedSha256: digest });

      assert.equal(
        await readFile(path.join(staging, "packages/setup-cli/bin/nexus.mjs"), "utf8"),
        "// downloaded\n",
      );
    });
  });

  it("throws and removes staging when the published SHA-256 does not match", async () => {
    await withRoot(async (root) => {
      const staging = path.join(root, "staging");
      const archive = gzipTarball(
        tarEntry("nexus-cli-main/packages/setup-cli/bin/nexus.mjs", Buffer.from("// downloaded\n")),
      );

      await assert.rejects(
        downloadCliTarball(staging, { fetchImpl: fakeFetchFor(archive), expectedSha256: "0".repeat(64) }),
        /SHA-256 mismatch/,
      );
      assert.equal(existsSync(staging), false);
    });
  });

  it("updates without verification and warns once when the release publishes no hash", async () => {
    await withRoot(async (root) => {
      const staging = path.join(root, "staging");
      const archive = gzipTarball(
        tarEntry("nexus-cli-main/packages/setup-cli/bin/nexus.mjs", Buffer.from("// downloaded\n")),
      );
      const originalWarn = console.warn;
      const warnings = [];
      console.warn = (...args) => { warnings.push(args.map(String).join(" ")); };
      try {
        await downloadCliTarball(staging, { fetchImpl: fakeFetchFor(archive) });
      } finally {
        console.warn = originalWarn;
      }

      assert.equal(
        await readFile(path.join(staging, "packages/setup-cli/bin/nexus.mjs"), "utf8"),
        "// downloaded\n",
      );
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /legacy release/);
    });
  });
});
