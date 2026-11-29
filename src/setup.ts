/**
 * `coz setup omp|claude`: wire coz into a harness and turn off that harness's own loading of the MCP
 * servers coz serves, so they aren't loaded twice.
 *
 *   omp     install: `omp plugin link <this package>` (loads omp/index.ts)
 *           MCP off: names added to `disabledServers` in ~/.omp/agent/mcp.json (omp's cross-source denylist)
 *   claude  install: `claude plugin marketplace add <this package>` + `claude plugin install context-zero@context-zero`
 *           MCP off: `{ "serverName": … }` entries added to `deniedMcpServers` in ~/.claude/settings.json
 *
 * Rules: server definitions are never edited or deleted, only name lists are appended to. Every file is
 * backed up before it changes. What setup added is recorded in ~/.config/coz/setup/<harness>.json, and
 * `--undo` removes exactly that (entries the user added themselves stay). Running it again only adds
 * what's missing.
 *
 * Planning is pure (`plan*`, `applyList`, `removeFromList`); `runSetup` does the I/O.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { claudeDir, claudeJson, loadServers, ompAgentDir, servable } from "./config.ts";
import { CONFIG_DIR } from "./paths.ts";
import { readJson, shellQuote, writeFileAtomic, writeJson } from "./util.ts";

type Env = Record<string, string | undefined>;
export type Harness = "omp" | "claude";
export const HARNESSES: Harness[] = ["omp", "claude"];

/** The package this file ships in: src/setup.ts and dist/setup.js both sit one level down. */
export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE_NAME = "@sepehr500/context-zero";
const PLUGIN_ID = "context-zero@context-zero";
const MARKETPLACE = "context-zero";

// ---------- which servers to turn off in the harness ----------

/**
 * Servers Claude Code keeps in ~/.claude.json (user scope plus each project's local scope) that coz can
 * serve: enabled, with a name and transport coz accepts. An SSE server, say, stays with Claude Code.
 */
export const claudeJsonNames = (json: unknown): string[] => {
  const o = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
  const enabled = (servers: unknown): string[] =>
    Object.entries(o(servers))
      .filter(([name, raw]) => o(raw).enabled !== false && servable(name, raw))
      .map(([name]) => name);
  return [...enabled(o(json).mcpServers), ...Object.values(o(o(json).projects)).flatMap((p) => enabled(o(p).mcpServers))];
};

/**
 * The servers coz serves, so the harness should stop loading them itself: every enabled server coz
 * resolves from `cwd` (all global files, and this project's), plus Claude Code's servers for other
 * projects in ~/.claude.json, which coz serves when run there. Servers disabled in coz stay with the harness.
 */
export const servedNames = (cwd: string, env: Env = process.env): string[] => {
  const coz = loadServers(cwd, env).servers.filter((s) => s.enabled).map((s) => s.name);
  const claude = claudeJsonNames(readJson<unknown>(claudeJson(env)));
  return [...new Set([...coz, ...claude])].sort((a, b) => a.localeCompare(b));
};

// ---------- list edits (pure) ----------

export type ListKind = "names" | "serverName";
type Entry = string | { serverName?: string; [k: string]: unknown };

const entryName = (kind: ListKind, e: unknown): string | undefined =>
  kind === "names" ? (typeof e === "string" ? e : undefined) : e && typeof e === "object" ? ((e as { serverName?: unknown }).serverName as string | undefined) : undefined;

const toEntry = (kind: ListKind, name: string): Entry => (kind === "names" ? name : { serverName: name });

/** Append the names a list lacks. Returns the new list and the names actually added. */
export const applyList = (list: unknown, kind: ListKind, names: string[]): { list: Entry[]; added: string[] } => {
  const current = Array.isArray(list) ? (list as Entry[]) : [];
  const have = new Set(current.map((e) => entryName(kind, e)).filter((n): n is string => !!n));
  const added = names.filter((n) => !have.has(n));
  return { list: [...current, ...added.map((n) => toEntry(kind, n))], added };
};

/** Remove entries setup added (by name, matching the exact entry shape setup writes). */
export const removeFromList = (list: unknown, kind: ListKind, names: string[]): { list: Entry[]; removed: string[] } => {
  const current = Array.isArray(list) ? (list as Entry[]) : [];
  const drop = new Set(names);
  const isOurs = (e: Entry): boolean => {
    const n = entryName(kind, e);
    if (!n || !drop.has(n)) return false;
    return kind === "names" || Object.keys(e as object).length === 1; // never touch an entry carrying other keys
  };
  return { list: current.filter((e) => !isOurs(e)), removed: current.filter(isOurs).map((e) => entryName(kind, e)!) };
};

// ---------- JSON files: strict read, format-preserving write ----------

type JsonFile = { exists: boolean; data: Record<string, unknown>; indent: string | number; mode: number };

/** Read a JSON object strictly. Files with comments are refused rather than rewritten without them. */
export const readJsonFile = (path: string): JsonFile => {
  if (!existsSync(path)) return { exists: false, data: {}, indent: 2, mode: 0o644 };
  const src = readFileSync(path, "utf8");
  let data: unknown;
  try {
    data = src.trim() ? JSON.parse(src) : {};
  } catch {
    throw new Error(`${path} is not plain JSON (comments or a syntax error); edit it by hand or fix it first`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error(`${path}: expected a JSON object`);
  const m = src.match(/^\{\r?\n([ \t]+)/);
  const indent = m ? (m[1].includes("\t") ? "\t" : m[1].length) : 2;
  return { exists: true, data: data as Record<string, unknown>, indent, mode: statSync(path).mode & 0o777 };
};

const stamp = (d = new Date()): string => d.toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");

/** Copy a file next to itself before changing it. */
const backup = (path: string): string => {
  let target = `${path}.coz-backup-${stamp()}`;
  for (let i = 2; existsSync(target); i++) target = `${path}.coz-backup-${stamp()}-${i}`;
  copyFileSync(path, target);
  chmodSync(target, statSync(path).mode & 0o777);
  return target;
};

const writeJsonFile = (path: string, f: JsonFile, data: Record<string, unknown>): void =>
  writeFileAtomic(path, `${JSON.stringify(data, null, f.indent)}\n`, f.mode);

// ---------- harness descriptions ----------

type ListTarget = { file: string; key: string; kind: ListKind; what: string };
type Command = { argv: string[]; why: string };
type Install = {
  /** Commands still needed to install coz in the harness ([] = already installed); undefined = its CLI isn't on PATH. */
  pending: () => Command[] | undefined;
  uninstall: Command[];
};

export const listTarget = (h: Harness, env: Env): ListTarget =>
  h === "omp"
    ? { file: join(ompAgentDir(env), "mcp.json"), key: "disabledServers", kind: "names", what: "omp's MCP denylist" }
    : { file: join(claudeDir(env), "settings.json"), key: "deniedMcpServers", kind: "serverName", what: "Claude Code's MCP denylist" };

export type Runner = (argv: string[]) => { code: number; stdout: string; stderr: string };

const which = (bin: string, env: Env): boolean =>
  (env.PATH ?? "").split(delimiter).some((d) => d && existsSync(join(d, bin)));

export const defaultRunner =
  (env: Env): Runner =>
  (argv) => {
    const r = spawnSync(argv[0], argv.slice(1), { env: env as NodeJS.ProcessEnv, encoding: "utf8", timeout: 180_000 });
    return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? (r.error ? String(r.error) : "") };
  };

const jsonOut = <T>(s: string): T | undefined => {
  try {
    return JSON.parse(s) as T;
  } catch {
    return undefined;
  }
};

export const installFor = (h: Harness, env: Env, run: Runner, root = PACKAGE_ROOT): Install => {
  if (h === "omp")
    return {
      pending: () => {
        if (!which("omp", env)) return undefined;
        const list = jsonOut<{ npm?: { name: string }[] }>(run(["omp", "plugin", "list", "--json"]).stdout);
        return list?.npm?.some((p) => p.name === PACKAGE_NAME) ? [] : [{ argv: ["omp", "plugin", "link", root], why: "load coz's omp extension from this package" }];
      },
      uninstall: [{ argv: ["omp", "plugin", "uninstall", PACKAGE_NAME], why: "remove coz's omp extension" }],
    };
  return {
    pending: () => {
      if (!which("claude", env)) return undefined;
      const markets = jsonOut<{ name: string }[]>(run(["claude", "plugin", "marketplace", "list", "--json"]).stdout) ?? [];
      const plugins = jsonOut<{ id: string }[]>(run(["claude", "plugin", "list", "--json"]).stdout) ?? [];
      return [
        ...(markets.some((m) => m.name === MARKETPLACE)
          ? []
          : [{ argv: ["claude", "plugin", "marketplace", "add", root], why: "register this package as a local plugin marketplace (the plugin loads in place)" }]),
        ...(plugins.some((p) => p.id === PLUGIN_ID) ? [] : [{ argv: ["claude", "plugin", "install", PLUGIN_ID, "--scope", "user"], why: "install the context-zero plugin for every project" }]),
      ];
    },
    uninstall: [
      { argv: ["claude", "plugin", "uninstall", PLUGIN_ID, "--scope", "user"], why: "remove the context-zero plugin" },
      { argv: ["claude", "plugin", "marketplace", "remove", MARKETPLACE], why: "remove the local marketplace" },
    ],
  };
};

/** The install commands for a harness, for printing when its CLI isn't on PATH. */
const manualInstall = (h: Harness, root: string): string[] =>
  h === "omp" ? [`omp plugin link ${shellQuote(root)}`] : [`claude plugin marketplace add ${shellQuote(root)}`, `claude plugin install ${PLUGIN_ID} --scope user`];

// ---------- state ----------

export type SetupState = {
  v: 1;
  harness: Harness;
  updatedAt: string;
  /** Per file: the list key, entries setup added, and every backup it made. */
  edits: Record<string, { key: string; kind: ListKind; added: string[]; backups: string[]; createdKey?: boolean }>;
  /** Install commands setup ran (their uninstall counterparts run on --undo). */
  installed: boolean;
};

export const stateFile = (h: Harness): string => join(CONFIG_DIR, "setup", `${h}.json`);
export const readState = (h: Harness): SetupState | undefined => readJson<SetupState>(stateFile(h));

// ---------- run ----------

export type SetupOptions = { cwd: string; env: Env; dryRun: boolean; undo: boolean; install: boolean; run?: Runner; root?: string };
export type SetupReport = { lines: string[]; ok: boolean };

const fmt = (argv: string[]): string => argv.map(shellQuote).join(" ");

const runCommands = (cmds: Command[], run: Runner, dryRun: boolean, out: string[]): boolean =>
  cmds.every((c) => {
    out.push(`${dryRun ? "would run" : "run"}: ${fmt(c.argv)}  (${c.why})`);
    if (dryRun) return true;
    const r = run(c.argv);
    if (r.code !== 0) out.push(`  failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().split("\n").slice(-3).join(" / ")}`);
    return r.code === 0;
  });

const setup = (h: Harness, o: SetupOptions): SetupReport => {
  const out: string[] = [];
  const run = o.run ?? defaultRunner(o.env);
  const prev = readState(h);
  let ok = true;

  // 1. Install through the harness's own package manager (first: it may write the same settings file).
  //    Without coz installed in the harness, turning its MCP loading off would just take tools away: stop.
  let installed = prev?.installed ?? false;
  if (o.install) {
    const pending = installFor(h, o.env, run, o.root).pending();
    if (pending === undefined)
      return {
        lines: [
          `${h} is not on PATH, so nothing was changed. Install coz into it by hand:`,
          ...manualInstall(h, o.root ?? PACKAGE_ROOT).map((c) => `  ${c}`),
          `then turn off its own MCP loading with: coz setup ${h} --no-install`,
        ],
        ok: false,
      };
    if (!pending.length) out.push(`coz is already installed in ${h}`);
    else {
      ok = runCommands(pending, run, o.dryRun, out);
      if (!ok) return { lines: [...out, `installing into ${h} failed, so its MCP config was left alone`], ok };
      if (!o.dryRun) installed = true;
    }
  }

  // 2. Turn off the harness's own loading of the servers coz serves.
  const t = listTarget(h, o.env);
  const names = servedNames(o.cwd, o.env);
  const file = readJsonFile(t.file);
  const { list, added } = applyList(file.data[t.key], t.kind, names);
  const before = prev?.edits[t.file] ?? { key: t.key, kind: t.kind, added: [], backups: [], createdKey: !(t.key in file.data) };
  let rec = before;
  if (!names.length) out.push("coz serves no MCP servers yet (coz ls): nothing to turn off");
  else if (!added.length) out.push(`${t.file}: ${t.key} already lists all ${names.length} server(s) coz serves`);
  else if (o.dryRun) out.push(`would add to ${t.key} in ${t.file} (${t.what}): ${added.join(", ")}`);
  else {
    const b = file.exists ? backup(t.file) : undefined;
    if (!file.exists) mkdirSync(dirname(t.file), { recursive: true });
    writeJsonFile(t.file, file, { ...file.data, [t.key]: list });
    rec = { ...before, added: [...new Set([...before.added, ...added])], backups: b ? [...before.backups, b] : before.backups };
    out.push(`added to ${t.key} in ${t.file}: ${added.join(", ")}${b ? ` (backup: ${b})` : ""}`);
  }

  if (!o.dryRun && (installed !== (prev?.installed ?? false) || rec !== before)) {
    const state: SetupState = { v: 1, harness: h, updatedAt: new Date().toISOString(), edits: { ...prev?.edits, [t.file]: rec }, installed };
    writeJson(stateFile(h), state, 0o600);
  }
  out.push(...nextSteps(h, o.dryRun));
  return { lines: out, ok };
};

const nextSteps = (h: Harness, dryRun: boolean): string[] =>
  dryRun
    ? ["dry run: nothing was changed"]
    : h === "omp"
      ? ["restart omp; /coz manages servers. Undo with: coz setup omp --undo"]
      : ["restart Claude Code (or /reload-plugins); coz is on the Bash PATH. Undo with: coz setup claude --undo"];

const undo = (h: Harness, o: SetupOptions): SetupReport => {
  const out: string[] = [];
  const run = o.run ?? defaultRunner(o.env);
  const state = readState(h);
  if (!state) return { lines: [`coz setup ${h} has not been applied (no ${stateFile(h)})`], ok: true };
  let ok = true;
  for (const [path, rec] of Object.entries(state.edits)) {
    if (!existsSync(path)) {
      out.push(`${path}: gone, nothing to remove`);
      continue;
    }
    const file = readJsonFile(path);
    const { list, removed } = removeFromList(file.data[rec.key], rec.kind, rec.added);
    if (!removed.length) out.push(`${path}: none of setup's ${rec.key} entries are left`);
    else if (o.dryRun) out.push(`would remove from ${rec.key} in ${path}: ${removed.join(", ")}`);
    else {
      const b = backup(path);
      // Drop the key only if setup created it and nothing else is left in it.
      const next = list.length || !rec.createdKey ? { ...file.data, [rec.key]: list } : Object.fromEntries(Object.entries(file.data).filter(([k]) => k !== rec.key));
      writeJsonFile(path, file, next);
      out.push(`removed from ${rec.key} in ${path}: ${removed.join(", ")} (backup: ${b})`);
    }
  }
  if (state.installed && o.install) ok = runCommands(installFor(h, o.env, run, o.root).uninstall, run, o.dryRun, out);
  else if (state.installed) out.push(`left coz installed in ${h} (--no-install)`);
  if (o.dryRun) out.push("dry run: nothing was changed");
  else if (ok) {
    rmSync(stateFile(h), { force: true });
    out.push(`undone. Backups are kept next to each file (*.coz-backup-*).`);
  }
  return { lines: out, ok };
};

export const runSetup = (h: Harness, o: SetupOptions): SetupReport => (o.undo ? undo(h, o) : setup(h, o));

/** `coz setup` without a harness: what's applied where. */
export const setupStatus = (env: Env): string[] =>
  HARNESSES.map((h) => {
    const s = readState(h);
    if (!s) return `${h}: not set up (coz setup ${h})`;
    const added = Object.entries(s.edits).map(([f, r]) => `${r.added.length} in ${f}#${r.key}`);
    return `${h}: set up ${s.updatedAt}${s.installed ? " · installed" : ""} · ${added.join(", ") || "no list entries"}`;
  });
