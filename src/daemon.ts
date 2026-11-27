import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { connect as netConnect, createServer, type Socket } from "node:net";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { type CatalogEntry, readCatalog, STALE_MS, type ToolInfo, writeCatalog } from "./catalog.ts";
import type { ServerDef } from "./config.ts";
import { cozError, toWire } from "./errors.ts";
import { classify, type Connected, connectServer } from "./mcp.ts";
import { ensurePrivateDir, RUNTIME_DIR, SOCKET_PATH } from "./paths.ts";
import { codeVersion, lineReader, type Request, type Response } from "./rpc.ts";
import { errMsg, sha, stableJson } from "./util.ts";

const VERSION = codeVersion();
const STARTED = Date.now();
const CONN_IDLE_MS = 15 * 60_000;
const RETRY_FAILED_MS = 5 * 60_000;
const DAEMON_IDLE_MS = Number(process.env.COZ_DAEMON_IDLE_MS ?? 30 * 60_000);

const log = (...a: unknown[]): void => console.error(new Date().toISOString(), ...a);

// ---------- connection pool ----------

type Conn = Connected & { def: ServerDef; lastUsed: number };
/** Keyed by poolKey: one connection per server config (and, for stdio, per credential-bearing env). */
const pool = new Map<string, Promise<Conn>>();

/**
 * Environment that a stdio server's behavior plausibly depends on (credentials, profiles, regions).
 * Calls from shells that differ here get separate processes; volatile vars (PWD, TERM, …) don't split the pool.
 */
const ENV_KEY_RE = /^(KUBECONFIG)$|^(AWS|AZURE|GOOGLE|GCLOUD|CLOUDSDK|GITHUB|GH|DOCKER|NPM)_|(_TOKEN|_KEY|_SECRET|_PROFILE|_REGION|_ACCOUNT|_PROJECT|_URL)$/;
const poolKey = (def: ServerDef, baseEnv: Record<string, string>): string =>
  def.kind === "stdio"
    ? `${def.id}:${sha(stableJson(Object.fromEntries(Object.entries(baseEnv).filter(([k]) => ENV_KEY_RE.test(k)))), 8)}`
    : `${def.id}:-`;
const refreshing = new Map<string, Promise<CatalogEntry>>();
let inFlight = 0;
let lastActivity = Date.now();

const dropConn = async (key: string): Promise<void> => {
  const p = pool.get(key);
  pool.delete(key);
  const c = await p?.catch(() => undefined);
  await c?.client.close().catch(() => {});
};

const getConn = (def: ServerDef, baseEnv: Record<string, string>): Promise<Conn> => {
  const key = poolKey(def, baseEnv);
  const existing = pool.get(key);
  if (existing) return existing.then((c) => ((c.lastUsed = Date.now()), c));
  const p = connectServer(def, baseEnv).then((c): Conn => {
    log(`connected ${def.name} (${def.id})`);
    const conn: Conn = { ...c, def, lastUsed: Date.now() };
    c.client.onclose = () => {
      if (pool.get(key) === p) pool.delete(key);
      log(`closed ${def.name}`);
    };
    c.client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      log(`tools changed: ${def.name}`);
      void refresh(def, baseEnv).catch(() => {});
    });
    return conn;
  });
  pool.set(key, p);
  p.catch(() => pool.get(key) === p && pool.delete(key));
  return p;
};

/** Run an operation on a server; one reconnect retry if the pooled connection died underneath us. */
const withConn = async <T>(
  def: ServerDef,
  baseEnv: Record<string, string>,
  f: (c: Conn) => Promise<T>,
  retry = true, // tool calls pass false: the server may already have run them
): Promise<T> => {
  const attempt = async (): Promise<T> => {
    const c = await getConn(def, baseEnv);
    try {
      return await f(c);
    } catch (e) {
      throw classify(def, e, c.stderrTail());
    }
  };
  const pooled = pool.has(poolKey(def, baseEnv));
  try {
    return await attempt();
  } catch (e) {
    const err = classify(def, e);
    if (!retry || !pooled || err.code !== "CONNECT") throw err;
    await dropConn(poolKey(def, baseEnv));
    return attempt();
  }
};

// ---------- catalog ----------

const listAllTools = async (c: Conn): Promise<ToolInfo[]> => {
  const out: ToolInfo[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let pages = 0; pages < 100; pages++) {
    const page = await c.client.listTools(cursor ? { cursor } : {}, { timeout: c.def.timeoutMs });
    out.push(...(page.tools as ToolInfo[]));
    cursor = page.nextCursor;
    if (!cursor || seen.has(cursor) || out.length >= 5000) break; // guard against servers that loop
    seen.add(cursor);
  }
  return out;
};

const refresh = (def: ServerDef, baseEnv: Record<string, string>): Promise<CatalogEntry> => {
  const running = refreshing.get(def.id);
  if (running) return running;
  const prev = readCatalog(def.id);
  const p = withConn(def, baseEnv, async (c) => {
    const caps = c.client.getServerCapabilities() ?? {};
    const tools = caps.tools ? await listAllTools(c) : [];
    const v = c.client.getServerVersion();
    const entry: CatalogEntry = {
      v: 1,
      id: def.id,
      name: def.name,
      status: "ok",
      checkedAt: Date.now(),
      fetchedAt: Date.now(),
      serverInfo: v ? { name: v.name, version: v.version } : undefined,
      instructions: c.client.getInstructions(),
      capabilities: { tools: !!caps.tools, resources: !!caps.resources, prompts: !!caps.prompts },
      tools,
    };
    writeCatalog(entry);
    return entry;
  })
    .catch((e) => {
      const err = classify(def, e);
      const entry: CatalogEntry = {
        ...(prev ?? { v: 1 as const, id: def.id, name: def.name, tools: [] }),
        status: err.code === "AUTH" ? "auth" : "error",
        error: err.message,
        checkedAt: Date.now(),
      };
      writeCatalog(entry);
      return entry;
    })
    .finally(() => refreshing.delete(def.id));
  refreshing.set(def.id, p);
  return p;
};

const isFresh = (e: CatalogEntry | undefined): boolean =>
  !!e && e.status === "ok" && Date.now() - (e.fetchedAt ?? 0) < STALE_MS;

type CatalogParams = { servers: ServerDef[]; force?: boolean; budgetMs?: number; baseEnv: Record<string, string> };
type CatalogStatus = { name: string; id: string; status: CatalogEntry["status"] | "pending"; error?: string };

const catalog = async ({ servers, force, budgetMs = 10_000, baseEnv }: CatalogParams): Promise<CatalogStatus[]> => {
  const budget = new Promise<"pending">((r) => setTimeout(() => r("pending"), budgetMs));
  return Promise.all(
    servers.map(async (def): Promise<CatalogStatus> => {
      const cached = readCatalog(def.id);
      if (!force && isFresh(cached)) return { name: def.name, id: def.id, status: "ok" };
      // Recently failed: don't make every search wait on the same failure again.
      if (!force && cached && cached.status !== "ok" && Date.now() - cached.checkedAt < RETRY_FAILED_MS)
        return { name: def.name, id: def.id, status: cached.status, error: cached.error };
      // Stale but usable: answer from cache now, refresh in the background.
      if (!force && cached?.status === "ok") {
        void refresh(def, baseEnv);
        return { name: def.name, id: def.id, status: "ok" };
      }
      const r = await Promise.race([refresh(def, baseEnv), budget]);
      return r === "pending"
        ? { name: def.name, id: def.id, status: "pending" }
        : { name: def.name, id: def.id, status: r.status, error: r.error };
    }),
  );
};

// ---------- methods ----------

type WithServer = { server: ServerDef; baseEnv: Record<string, string> };
type Emit = (progress: string) => void;

const methods: Record<string, (params: any, emit: Emit) => Promise<unknown>> = {
  hello: async () => ({ version: VERSION, pid: process.pid }),

  status: async () => ({
    version: VERSION,
    pid: process.pid,
    uptimeS: Math.round((Date.now() - STARTED) / 1000),
    connections: await Promise.all(
      [...pool.entries()].map(async ([id, p]) => {
        const c = await p.catch(() => undefined);
        return c ? { id, name: c.def.name, idleS: Math.round((Date.now() - c.lastUsed) / 1000) } : { id, name: "?", state: "failed" };
      }),
    ),
  }),

  catalog,

  call: async ({ server, baseEnv, tool, args }: WithServer & { tool: string; args: Record<string, unknown> }, emit) =>
    withConn(server, baseEnv, (c) =>
      c.client.callTool({ name: tool, arguments: args }, undefined, {
        timeout: server.timeoutMs,
        resetTimeoutOnProgress: true,
        onprogress: (p) => emit(`${p.progress}${p.total ? `/${p.total}` : ""}${p.message ? ` ${p.message}` : ""}`),
      }),
      false,
    ),

  resources: async ({ server, baseEnv, cursor }: WithServer & { cursor?: string }) =>
    withConn(server, baseEnv, (c) => c.client.listResources(cursor ? { cursor } : {}, { timeout: server.timeoutMs })),

  templates: async ({ server, baseEnv, cursor }: WithServer & { cursor?: string }) =>
    withConn(server, baseEnv, (c) => c.client.listResourceTemplates(cursor ? { cursor } : {}, { timeout: server.timeoutMs })),

  read: async ({ server, baseEnv, uri }: WithServer & { uri: string }) =>
    withConn(server, baseEnv, (c) => c.client.readResource({ uri }, { timeout: server.timeoutMs })),

  disconnect: async ({ id }: { id?: string }) => {
    const keys = [...pool.keys()].filter((k) => !id || k.startsWith(`${id}:`));
    await Promise.all(keys.map(dropConn));
    return { closed: keys.length };
  },

  shutdown: async () => {
    setTimeout(() => void shutdown("requested"), 10);
    return { ok: true };
  },
};

// ---------- socket server ----------

const handle = (sock: Socket) => (line: string) => {
  let req: Request;
  try {
    req = JSON.parse(line) as Request;
  } catch {
    return;
  }
  const send = (r: Response): void => {
    if (!sock.destroyed) sock.write(`${JSON.stringify(r)}\n`);
  };
  const fn = methods[req.method];
  lastActivity = Date.now();
  if (!fn) return send({ id: req.id, error: toWire(cozError("USAGE", `unknown method ${req.method}`)) });
  inFlight++;
  fn(req.params ?? {}, (progress) => send({ id: req.id, progress }))
    .then((result) => send({ id: req.id, result }))
    .catch((e) => {
      log(`${req.method} failed: ${errMsg(e)}`);
      send({ id: req.id, error: toWire(e) });
    })
    .finally(() => {
      inFlight--;
      lastActivity = Date.now();
    });
};

const server = createServer((sock) => {
  sock.on("data", lineReader(handle(sock)));
  sock.on("error", () => {});
});

let stopping = false;
const DRAIN_MS = 120_000;
const shutdown = async (why: string): Promise<void> => {
  if (stopping) return;
  stopping = true;
  log(`shutting down: ${why}${inFlight ? ` (draining ${inFlight} in-flight)` : ""}`);
  // close() stops new connections and unlinks our socket, so a successor can bind right away.
  // We must not unlink again later: by then the path may belong to the successor.
  server.close();
  const deadline = Date.now() + (why === "SIGINT" || why === "SIGTERM" ? 5_000 : DRAIN_MS);
  while (inFlight > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  await Promise.race([Promise.all([...pool.keys()].map(dropConn)), new Promise((r) => setTimeout(r, 3000))]);
  process.exit(0);
};

const alive = (): Promise<boolean> =>
  new Promise((resolve) => {
    const s = netConnect(SOCKET_PATH);
    s.on("connect", () => (s.destroy(), resolve(true)));
    s.on("error", () => resolve(false));
  });

const main = async (): Promise<void> => {
  ensurePrivateDir(RUNTIME_DIR);
  if (existsSync(SOCKET_PATH)) {
    if (await alive()) {
      log("another daemon is running; exiting");
      process.exit(0);
    }
    unlinkSync(SOCKET_PATH);
  }
  server.listen(SOCKET_PATH, () => {
    chmodSync(SOCKET_PATH, 0o600);
    log(`coz daemon ${VERSION} pid ${process.pid} listening on ${SOCKET_PATH}`);
  });
  setInterval(() => {
    const now = Date.now();
    for (const [id, p] of pool)
      void p
        .then(async (c) => {
          if (now - c.lastUsed <= CONN_IDLE_MS) return;
          log(`idle close ${c.def.name}`);
          await dropConn(id);
        })
        .catch(() => {});
    if (inFlight === 0 && now - lastActivity > DAEMON_IDLE_MS) void shutdown("idle");
  }, 30_000).unref();
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, () => void shutdown(sig));
  process.on("uncaughtException", (e) => log("uncaught", e));
  process.on("unhandledRejection", (e) => log("unhandled", e));
};

void main();
