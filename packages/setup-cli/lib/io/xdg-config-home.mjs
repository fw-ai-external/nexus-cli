import os from "node:os";
import path from "node:path";
import process from "node:process";

function accountHome() {
  try {
    return os.userInfo().homedir;
  } catch {
    return "";
  }
}

/**
 * The absolute XDG_CONFIG_HOME to honor for `home`, or "". Only for the
 * account's own home (passwd, not $HOME): under `--home <dir>` or a temp HOME,
 * an inherited value would escape that home.
 * @param {string} home
 * @param {{ env?: NodeJS.ProcessEnv, realHome?: string }} [options]
 */
export function xdgConfigHomeForRealHome(home, { env = process.env, realHome = accountHome() } = {}) {
  const raw = env.XDG_CONFIG_HOME?.trim() ?? "";
  return raw && path.isAbsolute(raw) && realHome && path.resolve(home) === path.resolve(realHome) ? raw : "";
}
