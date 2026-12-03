import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { it } from "node:test";
import { waitForCallback } from "../../lib/auth/browser-auth.mjs";

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function partialGet(port, target, headers = "") {
  const socket = connect(port, "127.0.0.1");
  socket.on("error", () => {});
  await once(socket, "connect");
  socket.write(`GET ${target} HTTP/1.1\r\nHost: localhost:${port}\r\n${headers}`);
  // Let the listener classify the socket as used, without completing headers.
  await delay(20);
  return socket;
}

function partialRequest(port, state = "example-state") {
  return partialGet(port, `/?code=example-code&state=${state}`);
}

function finishRequest(socket) {
  return new Promise((resolve, reject) => {
    let response = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => { response += chunk; });
    socket.once("end", () => resolve(response));
    socket.once("error", reject);
    socket.write("Connection: close\r\n\r\n");
  });
}

/** The headers every answer from the listener carries (see PAGE_HEADERS): the request line can hold the callback's code and state. */
function assertNotCacheable(headers, label) {
  assert.match(headers, /^cache-control: no-store\r$/im, `${label}: never cached`);
  assert.match(headers, /^referrer-policy: no-referrer\r$/im, `${label}: no referrer`);
  assert.match(headers, /^x-content-type-options: nosniff\r$/im, `${label}: no sniffing`);
}

const ended = { code: "", failure: "The browser sign-in didn't finish in time.", fatal: false, reason: "timeout" };

it("a partial callback completed after the wait ends cannot exchange or persist", { timeout: 4000 }, async (t) => {
  const port = await freePort();
  let socket;
  let exchanges = 0;
  let activeCredential = "example-original";
  // The wait is ended by the test once the socket is in place (a long timer
  // stays as a backstop), so a stalled runner cannot end it first.
  const result = await waitForCallback("https://example.com/authorize", "example-state", async (_url, stop) => {
    socket = await partialRequest(port);
    t.after(() => socket.destroy());
    stop(ended);
  }, { port, timeoutMs: 30_000, complete: async () => {
    exchanges++;
    activeCredential = "example-replacement";
    return { redirect: "", result: { code: "example-code" } };
  } });
  assert.equal(result.reason, "timeout");
  const response = await finishRequest(socket);
  assert.equal(exchanges, 0);
  assert.equal(activeCredential, "example-original");
  assert.match(response, /^HTTP\/1.1 410/);
  assert.match(response, /run the command again/);
  assert.doesNotMatch(response, /nexus login/, "a late revoke is not sent to nexus login");
  assertNotCacheable(response.split("\r\n\r\n")[0], "the late callback's 410");
});

it("an on-time callback and a reload that arrives after the wait deadline share one completion", { timeout: 4000 }, async (t) => {
  const port = await freePort();
  const timeoutMs = 300;
  let exchanges = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  let ready;
  const listening = new Promise((resolve) => { ready = resolve; });
  const pending = waitForCallback("https://example.com/authorize", "example-state", ready, {
    port, timeoutMs,
    complete: async (outcome) => {
      exchanges++;
      entered();
      await gate;
      return { redirect: "", result: outcome };
    },
  });
  await listening;
  const first = await partialRequest(port);
  t.after(() => first.destroy());
  const firstResponse = finishRequest(first);
  await started;
  // The reload only starts after the wait's original deadline has passed
  // with the completion still pending: it must join it, not be refused.
  await delay(timeoutMs + 100);
  const reload = await partialRequest(port);
  t.after(() => reload.destroy());
  const reloadResponse = finishRequest(reload);
  await delay(50);
  release();
  assert.equal((await pending).code, "example-code");
  assert.match(await firstResponse, /^HTTP\/1.1 200/);
  assert.match(await reloadResponse, /^HTTP\/1.1 200/);
  assert.equal(exchanges, 1);
});

/**
 * A pageRedirect sign-in whose browser landed on the owner-bound page and
 * approved, with its completion held open. `settle` ends the wait while that
 * completion (the store) is still running; `contested` is what the store
 * checks before it keeps the key.
 */
async function heldCompletion(t, { pageRedirect = true } = {}) {
  const port = await freePort();
  let page = "";
  let settle = () => {};
  let ready;
  const listening = new Promise((resolve) => { ready = resolve; });
  let guard;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const pending = waitForCallback("https://example.com/authorize", "example-state", async (url, stop) => {
    page = new URL(url);
    settle = stop;
    ready();
  }, {
    port, timeoutMs: 30_000, signInPage: true, pageRedirect, path: "/callback",
    complete: async (outcome, given) => {
      guard = given;
      entered();
      await gate;
      return { redirect: "", result: outcome };
    },
  });
  await listening;
  // The first browser claims the page and keeps its cookie.
  const claimed = await fetch(`http://127.0.0.1:${port}${page.pathname}`, { redirect: "manual" });
  const cookie = (claimed.headers.get("set-cookie") ?? "").split(";")[0];
  // Another browser's page load starts before the wait ends: its headers are
  // still incomplete, so it is a used socket that survives the shutdown.
  const second = await partialGet(port, page.pathname);
  t.after(() => second.destroy());
  const callback = fetch(`http://localhost:${port}/callback?code=example-code&state=example-state`, { headers: { cookie } })
    .catch(() => null);
  await started;
  return {
    port, second, callback, settle, contested: () => guard.contested(),
    release: () => release(),
    pending,
  };
}

it("a second browser's page load that completes after the wait ends still contests the store in flight", { timeout: 4000 }, async (t) => {
  const run = await heldCompletion(t);
  assert.equal(run.contested(), false);
  // The completion's own deadline answers the browser and ends the wait while
  // the store is still running.
  run.settle(ended);
  assert.equal((await run.pending).reason, "timeout");
  const response = await finishRequest(run.second);
  assert.match(response, /^HTTP\/1.1 410/);
  assertNotCacheable(response.split("\r\n\r\n")[0], "the late page load's 410");
  assert.equal(run.contested(), true, "the store sees the contest and puts the previous credential back");
  run.release();
  await run.callback;
});

it("a late request for another path does not contest the store in flight", { timeout: 4000 }, async (t) => {
  const run = await heldCompletion(t);
  const stray = await partialGet(run.port, "/nothing");
  t.after(() => stray.destroy());
  run.settle(ended);
  await run.pending;
  assert.match(await finishRequest(stray), /^HTTP\/1.1 410/);
  assert.equal(run.contested(), false);
  run.release();
  await run.callback;
});

it("the contested page's 409 is not cacheable either", { timeout: 4000 }, async () => {
  const port = await freePort();
  let page = "";
  let ready;
  const listening = new Promise((resolve) => { ready = resolve; });
  const pending = waitForCallback("https://example.com/authorize", "example-state", async (url) => {
    page = new URL(url);
    ready();
  }, { port, timeoutMs: 30_000, signInPage: true, pageRedirect: true, path: "/callback" });
  await listening;
  const first = await fetch(`http://127.0.0.1:${port}${page.pathname}`, { redirect: "manual" });
  assert.equal(first.status, 302);
  const second = await fetch(`http://127.0.0.1:${port}${page.pathname}`, { redirect: "manual" });
  assert.equal(second.status, 409);
  assert.equal(second.headers.get("cache-control"), "no-store");
  assert.equal(second.headers.get("referrer-policy"), "no-referrer");
  assert.equal((await pending).reason, "contested");
});

it("a callback with an unissued state never starts completion", { timeout: 4000 }, async (t) => {
  const port = await freePort();
  let exchanges = 0;
  const pending = waitForCallback("https://example.com/authorize", "example-state", async () => {
    const socket = await partialRequest(port, "example-other-state");
    t.after(() => socket.destroy());
    assert.match(await finishRequest(socket), /^HTTP\/1.1 200/);
  }, { port, timeoutMs: 150, complete: async () => { exchanges++; } });
  assert.equal((await pending).reason, "timeout");
  assert.equal(exchanges, 0);
});
