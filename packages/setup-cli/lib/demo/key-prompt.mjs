import process from "node:process";

import { BOLD, DIM, RESET, CLEAR_LINE } from "./ansi.mjs";

/**
 * Defaults to No, so a stray Enter never confirms.
 * @param {string} label
 * @param {{
 *   stdin?: NodeJS.ReadStream,
 *   stdout?: NodeJS.WriteStream,
 * }} [args]
 * @returns {Promise<boolean>}
 */
export async function confirmYesNo(label, { stdin = process.stdin, stdout = process.stdout } = {}) {
  if (!stdin.isTTY) {
    return false;
  }
  return new Promise((resolve) => {
    let done = false;
    const wasRaw = stdin.isRaw;
    const cleanup = () => {
      if (done) return;
      done = true;
      stdin.removeListener("data", onData);
      try { stdin.setRawMode(wasRaw); } catch { /* noop */ }
      stdin.pause();
      stdout.write(`\r${CLEAR_LINE}\n`);
    };

    stdout.write(`${DIM}${label}${RESET} ${BOLD}[y/N]${RESET} `);

    const onData = (chunk) => {
      const buf = chunk.toString("latin1");
      for (let i = 0; i < buf.length; i += 1) {
        const ch = buf[i];
        if (ch === "\x03") { // Ctrl-C
          cleanup();
          resolve(false);
          return;
        }
        if (ch === "\r" || ch === "\n") {
          cleanup();
          resolve(false);
          return;
        }
        if (ch === "y" || ch === "Y") {
          cleanup();
          resolve(true);
          return;
        }
        if (ch === "n" || ch === "N" || ch === "\x1b") {
          cleanup();
          resolve(false);
          return;
        }
      }
    };

    stdin.setEncoding("latin1");
    stdin.resume();
    stdin.setRawMode(true);
    stdin.on("data", onData);
  });
}

/**
 * The local static server has to outlive `open <url>` long enough for the
 * browser to fetch compare.html, and a fixed sleep makes the CLI look hung.
 * Ctrl-C arrives here as a raw byte, not a signal. compare.html inlines both
 * apps, so the page keeps working after the server is gone.
 *
 * @param {{ stdin?: NodeJS.ReadStream, stdout?: NodeJS.WriteStream, message?: string, timeoutMs?: number, minHoldMs?: number }} [args]
 * @returns {Promise<void>}
 */
export function pressAnyKeyToExit({
  stdin = process.stdin,
  stdout = process.stdout,
  message,
  timeoutMs = 0,
  minHoldMs = 0,
} = {}) {
  if (!stdin.isTTY) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    let canExit = minHoldMs <= 0;
    const wasRaw = stdin.isRaw;
    const cleanup = () => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      stdin.removeListener("data", onData);
      try { stdin.setRawMode(wasRaw); } catch { /* noop */ }
      stdin.pause();
      resolve();
    };
    const onData = () => {
      if (!canExit) return;
      cleanup();
    };

    const hint = message || "Press any key to exit — the comparison stays open in your browser.";
    stdout.write(`\n  ${DIM}${hint}${RESET}\n`);
    stdin.resume();
    try { stdin.setRawMode(true); } catch { /* noop */ }
    stdin.on("data", onData);
    if (!canExit) {
      setTimeout(() => { canExit = true; }, minHoldMs);
    }
    // Resuming stdin holds the event loop open, so an unattended run would
    // wait forever without this timeout.
    if (timeoutMs > 0) {
      timer = setTimeout(cleanup, timeoutMs);
    }
  });
}
