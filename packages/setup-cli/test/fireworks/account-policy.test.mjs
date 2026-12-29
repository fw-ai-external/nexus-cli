import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";

import { loadAccountFeedback } from "../../lib/fireworks/account-policy.mjs";
import { loadFeedbackMode } from "../../lib/ratings/feedback-store.mjs";
import { FIREWORKS_GATEWAY_URL } from "../../lib/ratings/rate-core.mjs";
import {
  feedbackPolicyScope,
  refreshFeedbackPolicy,
  shouldKeepFeedbackPolicy,
} from "../../mods/ultrafast-fireworks/hooks/feedback-policy.mjs";
import { withTempHome } from "../helpers.mjs";

const KEY = "first-test-credential";
const gateway = FIREWORKS_GATEWAY_URL;

test("the CLI scopes feedback to the key and origin without storing credentials", async () => {
  await withTempHome("feedback-scope", async (home) => {
    const policy = { nexusFeedbackMode: "DEFAULT_ON" };
    await loadAccountFeedback(home, KEY, { env: {}, policy });
    const scope = await feedbackPolicyScope(home, gateway, KEY);
    assert.ok(!(await readFile(scope.file, "utf8")).includes(KEY));
    assert.equal(await loadFeedbackMode(home, ` ${KEY} `, gateway), "DEFAULT_ON");
    assert.equal(await loadFeedbackMode(home, "other-test-credential", gateway), "UNSPECIFIED");
    assert.equal(await loadFeedbackMode(home, KEY, "http://127.0.0.1:8799"), "UNSPECIFIED");
    assert.equal(await loadFeedbackMode(home, KEY, "https://gateway.example"), "UNSPECIFIED");
    await writeFile(scope.file, JSON.stringify({ ...policy, fingerprint: "wrong", mode: "DEFAULT_ON", fetchedAt: Date.now() }));
    assert.equal(await loadFeedbackMode(home, KEY, gateway), "UNSPECIFIED");
  });
});

test("offline defaults expire after a day, but only a successful read lifts a denial", async () => {
  await withTempHome("feedback-offline", async (home) => {
    const scope = await feedbackPolicyScope(home, gateway, KEY);
    const offline = () => loadFeedbackMode(home, KEY, gateway, {
      fetchPolicy: async () => { throw new Error("offline"); },
    });
    assert.equal(await offline(), "UNSPECIFIED");
    const now = Date.now();
    const store = (mode, fetchedAt) => writeFile(scope.file, JSON.stringify({ fingerprint: scope.fingerprint, mode, fetchedAt }));
    const day = 24 * 60 * 60_000;
    await loadAccountFeedback(home, KEY, { env: {}, policy: { nexusFeedbackMode: 1 } });
    await store("DEFAULT_ON", now - day + 60_000);
    assert.equal(await offline(), "DEFAULT_ON");
    for (const date of [now - day, now + day]) {
      await store("DEFAULT_ON", date);
      assert.equal(await offline(), "UNSPECIFIED");
      await store("FORCE_OFF", date);
      assert.equal(await offline(), "FORCE_OFF");
      for (const policy of [null, [], { nexusFeedbackMode: null }, { nexusFeedbackMode: "UNKNOWN" }]) {
        assert.equal(await loadAccountFeedback(home, KEY, { env: {}, policy }), "FORCE_OFF");
      }
      assert.equal(await loadAccountFeedback(home, KEY, { env: {}, policy: {} }), "UNSPECIFIED");
    }
  });
});

test("a denial wins overlapping requests in either order, even across a clock rollback", async () => {
  const scope = { file: "cache", fingerprint: "example" };
  for (const [first, second] of [["FORCE_OFF", "DEFAULT_ON"], ["DEFAULT_ON", "FORCE_OFF"]]) {
    for (const [finishesFirst, rollback] of [[0, false], [1, false], [0, true], [1, true]]) {
      let entry;
      let now = 10;
      const options = {
        readJson: async () => entry,
        writeJson: async (_, value) => { entry = value; },
        withLock: async fn => ({ ok: true, value: await fn() }),
        ttlMs: 0,
        clock: () => now,
      };
      const requests = [first, second].map(nexusFeedbackMode => {
        const started = Promise.withResolvers();
        const response = Promise.withResolvers();
        return {
          started,
          finish: () => response.resolve({ nexusFeedbackMode }),
          fetchPolicy: () => {
            started.resolve();
            return response.promise;
          },
        };
      });
      for (const request of requests) {
        request.result = refreshFeedbackPolicy(scope, { ...options, fetchPolicy: request.fetchPolicy });
        await request.started.promise;
        now++;
      }
      for (const index of [finishesFirst, 1 - finishesFirst]) {
        requests[index].finish();
        await requests[index].result;
        now = rollback && index === finishesFirst ? 5 : now + 1;
      }
      assert.equal(entry.mode, "FORCE_OFF");
      await refreshFeedbackPolicy(scope, { ...options, fetchPolicy: async () => ({ nexusFeedbackMode: "DEFAULT_ON" }) });
      assert.equal(entry.mode, "DEFAULT_ON");
    }
  }
});

test("a future-dated peer write does not prevent a successful refresh after clock rollback", async () => {
  const scope = { file: "cache", fingerprint: "example" };
  for (const mode of ["DEFAULT_ON", "FORCE_OFF"]) {
    let entry;
    await refreshFeedbackPolicy(scope, {
      clock: () => 10,
      readJson: async () => entry,
      writeJson: async (_, value) => { entry = value; },
      withLock: async fn => ({ ok: true, value: await fn() }),
      fetchPolicy: async () => {
        entry = { fingerprint: scope.fingerprint, mode, requestedAt: 20, fetchedAt: 21 };
        return { nexusFeedbackMode: "UNSPECIFIED" };
      },
    });
    assert.equal(entry.mode, "UNSPECIFIED");
    assert.equal(entry.fetchedAt, 10);
  }
});

test("a delayed response or a failed refresh cannot obscure another terminal's newer policy", async (t) => {
  await withTempHome("feedback-delay", async (home) => {
    const start = Date.now() - 100;
    t.mock.timers.enable({ apis: ["Date"], now: start + 1 });
    const write = (requestedAt, nexusFeedbackMode) => loadAccountFeedback(home, KEY, {
      env: {}, policy: { nexusFeedbackMode }, requestedAt,
    });
    const pending = Promise.withResolvers();
    const started = Promise.withResolvers();
    const late = loadFeedbackMode(home, KEY, gateway, {
      requestedAt: start, fetchPolicy: () => {
        started.resolve();
        return pending.promise;
      },
    });
    await started.promise;
    assert.equal(await write(start + 1, "FORCE_OFF"), "FORCE_OFF");
    pending.resolve({ nexusFeedbackMode: "DEFAULT_ON" });
    assert.equal(await late, "FORCE_OFF");
    assert.equal(await write(start + 1, "DEFAULT_ON"), "FORCE_OFF");
    t.mock.timers.tick(1);
    assert.equal(await write(start + 2, "DEFAULT_ON"), "DEFAULT_ON");
    t.mock.timers.tick(2);
    await Promise.all([write(start + 3, "FORCE_OFF"), write(start + 3, "DEFAULT_ON")]);
    const { file } = await feedbackPolicyScope(home, gateway, KEY);
    const stored = JSON.parse(await readFile(file, "utf8"));
    assert.equal(stored.mode, "FORCE_OFF");
    assert.ok(stored.fetchedAt > start + 3);
    t.mock.timers.tick(1);
    const result = await loadFeedbackMode(home, KEY, gateway, {
      ttlMs: 0,
      fetchPolicy: async () => {
        await write(Date.now(), "DEFAULT_ON");
        return null;
      },
    });
    assert.equal(result, "DEFAULT_ON");
  });
});

test("caches an already-fetched policy even when ratings are silenced in the current shell", async () => {
  await withTempHome("feedback-silenced-cache", async (home) => {
    const mode = await loadAccountFeedback(home, KEY, {
      env: { NEXUS_RATINGS: "0" },
      policy: { nexusFeedbackMode: "FORCE_OFF" },
    });
    assert.equal(mode, "FORCE_OFF");
    assert.equal(await loadFeedbackMode(home, KEY, gateway), "FORCE_OFF");
  });
});

test("preserves live FORCE_OFF on lock timeout or write failure without promoting failed DEFAULT_ON writes", async () => {
  const scope = { file: "cache", fingerprint: "example" };
  const staleDefault = { fingerprint: scope.fingerprint, mode: "DEFAULT_ON", requestedAt: 10, fetchedAt: 10 };

  for (const initialDisk of [null, staleDefault]) {
    const lockTimeoutForceOff = await refreshFeedbackPolicy(scope, {
      clock: () => 50,
      ttlMs: 0,
      readJson: async () => initialDisk,
      writeJson: async () => {
        throw new Error("should not write without lock");
      },
      withLock: async () => ({ ok: false, acquired: false }),
      fetchPolicy: async () => ({ nexusFeedbackMode: "FORCE_OFF" }),
    });
    assert.deepEqual(lockTimeoutForceOff, {
      fingerprint: scope.fingerprint,
      mode: "FORCE_OFF",
      requestedAt: 50,
      fetchedAt: 50,
    });

    for (const code of ["ENOSPC", "EACCES"]) {
      const writeErrorForceOff = await refreshFeedbackPolicy(scope, {
        clock: () => 60,
        ttlMs: 0,
        readJson: async () => initialDisk,
        writeJson: async () => {
          throw Object.assign(new Error(`write failed: ${code}`), { code });
        },
        withLock: async (fn) => ({ ok: true, acquired: true, value: await fn() }),
        fetchPolicy: async () => ({ nexusFeedbackMode: "FORCE_OFF" }),
      });
      assert.deepEqual(writeErrorForceOff, {
        fingerprint: scope.fingerprint,
        mode: "FORCE_OFF",
        requestedAt: 60,
        fetchedAt: 60,
      });
    }
  }

  // Older disk FORCE_OFF does not downgrade a newer live FORCE_OFF timestamp on lock timeout.
  const olderForceOff = { fingerprint: scope.fingerprint, mode: "FORCE_OFF", requestedAt: 10, fetchedAt: 10 };
  const fresherForceOff = await refreshFeedbackPolicy(scope, {
    clock: () => 70,
    ttlMs: 0,
    readJson: async () => olderForceOff,
    writeJson: async () => {},
    withLock: async () => ({ ok: false, acquired: false }),
    fetchPolicy: async () => ({ nexusFeedbackMode: "FORCE_OFF" }),
  });
  assert.equal(fresherForceOff?.mode, "FORCE_OFF");
  assert.equal(fresherForceOff?.fetchedAt, 70);

  // Clock failure after fetching FORCE_OFF still returns the live denial.
  let clockCalls = 0;
  const clockFailForceOff = await refreshFeedbackPolicy(scope, {
    clock: () => {
      clockCalls += 1;
      if (clockCalls <= 2) return 80;
      throw new Error("clock unavailable");
    },
    ttlMs: 0,
    readJson: async () => null,
    writeJson: async () => {},
    withLock: async (fn) => ({ ok: true, acquired: true, value: await fn() }),
    fetchPolicy: async () => ({ nexusFeedbackMode: "FORCE_OFF" }),
  });
  assert.deepEqual(clockFailForceOff, {
    fingerprint: scope.fingerprint,
    mode: "FORCE_OFF",
    requestedAt: 80,
    fetchedAt: 80,
  });

  // Failed DEFAULT_ON writes still fall back to disk (null -> UNSPECIFIED) rather than promoting unpersisted DEFAULT_ON.
  const failedDefaultLock = await refreshFeedbackPolicy(scope, {
    clock: () => 90,
    ttlMs: 0,
    readJson: async () => null,
    writeJson: async () => {},
    withLock: async () => ({ ok: false, acquired: false }),
    fetchPolicy: async () => ({ nexusFeedbackMode: "DEFAULT_ON" }),
  });
  assert.equal(failedDefaultLock, null);

  const failedDefaultWrite = await refreshFeedbackPolicy(scope, {
    clock: () => 90,
    ttlMs: 0,
    readJson: async () => null,
    writeJson: async () => {
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    },
    withLock: async (fn) => ({ ok: true, acquired: true, value: await fn() }),
    fetchPolicy: async () => ({ nexusFeedbackMode: "DEFAULT_ON" }),
  });
  assert.equal(failedDefaultWrite, null);

  // shouldKeepFeedbackPolicy pins overlap vs post-denial and clock-rollback ordering.
  const denial = { fingerprint: scope.fingerprint, mode: "FORCE_OFF", requestedAt: 20, fetchedAt: 25 };
  assert.equal(
    shouldKeepFeedbackPolicy(denial, { fingerprint: scope.fingerprint, mode: "DEFAULT_ON", requestedAt: 22, fetchedAt: 30 }, 30),
    true,
  );
  assert.equal(
    shouldKeepFeedbackPolicy(denial, { fingerprint: scope.fingerprint, mode: "DEFAULT_ON", requestedAt: 26, fetchedAt: 30 }, 30),
    false,
  );
  assert.equal(
    shouldKeepFeedbackPolicy(denial, { fingerprint: scope.fingerprint, mode: "DEFAULT_ON", requestedAt: 10, fetchedAt: 10 }, 10),
    false,
  );
});

test("lock timeout preserves newer superseding DEFAULT_ON on disk while keeping live FORCE_OFF over stale or overlapping entries", async () => {
  const scope = { file: "cache", fingerprint: "example" };

  // 1. A peer request started strictly after live FORCE_OFF (requestedAt > liveForceOff.fetchedAt) saved DEFAULT_ON.
  let now = 50;
  let disk = { fingerprint: scope.fingerprint, mode: "DEFAULT_ON", requestedAt: 10, fetchedAt: 10 };
  const newerDefault = { fingerprint: scope.fingerprint, mode: "DEFAULT_ON", requestedAt: 55, fetchedAt: 60 };
  const supersededByNewer = await refreshFeedbackPolicy(scope, {
    clock: () => now,
    ttlMs: 0,
    readJson: async () => disk,
    writeJson: async () => {
      throw new Error("should not write without lock");
    },
    withLock: async () => {
      now = 60;
      disk = newerDefault;
      return { ok: false, acquired: false };
    },
    fetchPolicy: async () => ({ nexusFeedbackMode: "FORCE_OFF" }),
  });
  assert.deepEqual(supersededByNewer, newerDefault);

  // 2. An overlapping DEFAULT_ON (requestedAt <= liveForceOff.fetchedAt) does not lift live FORCE_OFF on lock timeout.
  now = 50;
  disk = null;
  const overlappingDefault = { fingerprint: scope.fingerprint, mode: "DEFAULT_ON", requestedAt: 50, fetchedAt: 60 };
  const keptOverOverlap = await refreshFeedbackPolicy(scope, {
    clock: () => now,
    ttlMs: 0,
    readJson: async () => disk,
    writeJson: async () => {},
    withLock: async () => {
      now = 60;
      disk = overlappingDefault;
      return { ok: false, acquired: false };
    },
    fetchPolicy: async () => ({ nexusFeedbackMode: "FORCE_OFF" }),
  });
  assert.deepEqual(keptOverOverlap, {
    fingerprint: scope.fingerprint,
    mode: "FORCE_OFF",
    requestedAt: 50,
    fetchedAt: 50,
  });

  // 3. Stale DEFAULT_ON on disk still preserves live FORCE_OFF on lock timeout, even if clock rolls back before fallback.
  now = 50;
  disk = { fingerprint: scope.fingerprint, mode: "DEFAULT_ON", requestedAt: 10, fetchedAt: 10 };
  const keptOverStale = await refreshFeedbackPolicy(scope, {
    clock: () => now,
    ttlMs: 0,
    readJson: async () => disk,
    writeJson: async () => {},
    withLock: async () => {
      now = 20;
      return { ok: false, acquired: false };
    },
    fetchPolicy: async () => ({ nexusFeedbackMode: "FORCE_OFF" }),
  });
  assert.deepEqual(keptOverStale, {
    fingerprint: scope.fingerprint,
    mode: "FORCE_OFF",
    requestedAt: 50,
    fetchedAt: 50,
  });

  // 4. After a clock rollback, a freshly peer-written DEFAULT_ON supersedes the future-dated live FORCE_OFF.
  now = 50;
  disk = { fingerprint: scope.fingerprint, mode: "DEFAULT_ON", requestedAt: 10, fetchedAt: 10 };
  const rollbackDefault = { fingerprint: scope.fingerprint, mode: "DEFAULT_ON", requestedAt: 20, fetchedAt: 21 };
  const supersededAfterRollback = await refreshFeedbackPolicy(scope, {
    clock: () => now,
    ttlMs: 0,
    readJson: async () => disk,
    writeJson: async () => {},
    withLock: async () => {
      now = 22;
      disk = rollbackDefault;
      return { ok: false, acquired: false };
    },
    fetchPolicy: async () => ({ nexusFeedbackMode: "FORCE_OFF" }),
  });
  assert.deepEqual(supersededAfterRollback, rollbackDefault);

  // 5. A fresher FORCE_OFF on disk is returned on lock timeout.
  now = 50;
  disk = null;
  const fresherDiskForceOff = { fingerprint: scope.fingerprint, mode: "FORCE_OFF", requestedAt: 55, fetchedAt: 60 };
  const returnedFresherForceOff = await refreshFeedbackPolicy(scope, {
    clock: () => now,
    ttlMs: 0,
    readJson: async () => disk,
    writeJson: async () => {},
    withLock: async () => {
      now = 60;
      disk = fresherDiskForceOff;
      return { ok: false, acquired: false };
    },
    fetchPolicy: async () => ({ nexusFeedbackMode: "FORCE_OFF" }),
  });
  assert.deepEqual(returnedFresherForceOff, fresherDiskForceOff);

  // 6. An expired (>24h) pre-denial DEFAULT_ON resurrected by clock rollback cannot lift live FORCE_OFF.
  const dayMs = 24 * 60 * 60_000;
  const staleDefaultAt = 10_000;
  now = staleDefaultAt + dayMs + 30 * 60_000;
  disk = {
    fingerprint: scope.fingerprint,
    mode: "DEFAULT_ON",
    requestedAt: staleDefaultAt,
    fetchedAt: staleDefaultAt,
  };
  const keptOverResurrectedStale = await refreshFeedbackPolicy(scope, {
    clock: () => now,
    ttlMs: 0,
    readJson: async () => disk,
    writeJson: async () => {},
    withLock: async () => {
      now = staleDefaultAt + dayMs - 30 * 60_000;
      return { ok: false, acquired: false };
    },
    fetchPolicy: async () => ({ nexusFeedbackMode: "FORCE_OFF" }),
  });
  assert.equal(keptOverResurrectedStale?.mode, "FORCE_OFF");
  assert.equal(keptOverResurrectedStale?.fetchedAt, staleDefaultAt + dayMs + 30 * 60_000);
});
