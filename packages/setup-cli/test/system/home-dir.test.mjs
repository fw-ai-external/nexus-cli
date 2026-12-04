import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { normalizeHomePath, resolveHomeDir } from "../../lib/system/home-dir.mjs";

const HOME_NOT_SET = "HOME is not set; pass --home or set HOME";

function resolve(args) {
  return resolveHomeDir(...args);
}

describe("resolveHomeDir", () => {
  it("prefers --home over HOME and USERPROFILE (win32)", () => {
    const home = resolve([{ HOME: "C:\\env-home", USERPROFILE: "C:\\profile" }, { home: "D:\\sandbox" }, "win32"]);
    assert.equal(home, "D:\\sandbox");
  });

  it("prefers HOME over USERPROFILE on win32 (M2.A8)", () => {
    const home = resolve([{ HOME: "C:\\env-home", USERPROFILE: "C:\\profile" }, {}, "win32"]);
    assert.equal(home, "C:\\env-home");
  });

  it("uses USERPROFILE when HOME is unset on win32", () => {
    const home = resolve([{ USERPROFILE: "C:\\profile" }, {}, "win32"]);
    assert.equal(home, "C:\\profile");
  });

  it("falls back to os.homedir() when HOME and USERPROFILE are unset on win32", () => {
    const expected = path.win32.resolve(os.homedir());
    assert.equal(resolve([{}, {}, "win32"]), expected);
  });

  it("uses HOME on linux and ignores USERPROFILE", () => {
    assert.equal(resolve([{ HOME: "/home/me" }, {}, "linux"]), "/home/me");
    assert.throws(() => resolveHomeDir({ USERPROFILE: "C:\\profile" }, {}, "linux"), { message: HOME_NOT_SET });
  });

  it("throws the existing HOME error on linux with an empty environment (M2.A10)", () => {
    // os.homedir() works here, but must not be consulted off win32.
    assert.throws(() => resolveHomeDir({}, {}, "linux"), { message: HOME_NOT_SET });
    assert.throws(() => resolveHomeDir({ USERPROFILE: "C:\\profile" }, {}, "linux"), { message: HOME_NOT_SET });
  });

  it("normalizes an MSYS HOME on win32 (M2.A7)", () => {
    assert.equal(resolve([{ HOME: "/c/Users/me" }, {}, "win32"]), "C:\\Users\\me");
    assert.equal(resolve([{ HOME: "/cygdrive/d/work" }, {}, "win32"]), "D:\\work");
  });

  it("normalizes the explicit --home with the same function", () => {
    assert.equal(resolve([{ HOME: "C:\\env-home" }, { home: "/cygdrive/d/work" }, "win32"]), "D:\\work");
  });

  it("expands a leading tilde for the current user only", () => {
    assert.equal(resolve([{ USERPROFILE: "C:\\Users\\me" }, { home: "~" }, "win32"]), "C:\\Users\\me");
    assert.equal(resolve([{ USERPROFILE: "C:\\Users\\me" }, { home: "~/sandbox" }, "win32"]), "C:\\Users\\me\\sandbox");
    assert.equal(resolve([{ USERPROFILE: "C:\\Users\\me" }, { home: "~\\sandbox" }, "win32"]), "C:\\Users\\me\\sandbox");
    assert.equal(normalizeHomePath("~otheruser/x", "linux", "/home/me"), "~otheruser/x");
  });

  it("treats whitespace-only values as empty and moves to the next source (M2.R14)", () => {
    assert.equal(resolve([{ HOME: "   ", USERPROFILE: "C:\\profile" }, {}, "win32"]), "C:\\profile");
    assert.equal(resolve([{ HOME: "C:\\env-home" }, { home: "   " }, "win32"]), "C:\\env-home");
    assert.throws(() => resolve([{ HOME: "   " }, {}, "linux"]), { message: HOME_NOT_SET });
    assert.equal(normalizeHomePath("   ", "win32", "C:\\Users\\me"), "");
  });

  it("rejects a relative value with an actionable error (M2.A5)", () => {
    assert.throws(
      () => resolve([{ HOME: "C:\\env-home" }, { home: "." }, "win32"]),
      (error) => /--home/.test(error.message)
        && /absolute/i.test(error.message)
        && /USERPROFILE/.test(error.message),
    );
    assert.throws(
      () => resolve([{ HOME: "relative/home" }, {}, "linux"]),
      (error) => /--home/.test(error.message)
        && /absolute/i.test(error.message)
        && !/USERPROFILE/.test(error.message),
    );
  });

  it("resolves . and .. segments after the absolute check (M2.R6)", () => {
    assert.equal(resolve([{ HOME: "C:\\Users\\me\\..\\bob" }, {}, "win32"]), "C:\\Users\\bob");
    assert.equal(resolve([{ HOME: "/home/me/../bob" }, {}, "linux"]), "/home/bob");
  });

  it("never consults XDG variables (M2.R16)", () => {
    const env = {
      XDG_CONFIG_HOME: "/xdg/config",
      XDG_DATA_HOME: "/xdg/data",
      XDG_STATE_HOME: "/xdg/state",
    };
    assert.throws(() => resolveHomeDir(env, {}, "linux"), { message: HOME_NOT_SET });
  });

  it("never creates directories (M2.R13)", () => {
    const base = mkdtempSync(path.join(os.tmpdir(), "home-dir-resolver-"));
    const missing = path.join(base, "does-not-exist", "home");
    try {
      assert.equal(resolveHomeDir({ HOME: missing }, {}, process.platform), path.resolve(missing));
      assert.equal(existsSync(missing), false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("is pure for the same inputs (M2.R17)", () => {
    const env = { HOME: "/home/me" };
    assert.equal(resolveHomeDir(env, {}, "linux"), resolveHomeDir(env, {}, "linux"));
  });
});

describe("normalizeHomePath", () => {
  it("converts a Cygwin path to a Windows path (M2.A11)", () => {
    assert.equal(normalizeHomePath("/cygdrive/d/work", "win32"), "D:\\work");
  });

  it("converts an MSYS path to a Windows path", () => {
    assert.equal(normalizeHomePath("/c/x", "win32"), "C:\\x");
    assert.equal(normalizeHomePath("/c", "win32"), "C:\\");
  });

  it("leaves POSIX paths alone off win32", () => {
    assert.equal(normalizeHomePath("/c/x", "linux"), "/c/x");
    assert.equal(normalizeHomePath("/cygdrive/d/work", "darwin"), "/cygdrive/d/work");
  });

  it("expands tilde forms but not another user", () => {
    assert.equal(normalizeHomePath("~", "linux", "/home/me"), "/home/me");
    assert.equal(normalizeHomePath("~/x", "linux", "/home/me"), "/home/me/x");
    assert.equal(normalizeHomePath("~\\x", "win32", "C:\\Users\\me"), "C:\\Users\\me\\x");
    assert.equal(normalizeHomePath("~otheruser", "linux", "/home/me"), "~otheruser");
  });

  it("does not resolve .. (that is the resolver's job)", () => {
    assert.equal(normalizeHomePath("C:\\a\\..\\b", "win32", ""), "C:\\a\\..\\b");
  });
});