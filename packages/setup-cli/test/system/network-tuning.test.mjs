import assert from "node:assert/strict";
import net from "node:net";
import { beforeEach, describe, it } from "node:test";

import {
  CONNECT_ATTEMPT_TIMEOUT_ENV,
  DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS,
  tuneConnectAttemptTimeout,
} from "../../lib/system/network-tuning.mjs";

// The timeout is a process-wide default, so each spec starts from Node's own
// value instead of inheriting whatever the previous spec left behind.
function resetToNodeDefault() {
  net.setDefaultAutoSelectFamilyAttemptTimeout(250);
}

describe("tuneConnectAttemptTimeout", () => {
  beforeEach(resetToNodeDefault);

  it("picks a default well above Node's 250ms window", () => {
    assert.ok(DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS > 250);
  });

  it("applies the built-in default when no override is set", () => {
    assert.equal(tuneConnectAttemptTimeout({}), DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS);
    assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS);
  });

  it("honors NEXUS_CONNECT_ATTEMPT_TIMEOUT_MS", () => {
    assert.equal(tuneConnectAttemptTimeout({ [CONNECT_ATTEMPT_TIMEOUT_ENV]: "4500" }), 4500);
    assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), 4500);
  });

  it("ignores values it cannot use and keeps the default", () => {
    for (const raw of ["", "  ", "abc", "0", "-1", "Infinity"]) {
      resetToNodeDefault();
      tuneConnectAttemptTimeout({ [CONNECT_ATTEMPT_TIMEOUT_ENV]: raw });
      assert.equal(
        net.getDefaultAutoSelectFamilyAttemptTimeout(),
        DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS,
        `env value ${JSON.stringify(raw)} should not be applied`,
      );
    }
  });

  it("never narrows a wider timeout that is already in force", () => {
    net.setDefaultAutoSelectFamilyAttemptTimeout(9000);
    assert.equal(tuneConnectAttemptTimeout({ [CONNECT_ATTEMPT_TIMEOUT_ENV]: "1000" }), 9000);
    assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), 9000);
  });
});
