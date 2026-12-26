import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { piPackageDir } from "../../../lib/harnesses/pi/pi-catalog.mjs";
import { installedPiVersion, piProjectTrustIssue, piSupportsProjectTrust } from "../../../lib/harnesses/pi/pi-version.mjs";

const homebrewWrapper = (libexecBin) => `#!/bin/bash\nPI_SKIP_VERSION_CHECK="1" exec "${libexecBin}"  "$@"\n`;

async function withHomebrewPi(callback) {
  const home = realpathSync(await mkdtemp(path.join(os.tmpdir(), "nexus-homebrew-pi-")));
  // ~/.local is a recognized global tool root, standing in for /opt/homebrew.
  const prefix = path.join(home, ".local", "homebrew");
  const formulaDir = path.join(prefix, "Cellar", "pi-coding-agent", "1.11.0");
  const prefixBin = path.join(prefix, "bin");
  const wrapperDir = path.join(formulaDir, "bin");
  const wrapper = path.join(wrapperDir, "pi");
  const libexecBinDir = path.join(formulaDir, "libexec", "bin");
  const libexecBin = path.join(libexecBinDir, "pi");
  const pkgDir = path.join(formulaDir, "libexec", "lib", "node_modules", "@earendil-works", "pi-coding-agent");
  const declared = path.join(pkgDir, "dist", "bundle", "cli.js");
  const metadata = path.join(pkgDir, "package.json");
  const bin = path.join(prefixBin, "pi");
  const env = { HOME: home, PATH: prefixBin };
  const options = { env, home, root: home, cwd: home };
  try {
    await mkdir(prefixBin, { recursive: true });
    await mkdir(wrapperDir, { recursive: true });
    await mkdir(libexecBinDir, { recursive: true });
    await mkdir(path.dirname(declared), { recursive: true });
    await writeFile(
      metadata,
      JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.11.0", bin: { pi: "dist/bundle/cli.js" } }),
    );
    await writeFile(declared, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await chmod(metadata, 0o644);
    await symlink(path.relative(libexecBinDir, declared), libexecBin);
    await writeFile(wrapper, homebrewWrapper(libexecBin), { mode: 0o755 });
    await symlink(path.relative(prefixBin, wrapper), bin);
    await callback({ options, env, home, prefix, formulaDir, bin, wrapper, libexecBin, pkgDir, declared, metadata });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test("reads the Homebrew Cellar layout without executing its launcher or target", { skip: process.platform === "win32" }, async (t) => {
  await withHomebrewPi(async ({ options, env, pkgDir }) => {
    const mocked = ["spawnSync", "execFileSync", "execSync", "spawn", "execFile", "exec"].map((name) =>
      t.mock.method(childProcess, name, () => { throw new Error("Pi must not run during install detection"); }));
    syncBuiltinESMExports();
    try {
      assert.equal(installedPiVersion(options), "1.11.0");
      assert.equal(piPackageDir(env, options), realpathSync(pkgDir));
      assert.equal(piProjectTrustIssue(options), "");
      assert.match(piProjectTrustIssue({ ...options, settings: { defaultProjectTrust: "always" } }), /defaultProjectTrust.*"always"/s);
      assert.ok(mocked.every((method) => method.mock.callCount() === 0));
    } finally {
      mocked.forEach((method) => method.mock.restore());
      syncBuiltinESMExports();
    }
  });
});

test("follows Homebrew opt-prefix symlinks to the Cellar launcher", { skip: process.platform === "win32" }, async () => {
  await withHomebrewPi(async ({ env, prefix, formulaDir, pkgDir, options }) => {
    const opt = path.join(prefix, "opt");
    await mkdir(opt);
    await symlink(path.relative(opt, formulaDir), path.join(opt, "pi-coding-agent"));
    const optBin = path.join(opt, "pi-coding-agent", "bin");
    const optOptions = { ...options, env: { ...env, PATH: optBin } };
    assert.equal(installedPiVersion(optOptions), "1.11.0");
    assert.equal(piPackageDir(optOptions.env, optOptions), realpathSync(pkgDir));
  });
});

test("refuses a lookalike launcher outside the Homebrew Cellar even if it targets the real package", { skip: process.platform === "win32" }, async () => {
  await withHomebrewPi(async ({ env, home, libexecBin, options }) => {
    const shadow = path.join(home, "shadow");
    await mkdir(shadow);
    await writeFile(path.join(shadow, "pi"), homebrewWrapper(libexecBin), { mode: 0o755 });
    const shadowed = { ...options, env: { ...env, PATH: [shadow, env.PATH].join(path.delimiter) } };
    assert.equal(installedPiVersion(shadowed), "");
  });
});

test("refuses a Homebrew Cellar package outside a dedicated global tool root", { skip: process.platform === "win32" }, async () => {
  await withHomebrewPi(async ({ env, home, options }) => {
    const otherHome = path.join(home, "other-home");
    await mkdir(otherHome);
    const otherOptions = { ...options, env: { ...env, HOME: otherHome }, home: otherHome, cwd: otherHome };
    assert.equal(installedPiVersion(otherOptions), "");
  });
});

test("refuses changes to the Homebrew launcher, entrypoint, permissions or metadata", { skip: process.platform === "win32" }, async () => {
  await withHomebrewPi(async ({ options, wrapper, libexecBin, pkgDir, declared, metadata, formulaDir }) => {
    const version = () => installedPiVersion(options);
    const originalWrapper = homebrewWrapper(libexecBin);
    assert.equal(version(), "1.11.0");

    await writeFile(wrapper, homebrewWrapper(path.join(formulaDir, "libexec", "bin", "other")));
    assert.equal(version(), "");
    await writeFile(wrapper, `#!/bin/bash\n${originalWrapper.split("\n")[1]}\n${originalWrapper.split("\n")[1]}\n`);
    assert.equal(version(), "");
    await writeFile(wrapper, `PI_SKIP_VERSION_CHECK="1" exec "${libexecBin}" "$@"\n`);
    assert.equal(version(), "");
    await writeFile(wrapper, originalWrapper);
    await chmod(wrapper, 0o777);
    assert.equal(version(), "");
    await chmod(wrapper, 0o755);

    await chmod(metadata, 0o666);
    assert.equal(version(), "");
    await chmod(metadata, 0o644);
    await chmod(pkgDir, 0o777);
    assert.equal(version(), "");
    await chmod(pkgDir, 0o755);

    const other = path.join(pkgDir, "dist", "other.js");
    await writeFile(other, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await rm(libexecBin);
    await symlink(path.relative(path.dirname(libexecBin), other), libexecBin);
    assert.equal(version(), "");
    await rm(libexecBin);
    await symlink(path.relative(path.dirname(libexecBin), declared), libexecBin);

    await writeFile(metadata, JSON.stringify({ name: "other-package", version: "1.11.0", bin: { pi: "dist/bundle/cli.js" } }));
    assert.equal(version(), "");
    await writeFile(metadata, JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "0.78.0", bin: { pi: "dist/bundle/cli.js" } }));
    assert.equal(version(), "0.78.0");
    assert.equal(piSupportsProjectTrust(version()), false);
    assert.match(piProjectTrustIssue(options), /Upgrade Pi/);
  });
});
