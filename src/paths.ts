import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const home = homedir();
const root = process.env.COZ_HOME; // test/isolation override: everything lives under one dir

const xdg = (envKey: string, fallback: string, sub: string): string =>
  root ? join(root, sub) : join(process.env[envKey] || join(home, fallback), "coz");

export const HOME = home;
export const CONFIG_DIR = xdg("XDG_CONFIG_HOME", ".config", "config");
export const CACHE_DIR = xdg("XDG_CACHE_HOME", ".cache", "cache");
export const STATE_DIR = xdg("XDG_STATE_HOME", ".local/state", "state");
export const RUNTIME_DIR = root
  ? join(root, "run")
  : process.env.XDG_RUNTIME_DIR
    ? join(process.env.XDG_RUNTIME_DIR, "coz")
    : join(tmpdir(), `coz-${process.getuid?.() ?? "user"}`);

export const SOCKET_PATH = join(RUNTIME_DIR, "daemon.sock");
export const DAEMON_LOG = join(STATE_DIR, "daemon.log");
export const CATALOG_DIR = join(CACHE_DIR, "catalog");
export const AUTH_DIR = join(CONFIG_DIR, "auth");
export const TRUST_FILE = join(CONFIG_DIR, "trust.json");
/** Tool output files (images, blobs, full outputs): private, under the runtime dir. */
export const OUT_DIR = join(RUNTIME_DIR, "out");

/**
 * Create (or verify) a directory only this user can use. Refuses directories owned by someone else
 * or reached through a symlink: a pre-created /tmp/coz-<uid> must not capture the daemon socket.
 */
export const ensurePrivateDir = (dir: string): string => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  const uid = process.getuid?.();
  if (!st.isDirectory() || (uid !== undefined && st.uid !== uid))
    throw new Error(`refusing to use ${dir}: not a directory owned by this user`);
  if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700);
  return dir;
};
