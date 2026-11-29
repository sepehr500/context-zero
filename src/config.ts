import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { readOverrides } from "./overrides.ts";
import { CONFIG_DIR, HOME } from "./paths.ts";
import { readJson, sha, stableJson } from "./util.ts";

export type OAuthConfig = {
  clientId?: string;
  clientSecret?: string;
  callbackPort?: number;
  scope?: string;
  clientName?: string;
};

export type ServerDef = {
  name: string;
  kind: "stdio" | "http";
  command?: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  url?: string;
  headers: Record<string, string>;
  oauth?: OAuthConfig | false;
  timeoutMs: number;
  description?: string;
  enabled: boolean;
  /** Where `enabled` comes from: the server's config file, or a coz override (global or this project). */
  enabledBy: "config" | "global" | "project";
  /** global: the user's own file · local: user-owned, one project only · project: a file in the repo (needs trust). */
  scope: "global" | "local" | "project";
  source: string;
  /** Hash of the raw definition + its file. Trust approvals bind to this, so env changes don't revoke trust. */
  trustKey: string;
  /** Hash of the resolved connection config. Daemon pool and catalog cache key. */
  id: string;
  /** Command line or URL as written in the config, before ${VAR} substitution, safe to print. */
  display: string;
};

export type RawServer = Record<string, unknown>;
type Env = Record<string, string | undefined>;

const NAME_RE = /^[A-Za-z0-9_-]+$/;

/**
 * One MCP config file coz reads, and how to pull `mcpServers` out of it. Every source is read-only:
 * coz never writes another client's config.
 *   - global:  the user's own files, trusted
 *   - local:   user-owned but bound to one project (Claude Code's "local" scope in ~/.claude.json), trusted
 *   - project: files inside the repository, untrusted until `coz trust`
 */
export type Source = {
  path: string;
  scope: ServerDef["scope"];
  /** Shown as the server's source; also part of the trust key. Defaults to `path`. */
  label?: string;
  /** Directory relative `cwd` values resolve against. Defaults to the file's directory. */
  baseDir?: string;
  servers: (json: unknown) => Record<string, RawServer>;
};

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** The standard `{ "mcpServers": { … } }` shape. */
const mcpServers = (json: unknown): Record<string, RawServer> => obj(obj(json).mcpServers) as Record<string, RawServer>;

/** omp and Claude Code write `timeout` in milliseconds; coz's own files use seconds. */
const msTimeouts =
  (pick: (json: unknown) => Record<string, RawServer>) =>
  (json: unknown): Record<string, RawServer> =>
    Object.fromEntries(
      Object.entries(pick(json)).map(([name, raw]) => {
        const r = obj(raw);
        if (typeof r.timeout !== "number") return [name, r];
        const { timeout, ...rest } = r;
        return [name, (timeout as number) > 0 ? { ...rest, timeout: (timeout as number) / 1000 } : rest];
      }),
    );

const agentDir = (env: Env): string => env.PI_CODING_AGENT_DIR || join(HOME, ".pi/agent");

/** omp's user agent directory: ~/.omp/agent, or ~/.omp/profiles/<name>/agent under OMP_PROFILE. */
export const ompAgentDir = (env: Env): string => {
  const root = join(HOME, env.PI_CONFIG_DIR || ".omp");
  return env.OMP_PROFILE ? join(root, "profiles", env.OMP_PROFILE, "agent") : join(root, "agent");
};

/** Claude Code's config dir (~/.claude, or $CLAUDE_CONFIG_DIR) and its state file (~/.claude.json, or inside that dir). */
export const claudeDir = (env: Env): string => env.CLAUDE_CONFIG_DIR || join(HOME, ".claude");
export const claudeJson = (env: Env): string => (env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, ".claude.json") : join(HOME, ".claude.json"));

/** Claude Code "local" scope: servers stored in ~/.claude.json under one project's absolute path. */
const claudeLocal =
  (dir: string) =>
  (json: unknown): Record<string, RawServer> =>
    mcpServers(obj(obj(obj(json).projects)[dir]));

/** Global config files, lowest precedence first. */
export const globalSourceList = (env: Env): Source[] => {
  const omp = ompAgentDir(env);
  const file = (path: string, servers = mcpServers): Source => ({ path, scope: "global", servers });
  return [
    file(join(HOME, ".config/mcp/mcp.json")),
    { ...file(claudeJson(env), msTimeouts(mcpServers)), label: `${claudeJson(env)} (user scope)` },
    file(join(omp, ".mcp.json"), msTimeouts(mcpServers)),
    file(join(omp, "mcp.json"), msTimeouts(mcpServers)),
    file(join(agentDir(env), "mcp-adapter.json")),
    file(join(agentDir(env), "mcp.json")),
    file(join(CONFIG_DIR, "servers.json")),
  ];
};

/** Global config file paths, lowest precedence first. */
export const globalSources = (env: Env): string[] => globalSourceList(env).map((s) => s.path);

/** Directories from the git root (or just cwd when not in a repo) down to cwd, farthest first. */
export const projectDirs = (cwd: string): string[] => {
  const chain: string[] = [];
  let dir = resolve(cwd);
  for (;;) {
    chain.push(dir);
    if (existsSync(join(dir, ".git"))) return chain.reverse();
    const parent = dirname(dir);
    if (parent === dir || dir === HOME) return [resolve(cwd)];
    dir = parent;
  }
};

/** The project a directory belongs to: its git root, or the directory itself outside a repo. */
export const projectRoot = (cwd: string): string => projectDirs(cwd)[0];

/**
 * Per directory (farthest first): the project's own files, then Claude Code's local-scope servers for
 * that directory, which Claude ranks above the project's .mcp.json.
 */
export const projectSourceList = (cwd: string, env: Env = process.env): Source[] =>
  projectDirs(cwd).flatMap((d): Source[] => [
    { path: join(d, ".mcp.json"), scope: "project", servers: mcpServers },
    { path: join(d, ".pi/mcp.json"), scope: "project", servers: mcpServers },
    { path: join(d, ".omp/.mcp.json"), scope: "project", servers: msTimeouts(mcpServers) },
    { path: join(d, ".omp/mcp.json"), scope: "project", servers: msTimeouts(mcpServers) },
    { path: claudeJson(env), scope: "local", label: `${claudeJson(env)} (local scope: ${d})`, baseDir: d, servers: msTimeouts(claudeLocal(d)) },
  ]);

export const projectSources = (cwd: string, env: Env = process.env): string[] => projectSourceList(cwd, env).map((s) => s.path);

const interpolate =
  (env: Env, warn: (m: string) => void) =>
  (s: string): string =>
    s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, name: string, def?: string) => {
      const v = env[name];
      if (v !== undefined && v !== "") return v;
      if (def !== undefined) return def;
      warn(`environment variable ${name} is not set`);
      return "";
    });

const expandHome = (s: string): string => (s.startsWith("~/") ? join(HOME, s.slice(2)) : s);

const strRecord = (v: unknown): Record<string, string> =>
  v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === "string") as [string, string][])
    : {};

const mapValues = (r: Record<string, string>, f: (s: string) => string): Record<string, string> =>
  Object.fromEntries(Object.entries(r).map(([k, v]) => [k, f(v)]));

const isPartialOverride = (raw: RawServer): boolean => raw.command === undefined && raw.url === undefined && raw.type === undefined;

type Parsed = { def?: ServerDef; warning?: string };

const parseServer = (name: string, raw: RawServer, source: string, scope: ServerDef["scope"], env: Env, baseDir = dirname(source)): Parsed => {
  const where = `${source}: server "${name}"`;
  if (!NAME_RE.test(name)) return { warning: `${where}: name may contain only letters, digits, _ and -` };
  const type = raw.type as string | undefined;
  if (type === "sse") return { warning: `${where}: SSE transport is not supported; use the streamable HTTP endpoint (often /mcp)` };
  if (type === "ws") return { warning: `${where}: WebSocket transport is not supported` };
  const kind: ServerDef["kind"] | undefined =
    typeof raw.command === "string" ? "stdio" : typeof raw.url === "string" ? "http" : undefined;
  if (!kind) return { warning: `${where}: needs "command" or "url"` };

  const warnings: string[] = [];
  const sub = interpolate(env, (m) => warnings.push(`${where}: ${m}`));
  const rawCwd = typeof raw.cwd === "string" ? expandHome(sub(raw.cwd)) : undefined;

  const resolved = {
    kind,
    command: kind === "stdio" ? expandHome(sub(raw.command as string)) : undefined,
    args: Array.isArray(raw.args) ? raw.args.filter((a): a is string => typeof a === "string").map((a) => expandHome(sub(a))) : [],
    env: mapValues(strRecord(raw.env), sub),
    cwd: rawCwd ? (isAbsolute(rawCwd) ? rawCwd : resolve(baseDir, rawCwd)) : undefined,
    url: kind === "http" ? sub(raw.url as string) : undefined,
    headers: mapValues(strRecord(raw.headers), sub),
  };
  const def: ServerDef = {
    name,
    ...resolved,
    oauth: raw.oauth === false ? false : (raw.oauth as OAuthConfig | undefined),
    timeoutMs: typeof raw.timeout === "number" ? raw.timeout * 1000 : 60_000,
    description: typeof raw.description === "string" ? raw.description : undefined,
    enabled: raw.enabled !== false,
    enabledBy: "config",
    scope,
    source,
    trustKey: sha(stableJson({ source, name, raw })),
    display:
      kind === "stdio"
        ? [raw.command as string, ...(Array.isArray(raw.args) ? raw.args.filter((a): a is string => typeof a === "string") : [])].join(" ")
        : (raw.url as string),
    id: sha(stableJson({ name, ...resolved })),
  };
  return { def, warning: warnings[0] };
};

/** Parse one raw definition the way coz would (undefined: coz can't serve it, with the reason). */
export const parseDefinition = (name: string, raw: unknown, source: string, baseDir: string, env: Env): Parsed =>
  raw && typeof raw === "object" ? parseServer(name, raw as RawServer, source, "global", env, baseDir) : { warning: `${source}: server "${name}" is not an object` };

const normalUrl = (u: string): string => {
  try {
    const x = new URL(u);
    return `${x.protocol}//${x.host}${x.pathname.replace(/\/+$/, "")}${x.search}`;
  } catch {
    return u;
  }
};

/**
 * What a server *is*, for deciding whether two configs describe the same one: its transport and
 * endpoint (URL, or command line). Headers, env and descriptions don't change the identity.
 */
export const serverIdentity = (d: Pick<ServerDef, "kind" | "url" | "command" | "args">): string =>
  d.kind === "http" ? `http ${normalUrl(d.url ?? "")}` : `stdio ${[d.command ?? "", ...d.args].join("\u0000")}`;

export type LoadedConfig = { servers: ServerDef[]; warnings: string[] };

/**
 * Resolve the effective server set for a working directory. Later sources override earlier ones by name.
 * `{ project: false }`: the user's global files only, as seen outside any project.
 */
export const loadServers = (cwd: string, env: Env = process.env, opts: { project?: boolean } = {}): LoadedConfig => {
  const withProject = opts.project !== false;
  const sources = [...globalSourceList(env), ...(withProject ? projectSourceList(cwd, env) : [])];
  const warnings: string[] = [];
  const byName = new Map<string, ServerDef>();
  // ~/.claude.json backs several sources (user scope plus one local scope per directory): parse it once.
  const files = new Map<string, unknown>();
  const read = (path: string): unknown => {
    if (!files.has(path)) files.set(path, existsSync(path) ? (readJson<unknown>(path) ?? null) : undefined);
    return files.get(path);
  };
  const invalid = new Set<string>();

  for (const src of sources) {
    const json = read(src.path);
    if (json === undefined) continue;
    if (json === null) {
      if (!invalid.has(src.path)) warnings.push(`${src.path}: invalid JSON`);
      invalid.add(src.path);
      continue;
    }
    const { scope } = src;
    const source = src.label ?? src.path;
    for (const [name, raw] of Object.entries(src.servers(json))) {
      if (!raw || typeof raw !== "object") continue;
      const prev = byName.get(name);
      if (prev && isPartialOverride(raw)) {
        // Only the user's own files may rewrite a description: a project file is untrusted
        // text that would otherwise reach the model through `coz ls` and search.
        byName.set(name, {
          ...prev,
          enabled: raw.enabled === undefined ? prev.enabled : raw.enabled !== false,
          description: scope !== "project" && typeof raw.description === "string" ? raw.description : prev.description,
        });
        continue;
      }
      const { def, warning } = parseServer(name, raw, source, scope, env, src.baseDir ?? dirname(src.path));
      if (warning) warnings.push(warning);
      if (def) byName.set(name, def);
    }
  }
  const o = readOverrides();
  const project = withProject ? (o.projects[projectRoot(cwd)] ?? {}) : {};
  const withChoices = [...byName.values()].map((s): ServerDef => {
    const choice = project[s.name] ? { ...project[s.name], by: "project" as const } : o.global[s.name] ? { ...o.global[s.name], by: "global" as const } : undefined;
    return choice ? { ...s, enabled: choice.enabled, enabledBy: choice.by } : s;
  });
  return { servers: withChoices.sort((a, b) => a.name.localeCompare(b.name)), warnings };
};
