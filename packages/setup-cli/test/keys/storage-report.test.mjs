import assert from "node:assert/strict";
import { describe, test } from "node:test";
import process from "node:process";
import { storedKeyMessage } from "../../lib/keys/storage-report.mjs";
import { ENCRYPTED_FILE_BACKEND_LABEL } from "../../lib/keys/secret-backend-detect.mjs";

describe("storedKeyMessage", () => {
  test("keychain: names the keychain and the harness config copies", () => {
    const message = storedKeyMessage({ backend: "keychain", label: "macOS Keychain" });
    assert.match(message, /OS keychain \(macOS Keychain\)/);
    assert.match(message, /Connected harnesses may also save it in their owner-only config files/);
    // Harness configs hold the literal key, so the message must not claim
    // that config files only reference it.
    assert.doesNotMatch(message, /only ever hold a reference/);
  });
});

/**
 * Temporarily override process.platform so a platform-branched message
 * builder takes the branch for the requested OS. storedKeyMessage reads
 * process.platform at call time, so win32/darwin/linux text is testable on
 * any host; the original descriptor is restored in a finally block.
 */
function withPlatform(platform, fn) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", {
    value: platform,
    writable: false,
    enumerable: true,
    configurable: true,
  });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}

// POSIX-mode claims that are meaningless (and misleading) on Windows.
const POSIX_MODE_CLAIM = /0600|0700|chmod|POSIX|file mode|mode 0/i;

const WIN32_STORAGE_MESSAGES = [
  {
    name: "encrypted-file fallback after a cross-keychain failure",
    backend: {
      backend: "file",
      location: "C:\\Users\\tester\\AppData\\Local\\Keyring\\secrets.json",
      error: "The cross-keychain secret module could not be loaded",
    },
    namesFileRoot: true,
  },
  {
    name: "encrypted-file fallback with no OS keychain",
    backend: {
      backend: "file",
      location: "C:\\Users\\tester\\AppData\\Local\\Keyring\\secrets.json",
    },
    namesFileRoot: true,
  },
  {
    name: "plaintext last-resort fallback",
    backend: {
      backend: "plaintext",
      location: "C:\\Users\\tester\\.nexus\\.api-key",
    },
    namesFileRoot: false,
  },
];

describe("storedKeyMessage on win32 (M4 platform-aware text)", () => {
  for (const { name, backend, namesFileRoot } of WIN32_STORAGE_MESSAGES) {
    test(`${name}: no POSIX mode claims in the user-facing text`, () => {
      const message = withPlatform("win32", () => storedKeyMessage(backend));
      assert.ok(message.length > 0);
      assert.doesNotMatch(message, POSIX_MODE_CLAIM,
        "win32 text must not cite POSIX modes (0600/0700/chmod) that do not protect files there");
    });

    test(`${name}: names the Windows fallback root and Credential Manager`, () => {
      const message = withPlatform("win32", () => storedKeyMessage(backend));
      assert.match(message, /Windows Credential Manager/);
      if (namesFileRoot) {
        assert.match(message, /%LOCALAPPDATA%\\Keyring/);
      }
    });
  }

  test("the encrypted-file backend label drops 0600 on win32", () => {
    // ENCRYPTED_FILE_BACKEND_LABEL is computed once at module load from the
    // real platform, so assert the platform it was built for; on POSIX the
    // label keeps its 0600 claim on purpose.
    if (process.platform === "win32") {
      assert.doesNotMatch(ENCRYPTED_FILE_BACKEND_LABEL, POSIX_MODE_CLAIM);
      assert.match(ENCRYPTED_FILE_BACKEND_LABEL, /Encrypted file \(AES-256-GCM\)/);
    } else {
      assert.match(ENCRYPTED_FILE_BACKEND_LABEL, /0600/);
    }
  });
});

describe("storedKeyMessage on Linux (M4 text unchanged)", () => {
  test("the no-keychain encrypted-file fallback still names gnome-keyring", () => {
    const message = withPlatform("linux", () => storedKeyMessage({
      backend: "file",
      location: "/home/tester/.local/share/keyring/secrets.json",
    }));
    assert.match(message, /gnome-keyring/);
    // POSIX text intentionally keeps its mode claim; only win32 dropped it.
    assert.match(message, /0600/);
  });
});
