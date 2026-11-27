import { spawn } from "node:child_process";
import { mkdirSync, openSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { fromWire, cozError } from "./errors.ts";
import { DAEMON_LOG, ensurePrivateDir, RUNTIME_DIR, SOCKET_PATH, STATE_DIR } from "./paths.ts";
import { codeVersion, DAEMON_ENTRY, lineReader, type Response } from "./rpc.ts";

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; onProgress?: (p: string) => void };

type Channel = { sock: Socket; pending: Map<number, Pending>; nextId: number };

const open = (): Promise<Channel> =>
  new Promise((resolve, reject) => {
    ensurePrivateDir(RUNTIME_DIR); // never talk to a socket in a directory someone else controls
    const sock = connect(SOCKET_PATH);
    const ch: Channel = { sock, pending: new Map(), nextId: 1 };
    sock.once("connect", () => resolve(ch));
    sock.once("error", reject);
    sock.on(
      "data",
      lineReader((line) => {
        const msg = JSON.parse(line) as Response;
        const p = ch.pending.get(msg.id);
        if (!p) return;
        if ("progress" in msg) return p.onProgress?.(msg.progress);
        ch.pending.delete(msg.id);
        if ("error" in msg) p.reject(fromWire(msg.error));
        else p.resolve(msg.result);
      }),
    );
    sock.on("close", () => {
      for (const p of ch.pending.values()) p.reject(cozError("CONNECT", "daemon connection closed", "coz daemon log"));
      ch.pending.clear();
    });
  });

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const spawnDaemon = (): void => {
  mkdirSync(STATE_DIR, { recursive: true });
  ensurePrivateDir(RUNTIME_DIR);
  const logFd = openSync(DAEMON_LOG, "a", 0o600);
  spawn(process.execPath, ["--disable-warning=ExperimentalWarning", DAEMON_ENTRY], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: process.env,
  }).unref();
};

const call = (ch: Channel, method: string, params: unknown, onProgress?: (p: string) => void): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const id = ch.nextId++;
    ch.pending.set(id, { resolve, reject, onProgress });
    ch.sock.write(`${JSON.stringify({ id, method, params })}\n`);
  });

const openOrSpawn = async (): Promise<Channel> => {
  try {
    return await open();
  } catch {
    spawnDaemon();
    for (let i = 0; i < 100; i++) {
      await sleep(i < 10 ? 20 : 50);
      try {
        return await open();
      } catch {
        // not up yet
      }
    }
    throw cozError("CONNECT", "daemon did not start", `see ${DAEMON_LOG}`);
  }
};

let channel: Promise<Channel> | undefined;

/** Connect (spawning if needed) and make sure the daemon runs the current code; replace it otherwise. */
const ensure = (): Promise<Channel> =>
  (channel ??= (async () => {
    const ch = await openOrSpawn();
    const { version } = (await call(ch, "hello", {})) as { version: string };
    if (version === codeVersion()) return ch;
    await call(ch, "shutdown", {}).catch(() => {});
    ch.sock.destroy();
    for (let i = 0; i < 50; i++) {
      await sleep(40);
      try {
        (await open()).sock.destroy();
      } catch {
        break; // old daemon gone
      }
    }
    return openOrSpawn();
  })());

export const rpc = async <T>(method: string, params: unknown = {}, onProgress?: (p: string) => void): Promise<T> =>
  (await call(await ensure(), method, params, onProgress)) as T;

/** Connect only if a daemon is already running (status/stop must not spawn one). */
export const rpcIfRunning = async <T>(method: string, params: unknown = {}): Promise<T | undefined> => {
  try {
    const ch = await open();
    const r = (await call(ch, method, params)) as T;
    ch.sock.destroy();
    return r;
  } catch {
    return undefined;
  }
};

export const closeClient = async (): Promise<void> => {
  const ch = await channel?.catch(() => undefined);
  ch?.sock.end();
  channel = undefined;
};
