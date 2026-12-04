import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { KEYRING_OP_TIMEOUT_MS, KeyringTimeoutError, withKeyringTimeout } from "../../lib/keys/keyring-timeout.mjs";

describe("withKeyringTimeout", () => {
  it("returns when the operation finishes in time", async () => {
    const value = await withKeyringTimeout(Promise.resolve("ok"), "test-op");
    assert.equal(value, "ok");
  });

  it("rejects with KeyringTimeoutError when the operation exceeds the timeout", async (t) => {
    // Deterministic: fake the clock instead of really waiting KEYRING_OP_TIMEOUT_MS.
    // The bound under test stays the product constant; only the wait is virtual.
    t.mock.timers.enable({ apis: ["setTimeout"] });

    const slow = new Promise(() => {});
    const pending = withKeyringTimeout(slow, "hanging-setPassword");

    // Still pending one tick short of the bound: the timer, not luck, drives the result.
    t.mock.timers.tick(KEYRING_OP_TIMEOUT_MS - 1);
    assert.equal(await Promise.race([pending.then(() => "settled"), Promise.resolve("pending")]), "pending");

    // Reach the deadline and drive the timeout path.
    t.mock.timers.tick(1);
    await assert.rejects(
      () => pending,
      (error) => {
        assert.ok(error instanceof KeyringTimeoutError);
        assert.equal(error.name, "KeyringTimeoutError");
        assert.match(error.message, /timed out after \d+ms \(hanging-setPassword\)/);
        assert.ok(error.message.includes(String(KEYRING_OP_TIMEOUT_MS)));
        return true;
      },
    );
  });
});
