/**
 * stub-child-process-async.mjs
 *
 * Test double for node:child_process that overrides only the async `spawn`.
 * A test registers a resolve hook that maps the specifier "node:child_process"
 * to this module and installs the spawn behavior on globalThis.__stubSpawnAsyncImpl,
 * so code under test reaches a fake child instead of a real process. With no
 * impl installed, spawn passes through to the real builtin; every other export
 * also passes through (the bare specifier skips the hook).
 */
import { spawn as realSpawn } from "child_process";

export * from "child_process";

export const spawn = (...args) => {
  const impl = globalThis.__stubSpawnAsyncImpl;
  if (typeof impl === "function") {
    return impl(...args);
  }
  return realSpawn(...args);
};