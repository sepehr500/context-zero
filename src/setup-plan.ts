/**
 * Which of a harness's MCP servers `coz setup` may turn off: only those where coz serves the *same*
 * server the harness would load.
 *
 * A harness loads one definition per name and context (this project, another project, or nowhere in
 * particular), by its own precedence. Each such effective definition is compared with the server coz
 * serves in the same context, by name (case-insensitively) and identity (transport + URL or command
 * line, see `serverIdentity`):
 *
 *   same identity          → coz serves it: safe to turn off in the harness
 *   different, or a transport coz can't serve (SSE, WebSocket) → conflict: left on, with a warning
 *   coz doesn't serve it (no such server, disabled in coz, or an untrusted project server) → left on
 *
 * Denylists match by name for every source and project, so a name is turned off only when *every*
 * effective definition carrying it (in any letter case) is one coz serves.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { claudeJson, loadServers, ompAgentDir, parseDefinition, projectDirs, type RawServer, type ServerDef, serverIdentity } from "./config.ts";
import { HOME } from "./paths.ts";
import { trustState } from "./trust.ts";
import { readJson } from "./util.ts";

type Env = Record<string, string | undefined>;
type Obj = Record<string, unknown>;

const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const servers = (json: unknown): Record<string, RawServer> => obj(obj(json).mcpServers) as Record<string, RawServer>;

/** One config file (or part of one) a harness reads. */
export type HarnessSource = { where: string; baseDir: string; servers: Record<string, RawServer> };
/** Where a harness resolves servers: its sources, highest precedence first, and coz's view of the same place. */
export type Context = { label: string; cozCwd?: string; sources: HarnessSource[] };

const file = (path: string, where = path, pick = servers): HarnessSource | undefined =>
  existsSync(path) ? { where, baseDir: dirname(path), servers: pick(readJson<unknown>(path)) } : undefined;

const present = (xs: (HarnessSource | undefined)[]): HarnessSource[] => xs.filter((x): x is HarnessSource => !!x && Object.keys(x.servers).length > 0);

const claudeSources = (env: Env) => {
  const path = claudeJson(env);
  const json = readJson<unknown>(path);
  const user: HarnessSource = { where: `${path} (user scope)`, baseDir: dirname(path), servers: servers(json) };
  const projects = obj(obj(json).projects);
  const local = (dir: string): HarnessSource => ({ where: `${path} (local scope: ${dir})`, baseDir: dir, servers: servers(projects[dir]) });
  return { user, local, projectKeys: Object.keys(projects).filter((d) => Object.keys(servers(projects[d])).length) };
};

/**
 * The contexts a harness resolves servers in, from the config files coz also reads.
 *   claude: local scope > project .mcp.json > user scope (Claude Code's own order)
 *   omp:    project .omp > user ~/.omp/agent > Claude Code's files > root .mcp.json (omp's provider order)
 */
export const harnessContexts = (h: "omp" | "claude", cwd: string, env: Env): Context[] => {
  const cc = claudeSources(env);
  const nearest = projectDirs(cwd).reverse();
  const here = new Set(nearest);
  const others = cc.projectKeys.filter((d) => !here.has(d));
  if (h === "claude")
    return [
      { label: "outside any project", sources: present([cc.user]) },
      { label: cwd, cozCwd: cwd, sources: present([...nearest.map(cc.local), ...nearest.map((d) => file(join(d, ".mcp.json"))), cc.user]) },
      ...others.map((d) => ({ label: d, cozCwd: d, sources: present([cc.local(d), cc.user]) })),
    ];
  const omp = ompAgentDir(env);
  const ompUser = [file(join(omp, "mcp.json")), file(join(omp, ".mcp.json"))];
  return [
    { label: "outside any project", sources: present([...ompUser, cc.user]) },
    {
      label: cwd,
      cozCwd: cwd,
      sources: present([
        ...nearest.flatMap((d) => [file(join(d, ".omp/mcp.json")), file(join(d, ".omp/.mcp.json"))]),
        ...ompUser,
        ...nearest.map(cc.local),
        cc.user,
        ...nearest.map((d) => file(join(d, ".mcp.json"))),
      ]),
    },
    ...others.map((d) => ({ label: d, cozCwd: d, sources: present([...ompUser, cc.local(d), cc.user]) })),
  ];
};

type Effective = { context: string; name: string; raw: RawServer; where: string; baseDir: string; cozCwd?: string };

/** The definition the harness loads for each name in a context (first source wins), minus ones it skips. */
export const effectiveEntries = (c: Context): Effective[] => {
  const seen = new Set<string>();
  return c.sources.flatMap((s) =>
    Object.entries(s.servers).flatMap(([name, raw]) => {
      if (seen.has(name)) return [];
      seen.add(name);
      return obj(raw).enabled === false ? [] : [{ context: c.label, name, raw, where: s.where, baseDir: s.baseDir, cozCwd: c.cozCwd }];
    }),
  );
};

const describeRaw = (raw: RawServer): string => {
  const r = obj(raw);
  const endpoint = String(r.url ?? [r.command, ...(Array.isArray(r.args) ? r.args : [])].filter(Boolean).join(" "));
  const kind = typeof r.type === "string" ? r.type : r.url ? "http" : "stdio";
  return `${kind} ${endpoint.replace(/\?.*$/, "")}`; // query strings can carry tokens
};
const describeDef = (d: ServerDef): string => `${d.kind} ${d.display.replace(/\?.*$/, "")}`;

export type Verdict =
  | { kind: "deny"; entry: Effective }
  | { kind: "conflict"; entry: Effective; coz: ServerDef; why: string }
  | { kind: "keep"; entry: Effective; why?: string };

export const classify = (e: Effective, cozServers: ServerDef[], env: Env, trusted: (s: ServerDef) => boolean = () => true): Verdict => {
  const lower = e.name.toLowerCase();
  const coz = cozServers.find((s) => s.name === e.name) ?? cozServers.find((s) => s.name.toLowerCase() === lower);
  if (!coz || !coz.enabled) return { kind: "keep", entry: e };
  if (!trusted(coz)) return { kind: "keep", entry: e, why: `coz won't run "${coz.name}" until you approve it (coz trust ${coz.name}), then rerun setup` };
  const parsed = parseDefinition(e.name, e.raw, e.where, e.baseDir, env).def;
  if (!parsed) return { kind: "conflict", entry: e, coz, why: `coz can't serve that definition (${describeRaw(e.raw)})` };
  if (serverIdentity(parsed) !== serverIdentity(coz))
    return { kind: "conflict", entry: e, coz, why: `${describeRaw(e.raw)} ≠ ${describeDef(coz)}` };
  return { kind: "deny", entry: e };
};

export type DisablePlan = { names: string[]; notes: string[] };

/** Names safe to put on the harness's denylist, and why the others were left alone. */
export const planDisable = (h: "omp" | "claude", cwd: string, env: Env): DisablePlan => {
  const harness = h === "omp" ? "omp" : "Claude Code";
  const cozCache = new Map<string, ServerDef[]>();
  const cozAt = (cozCwd?: string): ServerDef[] => {
    const key = cozCwd ?? "\u0000global";
    if (!cozCache.has(key)) cozCache.set(key, loadServers(cozCwd ?? HOME, env, { project: cozCwd !== undefined }).servers);
    return cozCache.get(key)!;
  };
  const trusted = trustState();
  const verdicts = harnessContexts(h, cwd, env).flatMap((c) => effectiveEntries(c).map((e) => classify(e, cozAt(e.cozCwd), env, trusted)));
  const groups = new Map<string, Verdict[]>();
  for (const v of verdicts) groups.set(v.entry.name.toLowerCase(), [...(groups.get(v.entry.name.toLowerCase()) ?? []), v]);

  const names: string[] = [];
  const notes: string[] = [];
  for (const group of groups.values()) {
    const denies = group.filter((v) => v.kind === "deny");
    if (denies.length === group.length) {
      names.push(...new Set(denies.map((v) => v.entry.name)));
      continue;
    }
    const reasons = [
      ...new Set(
        group.flatMap((v) =>
          v.kind === "conflict"
            ? [`${v.entry.where} has "${v.entry.name}" as ${v.why.includes("≠") ? v.why.split(" ≠ ")[0] : v.why.replace(/^coz can't serve that definition \((.*)\)$/, "$1, which coz can't serve")}, coz serves ${describeDef(v.coz)} (${v.coz.source})`]
            : v.kind === "keep" && v.why
              ? [v.why]
              : [],
        ),
      ),
    ];
    if (!denies.length && !reasons.length) continue; // coz doesn't serve it at all: nothing to say
    const spelled = [...new Set(group.map((v) => `"${v.entry.name}"`))].join("/");
    const off = group.filter((v) => v.kind !== "deny").map((v) => v.entry.context);
    const where = denies.length
      ? ` coz serves it in ${denies.length} of ${group.length} places the harness loads it, and denylists match by name everywhere; not in: ${[...new Set(off)].slice(0, 3).join(", ")}${new Set(off).size > 3 ? ", …" : "."}`
      : "";
    notes.push(`left on in ${harness}: ${spelled}.${where}${reasons.length ? ` ${reasons.join("; ")}` : ""}`);
  }
  return { names: names.sort((a, b) => a.localeCompare(b)), notes: [...new Set(notes)] };
};
