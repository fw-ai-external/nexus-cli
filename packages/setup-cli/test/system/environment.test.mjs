import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  ENVIRONMENT_SCHEMA_VERSION,
  detectEnvironment,
  detectSecretStorage,
  isWsl,
} from "../../lib/system/environment.mjs";
import { withLinuxSshEnv } from "../helpers.mjs";

describe("environment detection", () => {
  it("detects a structured, current-platform environment", async () => {
    const env = await detectEnvironment({ home: "/tmp/whatever" });
    assert.equal(env.schemaVersion, ENVIRONMENT_SCHEMA_VERSION);
    assert.match(env.detectedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(env.os.platform, process.platform);
    assert.equal(env.os.arch, process.arch);
    assert.equal(env.node.version, process.versions.node);
    assert.ok(["macos", "windows", "wsl", "linux", "unknown"].includes(env.kind));
    assert.ok(typeof env.secretStorage.backend === "string" && env.secretStorage.backend.length > 0);
  });

  it("maps kind to the host platform", async () => {
    const env = await detectEnvironment();
    if (process.platform === "linux") {
      assert.ok(env.kind === "linux" || env.kind === "wsl");
      assert.equal(typeof env.os.wsl, "boolean");
    } else if (process.platform === "darwin") {
      assert.equal(env.kind, "macos");
    } else if (process.platform === "win32") {
      assert.equal(env.kind, "windows");
    }
  });

  it("isWsl returns a boolean", () => {
    assert.equal(typeof isWsl(), "boolean");
  });

  it("detectSecretStorage honors NEXUS_KEY_STORAGE=file", () => {
    const prev = process.env.NEXUS_KEY_STORAGE;
    process.env.NEXUS_KEY_STORAGE = "file";
    try {
      const s = detectSecretStorage();
      assert.equal(s.backend, "file");
      assert.equal(s.strong, true);
    } finally {
      if (prev === undefined) delete process.env.NEXUS_KEY_STORAGE;
      else process.env.NEXUS_KEY_STORAGE = prev;
    }
  });

  it("names a platform-appropriate secret backend without the override", () => {
    const prev = process.env.NEXUS_KEY_STORAGE;
    delete process.env.NEXUS_KEY_STORAGE;
    try {
      const s = detectSecretStorage();
      const expected = {
        darwin: "macos-keychain",
        win32: "windows-credential-manager",
      }[process.platform];
      if (expected) {
        assert.equal(s.backend, expected);
      } else {
        // linux: secret-service when libsecret is present, else the file fallback.
        assert.ok(["secret-service", "file"].includes(s.backend));
      }
    } finally {
      if (prev !== undefined) process.env.NEXUS_KEY_STORAGE = prev;
    }
  });

  it("prefers encrypted file on Linux SSH sessions", async () => {
    await withLinuxSshEnv((isLinux) => {
      if (!isLinux) {
        return;
      }
      const s = detectSecretStorage();
      assert.equal(s.backend, "file");
      assert.match(s.detail ?? "", /SSH\/remote/i);
    });
  });
});

/**
 * The win32 install facts `nexus status` reports. Everything here is driven
 * through the `probes` seam, so a test never shells out to icacls, PowerShell,
 * or the credential manager.
 */
describe("win32 install facts", () => {
  const BASE_KEYS = [
    "schemaVersion",
    "detectedAt",
    "cliVersion",
    "kind",
    "os",
    "node",
    "shell",
    "secretStorage",
    "fireconnect",
  ];
  const WIN32_KEYS = [
    ...BASE_KEYS,
    "platform",
    "homeSource",
    "launcherPaths",
    "secretBackend",
    "effectiveProtection",
    "recordedPathEntry",
  ];
  const HOME_SOURCES = ["flag", "HOME", "USERPROFILE", "os.homedir", "none"];
  const PROTECTION_STATES = ["owner-only", "inherited", "failed", "posix-mode", "unknown"];

  /**
   * @param {Record<string, unknown>} [overrides]
   */
  function stubProbes(overrides = {}) {
    return {
      detectSecretBackend: async () => "windows-credential-manager",
      readEffectiveAcl: async () => "inherited",
      readWindowsInstallRecord: async () => null,
      readUserPath: async () => "",
      ...overrides,
    };
  }

  /**
   * @param {Record<string, unknown>} [probes]
   * @param {string} [home]
   */
  async function win32Environment(probes, home = mkdtempSync(path.join(os.tmpdir(), "fc-env-win-"))) {
    return detectEnvironment({ home, platform: "win32", probes: stubProbes(probes) });
  }

  it("adds exactly the six win32 install fields, in order", async () => {
    const entry = path.join(os.tmpdir(), "fc-env-launchers");
    const env = await win32Environment({
      readWindowsInstallRecord: async () => ({ schemaVersion: 1, platform: "win32", pathEntry: entry }),
      readUserPath: async () => `${path.dirname(entry)};${entry}`,
    });
    assert.deepEqual(Object.keys(env), WIN32_KEYS);
    assert.equal(env.platform, "win32");
    assert.ok(HOME_SOURCES.includes(env.homeSource));
    assert.ok(Array.isArray(env.launcherPaths));
    assert.equal(typeof env.secretBackend, "string");
    assert.ok(env.secretBackend.length > 0);
    assert.ok(PROTECTION_STATES.includes(env.effectiveProtection));
    assert.deepEqual(env.recordedPathEntry, { pathEntry: entry, inUserPath: true, probed: true });
  });

  it("reports an inherited ACL as inherited and never invents owner-only", async () => {
    // The probe only runs against a data folder that exists.
    const home = mkdtempSync(path.join(os.tmpdir(), "fc-env-acl-"));
    mkdirSync(path.join(home, ".nexus"), { recursive: true });

    const inherited = await win32Environment({ readEffectiveAcl: async () => "inherited" }, home);
    assert.equal(inherited.effectiveProtection, "inherited");
    assert.notEqual(inherited.effectiveProtection, "owner-only");

    const failed = await win32Environment({ readEffectiveAcl: async () => "failed" }, home);
    assert.equal(failed.effectiveProtection, "failed");

    // An unreadable probe result degrades to unknown, never to a claim.
    const garbage = await win32Environment({ readEffectiveAcl: async () => "not-a-state" }, home);
    assert.equal(garbage.effectiveProtection, "unknown");
  });

  it("reports unknown without probing a folder that does not exist", async () => {
    let calls = 0;
    const env = await win32Environment({
      readEffectiveAcl: async () => {
        calls += 1;
        return "owner-only";
      },
    });
    // The temp home has no .nexus folder, so the probe must not run at all.
    assert.equal(calls, 0);
    assert.equal(env.effectiveProtection, "unknown");
  });

  it("compares the recorded Path entry the way Windows does", async () => {
    const dir = path.join(os.tmpdir(), "fc-env-path");
    const recorded = path.join(dir, "bin");

    const exact = await win32Environment({
      readWindowsInstallRecord: async () => ({ pathEntry: recorded }),
      readUserPath: async () => `C:\\Windows;${recorded}`,
    });
    assert.equal(exact.recordedPathEntry.inUserPath, true);

    // Case and a trailing separator must not defeat the match.
    const sloppy = await win32Environment({
      readWindowsInstallRecord: async () => ({ pathEntry: recorded }),
      readUserPath: async () => `${recorded.toUpperCase()}\\;C:\\Windows`,
    });
    assert.equal(sloppy.recordedPathEntry.inUserPath, true);

    // An unexpanded %USERPROFILE% entry matches the expanded recorded path.
    const expanded = await win32Environment({
      readWindowsInstallRecord: async () => ({ pathEntry: path.join(process.env.USERPROFILE, "some", "dir") }),
      readUserPath: async () => "%USERPROFILE%\\some\\dir",
    });
    assert.equal(expanded.recordedPathEntry.inUserPath, true);

    const missing = await win32Environment({
      readWindowsInstallRecord: async () => ({ pathEntry: recorded }),
      readUserPath: async () => "C:\\Windows;C:\\Windows\\System32",
    });
    assert.equal(missing.recordedPathEntry.inUserPath, false);
    assert.equal(missing.recordedPathEntry.probed, true);
  });

  it("reports an unreadable record or Path as unprobed", async () => {
    const noRecord = await win32Environment({ readWindowsInstallRecord: async () => null });
    assert.deepEqual(noRecord.recordedPathEntry, { pathEntry: null, inUserPath: false, probed: false });

    const broken = await win32Environment({
      readWindowsInstallRecord: async () => {
        throw new Error("corrupt record");
      },
    });
    assert.deepEqual(broken.recordedPathEntry, { pathEntry: null, inUserPath: false, probed: false });

    const unreadablePath = await win32Environment({
      readWindowsInstallRecord: async () => ({ pathEntry: "C:\\nexus\\bin" }),
      readUserPath: async () => {
        throw new Error("PowerShell failed");
      },
    });
    assert.deepEqual(unreadablePath.recordedPathEntry, {
      pathEntry: "C:\\nexus\\bin",
      inUserPath: false,
      probed: false,
    });
  });

  it("lists only the Windows launchers that exist", async () => {
    const prev = process.env.LOCALAPPDATA;
    const localAppData = mkdtempSync(path.join(os.tmpdir(), "fc-env-lad-"));
    const bin = path.join(localAppData, "nexus", "bin");
    try {
      process.env.LOCALAPPDATA = localAppData;
      assert.deepEqual((await win32Environment()).launcherPaths, []);

      mkdirSync(bin, { recursive: true });
      const cmd = path.join(bin, "nexus.cmd");
      writeFileSync(cmd, "@echo off\r\n");
      assert.deepEqual((await win32Environment()).launcherPaths, [cmd]);

      const ps1 = path.join(bin, "nexus.ps1");
      writeFileSync(ps1, "# launcher\n");
      assert.deepEqual((await win32Environment()).launcherPaths, [cmd, ps1]);

      delete process.env.LOCALAPPDATA;
      assert.deepEqual((await win32Environment()).launcherPaths, []);
    } finally {
      if (prev === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prev;
    }
  });

  it("names the source of the reported home", async () => {
    const prevHome = process.env.HOME;
    try {
      process.env.HOME = path.join(os.tmpdir(), "fc-env-home");
      const fromEnv = await detectEnvironment({ platform: "win32", probes: stubProbes() });
      assert.equal(fromEnv.homeSource, "HOME");

      const fromFlag = await detectEnvironment({
        home: path.join(os.tmpdir(), "fc-env-flag"),
        platform: "win32",
        probes: stubProbes(),
      });
      assert.equal(fromFlag.homeSource, "flag");
      assert.ok(HOME_SOURCES.includes(fromEnv.homeSource));
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });

  it("keeps darwin and linux output byte-identical", async () => {
    for (const platform of ["darwin", "linux"]) {
      const env = await detectEnvironment({ platform, home: "/tmp/whatever" });
      assert.deepEqual(Object.keys(env), BASE_KEYS, `${platform} gained or reordered keys`);
      for (const key of WIN32_KEYS.slice(BASE_KEYS.length)) {
        assert.equal(key in env, false, `${platform} must not report ${key}`);
      }
    }
  });

  it("never puts key material in the win32 fields", async () => {
    const key = "fw_testsentinel1234567890abcdef";
    const prev = process.env.FIREWORKS_API_KEY;
    process.env.FIREWORKS_API_KEY = key;
    try {
      const env = await win32Environment();
      const reported = JSON.stringify({
        platform: env.platform,
        homeSource: env.homeSource,
        launcherPaths: env.launcherPaths,
        secretBackend: env.secretBackend,
        effectiveProtection: env.effectiveProtection,
        recordedPathEntry: env.recordedPathEntry,
      });
      assert.equal(reported.includes(key), false);
      assert.equal(reported.includes(key.slice(0, 8)), false);
    } finally {
      if (prev === undefined) delete process.env.FIREWORKS_API_KEY;
      else process.env.FIREWORKS_API_KEY = prev;
    }
  });
});