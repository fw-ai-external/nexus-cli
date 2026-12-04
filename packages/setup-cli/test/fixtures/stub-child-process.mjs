/**
 * stub-child-process.mjs
 *
 * Test double for node:child_process. A test registers a resolve hook that
 * maps the specifier "node:child_process" to this module and installs the
 * spawnSync behavior on globalThis.__stubSpawnImpl. Code under test then
 * reaches a stub instead of a real process. Every other export passes
 * through to the real builtin (the bare specifier skips the hook).
 */

export * from "child_process";

export const spawnSync = (...args) => {
  const impl = globalThis.__stubSpawnImpl;
  if (typeof impl !== "function") {
    throw new Error("stub-child-process: no __stubSpawnImpl installed");
  }
  return impl(...args);
};