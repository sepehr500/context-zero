#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { createInterface } from "node:readline";
import { type Opts, type Parsed, parseArgv } from "./args.ts";
import { assignPositionals, buildArgs, type Io, matchKey, type ParsedToolArgs, parseJsonObject, repairArgs, schemaType, tokensToPairs } from "./toolargs.ts";
import { type CatalogEntry, readCatalog, STALE_MS, type ToolInfo } from "./catalog.ts";
import { closeClient, rpc, rpcIfRunning } from "./client.ts";
import { loadServers, projectRoot, type ServerDef } from "./config.ts";
import { OVERRIDES_FILE, setOverride } from "./overrides.ts";
import { EXIT, CozError, cozError } from "./errors.ts";
import {
  type CallResult,
  callResultValue,
  decodeCursor,
  docJson,
  docRow,
  encodeCursor,
  idWidth,
  type OutputMode,
  type Page,
  paginate,
  renderCallResult,
  saveBlob,
  toolInfoText,
} from "./format.ts";
import { DAEMON_LOG } from "./paths.ts";
import { buildIndex, type Doc, parseQuery, search, skillDocs, toolDocs } from "./search.ts";
import { discoverSkills, type Skill, skillFiles } from "./skills.ts";
import { approve, revoke, trustState } from "./trust.ts";
import { hasCredentials, usesOAuth } from "./oauth.ts";
import { HARNESSES, type Harness, runSetup, setupStatus } from "./setup.ts";
import { clip, firstSentence, sha, shellQuote } from "./util.ts";

// ---------- io ----------

const out = (s: string): void => {
  process.stdout.write(s.endsWith("\n") ? s : `${s}\n`);
};
const note = (s: string): void => {
  process.stderr.write(s.endsWith("\n") ? s : `${s}\n`);
};
process.stdout.on("error", (e: NodeJS.ErrnoException) => {
  if (e.code === "EPIPE") process.exit(0); // downstream closed early (| head): normal for pipelines
  throw e;
});

const pretty = (): boolean => !!process.stdout.isTTY;


// ---------- context ----------

type Ctx = {
  cmd: string;
  consumed: Parsed["consumed"];
  argv: string[];
  positional: string[];
  opts: Opts;
  cwd: string;
  env: Record<string, string>;
  servers: ServerDef[];
  warnings: string[];
  trusted: (s: ServerDef) => boolean;
};

const makeCtx = (cmd: string, argv: string[]): Ctx => {
  const mode = cmd === "search" || cmd === "s" ? "search" : cmd === "call" ? "call" : "default";
  const { positional, opts, consumed } = parseArgv(argv, mode);
  const cwd = opts.cwd ?? process.cwd();
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
  const { servers, warnings } = loadServers(cwd, env);
  return { cmd, consumed, argv, positional, opts, cwd, env, servers, warnings, trusted: trustState() };
};

const active = (ctx: Ctx): ServerDef[] => ctx.servers.filter((s) => s.enabled && ctx.trusted(s));

type Avail = { name: string; status: string; hint?: string };

/** Make sure catalogs exist for the given servers (bounded wait), returning per-server availability notes. */
const ensureCatalogs = async (ctx: Ctx, servers: ServerDef[], budgetMs = 8000, force = false): Promise<Avail[]> => {
  const needs = force
    ? servers
    : servers.filter((s) => {
        const c = readCatalog(s.id);
        return !c || c.status !== "ok" || Date.now() - (c.fetchedAt ?? 0) > STALE_MS;
      });
  if (!needs.length) return [];
  const statuses = await rpc<{ name: string; status: string; error?: string }[]>("catalog", {
    servers: needs,
    baseEnv: ctx.env,
    budgetMs,
    force,
  });
  return statuses
    .filter((s) => s.status !== "ok")
    .map((s) => ({
      name: s.name,
      status: s.status,
      hint: s.status === "auth" ? `coz auth login ${s.name}` : s.status === "pending" ? "still connecting; retry shortly" : clip(s.error ?? "", 120),
    }));
};

const untrustedNotes = (ctx: Ctx): Avail[] =>
  ctx.servers
    .filter((s) => s.enabled && !ctx.trusted(s))
    .map((s) => ({ name: s.name, status: "untrusted", hint: `ask the user to run: coz trust -C ${shellQuote(ctx.cwd)}` }));

const availabilityNote = (notes: Avail[]): string | undefined =>
  notes.length
    ? `unavailable: ${notes
        .slice(0, 6)
        .map((n) => `${n.name} (${n.status}${n.hint ? `: ${n.hint}` : ""})`)
        .join("; ")}${notes.length > 6 ? `; +${notes.length - 6} more` : ""}`
    : undefined;

const serverText = (s: ServerDef, c: CatalogEntry | undefined): string | undefined =>
  s.description ?? (c?.instructions ? firstSentence(c.instructions, 200) : undefined);

const toolDocsFor = (servers: ServerDef[]): Doc[] =>
  servers.flatMap((s) => {
    const c = readCatalog(s.id);
    return c ? toolDocs(s.name, serverText(s, c), c.tools) : [];
  });

// ---------- pagination output ----------

const pageOpts = (ctx: Ctx, defLimit: number, defBytes = 4000): { limit: number; maxBytes: number } =>
  ctx.opts.all
    ? { limit: Infinity, maxBytes: Infinity }
    : { limit: Math.min(Math.max(1, ctx.opts.limit ?? defLimit), 100), maxBytes: ctx.opts.maxBytes ?? defBytes };

/** The current command line minus any --cursor, so footers can print an exact "next" command. */
const commandWithout = (cmd: string, argv: string[], drop: string[]): string => {
  const kept: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (drop.includes(a)) {
      i++;
      continue;
    }
    if (drop.some((d) => a.startsWith(`${d}=`))) continue;
    kept.push(a);
  }
  return ["coz", cmd, ...kept.map(shellQuote)].join(" ");
};

const footer = <T>(ctx: Ctx, page: Page<T>, next: string | undefined, extra: string[] = []): void => {
  // A complete, unannotated page needs no footer: stay quiet like ls.
  if (!next && !extra.length) return;
  const range = page.items.length ? `${page.offset + 1}–${page.offset + page.items.length} of ${page.total}` : `0 of ${page.total}`;
  const parts = [range, ...extra];
  if (next) parts.push(`next: ${commandWithout(ctx.cmd, ctx.argv, ["--cursor", "--offset"])} --cursor ${next}`);
  note(parts.join(" · "));
};

const startOffset = (ctx: Ctx, key: string, version: string): number =>
  ctx.opts.cursor ? decodeCursor(ctx.opts.cursor, key, version) : (ctx.opts.offset ?? 0);

const emitDocs = (ctx: Ctx, docs: Doc[], key: string, version: string, defLimit: number, extra: (p: Page<Doc>) => string[] = () => []): void => {
  const { limit, maxBytes } = pageOpts(ctx, defLimit);
  const ndjson = ctx.opts.ndjson || ctx.opts.json;
  const width = idWidth(docs.slice(0, 200).map((d) => d.id));
  const render = (d: Doc): string => (ndjson ? JSON.stringify(docJson(d)) : docRow(d, width));
  const page = paginate(docs, startOffset(ctx, key, version), limit, maxBytes, render);
  const w = idWidth(page.items.map((d) => d.id));
  for (const d of page.items) out(ndjson ? JSON.stringify(docJson(d)) : docRow(d, w));
  footer(ctx, page, page.next !== undefined ? encodeCursor(page.next, key, version) : undefined, extra(page));
};

// ---------- resolution ----------

const findServer = (ctx: Ctx, name: string): ServerDef => {
  const s = ctx.servers.find((x) => x.name === name) ?? ctx.servers.find((x) => x.name.toLowerCase() === name.toLowerCase());
  if (!s) {
    const names = ctx.servers.map((x) => x.name).join(", ") || "none configured";
    throw cozError("NOT_FOUND", `unknown server "${name}"`, `servers: ${names}`);
  }
  if (!s.enabled) throw cozError("USAGE", `server "${s.name}" is disabled in ${s.source}`);
  if (!ctx.trusted(s)) throw cozError("UNTRUSTED", `project server "${s.name}" (${s.source}) is not trusted`, `ask the user to run: coz trust -C ${shellQuote(ctx.cwd)}`);
  return s;
};

/** `server.tool` → longest configured server-name prefix wins, so tool names may contain dots. */
const splitId = (ctx: Ctx, id: string): { server: ServerDef; tool: string } => {
  const dot = [...ctx.servers]
    .sort((a, b) => b.name.length - a.name.length)
    .find((s) => id.startsWith(`${s.name}.`) || id.toLowerCase().startsWith(`${s.name.toLowerCase()}.`));
  if (!dot) {
    if (!id.includes(".")) throw cozError("USAGE", `expected server.tool, got "${id}"`, "coz search <query> to find tool ids");
    return { server: findServer(ctx, id.slice(0, id.indexOf("."))), tool: id.slice(id.indexOf(".") + 1) };
  }
  return { server: findServer(ctx, dot.name), tool: id.slice(dot.name.length + 1) };
};

/** "Did you mean" from the unknown name alone (not its server prefix, which would match everything). */
const suggest = (docs: Doc[], q: string, n = 3, fallback = "coz search <query>"): string => {
  const name = q.includes(".") ? q.slice(q.indexOf(".") + 1) : q.replace(/^skill:/, "");
  const idx = buildIndex(docs.map((d) => ({ ...d, serverText: undefined })));
  const hits = search(idx, parseQuery(name.replace(/[._-]/g, " "))).slice(0, n);
  return hits.length ? `did you mean: ${hits.map((h) => h.doc.id).join(", ")}` : fallback;
};

const findTool = async (ctx: Ctx, id: string): Promise<{ server: ServerDef; tool: ToolInfo | undefined; name: string }> => {
  const { server, tool } = splitId(ctx, id);
  let cat = readCatalog(server.id);
  if ((!cat || !cat.tools.length) && ctx.opts.offline) throw cozError("CONNECT", `${server.name}: no cached catalog`, `coz ls ${server.name}`);
  if (!cat || !cat.tools.length) {
    const notes = await ensureCatalogs(ctx, [server], 15_000);
    cat = readCatalog(server.id);
    if (notes[0]?.status === "auth") throw cozError("AUTH", `${server.name}: sign-in required`, `coz auth login ${server.name}`);
  }
  const t = cat?.tools.find((x) => x.name === tool) ?? cat?.tools.find((x) => x.name.toLowerCase() === tool.toLowerCase());
  return { server, tool: t, name: t?.name ?? tool };
};

const findSkill = (ctx: Ctx, name: string): Skill => {
  const n = name.replace(/^skill:/, "");
  const skills = discoverSkills(ctx.cwd, ctx.env);
  const s = skills.find((x) => x.name === n);
  if (!s) throw cozError("NOT_FOUND", `unknown skill "${n}"`, suggest(skillDocs(skills), n));
  return s;
};

// ---------- commands ----------

const cmdSearch = async (ctx: Ctx): Promise<void> => {
  const raw = [ctx.positional.join(" "), ctx.opts.kind ? `kind:${ctx.opts.kind}` : "", ctx.opts.server ? `server:${ctx.opts.server}` : ""]
    .filter(Boolean)
    .join(" ");
  if (!raw && !ctx.opts.regex) throw cozError("USAGE", "coz search <query>", "e.g. coz search 'create issue' · kind:skill · server:linear · ro:true");
  const q = parseQuery(raw);
  const wantTools = q.filters.kind !== "skill";
  const servers = active(ctx).filter((s) => !q.filters.server || q.filters.server.some((re) => re.test(s.name)));
  const notes = [...(wantTools ? await ensureCatalogs(ctx, servers) : []), ...(wantTools ? untrustedNotes(ctx) : [])];
  const docs = [...(wantTools ? toolDocsFor(servers) : []), ...(q.filters.kind !== "tool" ? skillDocs(discoverSkills(ctx.cwd, ctx.env).filter((s) => !s.hidden)) : [])];
  const idx = buildIndex(docs);
  const hits = search(idx, q, { regex: ctx.opts.regex ? new RegExp(ctx.opts.regex, "i") : undefined });
  if (!hits.length) {
    note(`no matches for ${JSON.stringify(raw || ctx.opts.regex)} among ${docs.length} tools/skills · try fewer or different words, or coz ls`);
    const a = availabilityNote(notes);
    if (a) note(a);
    return;
  }
  const groups = (): string[] => {
    const counts = new Map<string, number>();
    for (const h of hits) counts.set(h.doc.server ?? "skills", (counts.get(h.doc.server ?? "skills") ?? 0) + 1);
    const g = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`);
    const a = availabilityNote(notes);
    return [...(counts.size > 1 ? [g.join(", ")] : []), ...(a ? [a] : [])];
  };
  emitDocs(ctx, hits.map((h) => h.doc), `search\u0000${raw}\u0000${ctx.opts.regex ?? ""}`, idx.version, 10, groups);
};

const serverStatus = (ctx: Ctx, s: ServerDef): { status: string; tools: number; error?: string } => {
  if (!s.enabled) return { status: "disabled", tools: 0 };
  if (!ctx.trusted(s)) return { status: "untrusted", tools: 0 };
  const c = readCatalog(s.id);
  if (!c) return { status: "unknown", tools: 0 };
  return { status: c.status, tools: c.tools.length, error: c.error };
};

const cmdLs = async (ctx: Ctx): Promise<void> => {
  const [name] = ctx.positional;
  if (name) {
    const server = findServer(ctx, name);
    const notes = await ensureCatalogs(ctx, [server], 15_000);
    const cat = readCatalog(server.id);
    const docs = cat ? toolDocs(server.name, serverText(server, cat), cat.tools).sort((a, b) => a.name.localeCompare(b.name)) : [];
    if (!docs.length) {
      const a = availabilityNote(notes);
      throw a ? cozError(notes[0].status === "auth" ? "AUTH" : "CONNECT", a) : cozError("NOT_FOUND", `${server.name} has no tools`);
    }
    emitDocs(ctx, docs, `ls\u0000${server.name}`, buildIndex(docs).version, 20);
    return;
  }
  if (!ctx.opts.offline) await ensureCatalogs(ctx, active(ctx));
  const rows = ctx.servers.map((s) => ({ s, ...serverStatus(ctx, s) }));
  const version = sha(rows.map((r) => `${r.s.name}:${r.status}`).join(","), 8);
  const ndjson = ctx.opts.ndjson || ctx.opts.json;
  const w = idWidth(rows.map((r) => r.s.name));
  const render = (r: (typeof rows)[number]): string =>
    ndjson
      ? JSON.stringify({
          name: r.s.name,
          status: r.status,
          tools: r.tools,
          kind: r.s.kind,
          scope: r.s.scope,
          source: r.s.source,
          display: r.s.display,
          enabled: r.s.enabled,
          enabledBy: r.s.enabledBy,
          auth: usesOAuth(r.s) ? (hasCredentials(r.s) ? "signed-in" : "signed-out") : "none",
          ...(serverText(r.s, readCatalog(r.s.id)) ? { description: serverText(r.s, readCatalog(r.s.id)) } : {}),
          ...(r.error ? { error: r.error } : {}),
        })
      : `${r.s.name.padEnd(w)}  ${r.status.padEnd(9)} ${String(r.tools).padStart(4)} tools  ${r.s.scope.padEnd(7)} ${
          r.status === "auth" ? `→ coz auth login ${r.s.name}` : r.status === "untrusted" ? "→ coz trust (user)" : firstSentence(serverText(r.s, readCatalog(r.s.id)) ?? r.error ?? "", 70)
        }`;
  const { limit, maxBytes } = pageOpts(ctx, 20);
  const page = paginate(rows, startOffset(ctx, "ls", version), limit, maxBytes, render);
  for (const r of page.items) out(render(r));
  footer(ctx, page, page.next !== undefined ? encodeCursor(page.next, "ls", version) : undefined);
  for (const w of ctx.warnings.slice(0, 3)) note(`warning: ${w}`);
};

const cmdInfo = async (ctx: Ctx): Promise<void> => {
  const [id] = ctx.positional;
  if (!id) throw cozError("USAGE", "coz info <server.tool | server | skill:name>");
  if (id.startsWith("skill:")) return skillInfo(ctx, findSkill(ctx, id));
  if (!id.includes(".") && ctx.servers.some((s) => s.name === id)) return serverInfo(ctx, findServer(ctx, id));
  const { server, tool } = await findTool(ctx, id);
  if (!tool) {
    const cat = readCatalog(server.id);
    throw cozError("NOT_FOUND", `unknown tool "${id}"`, suggest(cat ? toolDocs(server.name, undefined, cat.tools) : [], id, 3, `coz ls ${server.name}`));
  }
  if (ctx.opts.schema) {
    out(JSON.stringify({ input: tool.inputSchema, ...(tool.outputSchema ? { output: tool.outputSchema } : {}) }, null, pretty() ? 2 : undefined));
    return;
  }
  if (ctx.opts.json) {
    out(JSON.stringify({ id: `${server.name}.${tool.name}`, ...tool }));
    return;
  }
  out(toolInfoText(server.name, tool, { full: ctx.opts.full }));
};

const serverInfo = async (ctx: Ctx, s: ServerDef): Promise<void> => {
  await ensureCatalogs(ctx, [s], 15_000);
  const c = readCatalog(s.id);
  const instr = c?.instructions?.trim() ?? "";
  const max = ctx.opts.full ? Infinity : 1500;
  const info = {
    name: s.name,
    status: c?.status ?? "unknown",
    transport: s.display,
    source: s.source,
    tools: c?.tools.length ?? 0,
    capabilities: c?.capabilities,
    server: c?.serverInfo,
  };
  if (ctx.opts.json) {
    out(JSON.stringify({ ...info, error: c?.error, instructions: instr }));
    return;
  }
  out(
    [
      `${s.name}  [${info.status}] ${info.tools} tools · ${s.kind} ${info.transport}`,
      `source: ${s.source}`,
      ...(c?.serverInfo ? [`server: ${c.serverInfo.name} ${c.serverInfo.version}`] : []),
      ...(c?.capabilities?.resources ? ["resources: yes (coz res ls " + s.name + ")"] : []),
      ...(c?.error ? [`error: ${c.error}`] : []),
      ...(s.description ? [`description: ${s.description}`] : []),
      ...(instr ? ["", instr.length > max ? `${instr.slice(0, max)}… (+${instr.length - max} chars: --full)` : instr] : []),
      "",
      `tools: coz ls ${s.name}`,
    ].join("\n"),
  );
};

const skillInfo = (ctx: Ctx, s: Skill): void => {
  const files = skillFiles(s.dir, 40);
  if (ctx.opts.json) {
    out(JSON.stringify({ ...s, files }));
    return;
  }
  out(
    [
      `skill:${s.name}${s.hidden ? "  [manual only]" : ""}`,
      s.description,
      "",
      `file: ${s.file}`,
      `dir: ${s.dir}  (resolve relative paths in the skill against this)`,
      `files: ${files.slice(0, 25).join(", ")}${files.length > 25 ? `, … (${files.length - 25} more)` : ""}`,
      `read: coz skill show ${s.name}`,
    ].join("\n"),
  );
};

// ----- call -----

/** File and stdin access for @file / @- / -. stdin can feed exactly one of them. */
const readAllStdin = async (): Promise<string> => {
  if (process.stdin.isTTY) throw cozError("USAGE", "expected input on stdin");
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
};

const wantsStdin = (p: ParsedToolArgs): boolean =>
  p.stdinJson || p.positionals.includes("@-") || p.pairs.some((x) => /(?:=|:=|\+=)@-$/.test(x));

/** stdinText: read beforehand (async) when the arguments ask for it; sync reads fail on non-blocking pipes. */
const makeIo = (ctx: Ctx, stdinText?: string): Io & { stdinUsers: string[] } => {
  const users: string[] = [];
  return {
    stdinUsers: users,
    file: (path) => {
      const full = resolvePath(ctx.cwd, path);
      if (!existsSync(full)) throw cozError("USAGE", `no such file: ${path}`, "a value that starts with @ reads a file; write @@ for a literal @");
      return readFileSync(full, "utf8");
    },
    stdin: () => {
      users.push("@-");
      if (users.length > 1) throw cozError("USAGE", "stdin can feed only one of -, @-, or --each");
      if (stdinText === undefined) throw cozError("USAGE", "expected input on stdin");
      return stdinText;
    },
  };
};

/**
 * coz flags whose name is also a parameter of this tool belong to the tool (`--timeout 30` on a tool
 * with a `timeout` param). Hand them back as tool tokens.
 */
const reclaimFlags = (ctx: Ctx, tool: ToolInfo | undefined): string[] => {
  const props = tool?.inputSchema?.properties;
  if (!props) return [];
  const back: string[] = [];
  for (const { name, value } of ctx.consumed) {
    if (!name.startsWith("--") || name === "--help") continue;
    const key = matchKey(props, name.slice(2));
    if (!key) continue;
    // A value-less flag (--text) can only mean a boolean param; otherwise it stays coz's.
    if (value === undefined && schemaType(props[key]) !== "boolean") continue;
    back.push(value === undefined ? `--${key}` : `--${key}=${value}`);
    const opt = { "--raw": "raw", "--text": "text", "--each": "each", "--loose": "loose", "--args": "args", "--parallel": "parallel", "--timeout": "timeout", "--cwd": "cwd" }[name];
    if (opt) (ctx.opts as Record<string, unknown>)[opt] = typeof ctx.opts[opt as keyof Opts] === "boolean" ? false : undefined;
  }
  return back;
};

const callArgs = async (ctx: Ctx, parsed: ParsedToolArgs, tool: ToolInfo | undefined): Promise<Record<string, unknown>> => {
  const schema = tool?.inputSchema;
  const io = makeIo(ctx, wantsStdin(parsed) ? await readAllStdin() : undefined);
  const base = {
    ...(parsed.stdinJson ? parseJsonObject(io.stdin(), "stdin") : {}),
    ...(ctx.opts.args ? parseJsonObject(ctx.opts.args, "--args") : {}),
  };
  const args = assignPositionals(buildArgs(parsed.pairs, schema, base, io), parsed.positionals, schema, io);
  return repairArgs(args, schema, ctx.opts.loose);
};

const outputMode = (ctx: Ctx): OutputMode => (ctx.opts.raw ? "raw" : ctx.opts.text ? "text" : "auto");

const doCall = (ctx: Ctx, server: ServerDef, tool: string, args: Record<string, unknown>): Promise<CallResult> => {
  const params = { server: ctx.opts.timeout ? { ...server, timeoutMs: ctx.opts.timeout * 1000 } : server, baseEnv: ctx.env, tool, args };
  const progress = process.stderr.isTTY ? (p: string) => note(`… ${p}`) : undefined;
  return rpc<CallResult>("call", params, progress);
};

const cmdCall = async (ctx: Ctx): Promise<void> => {
  const [id, ...tokens] = ctx.positional;
  if (!id) throw cozError("USAGE", "coz <server.tool> [positional…] [--param value …]", "coz <server.tool> --help");
  const { server, tool, name } = await findTool(ctx, id);
  const cat = readCatalog(server.id);
  if (!tool && cat?.tools.length)
    throw cozError("NOT_FOUND", `unknown tool "${id}"`, suggest(toolDocs(server.name, undefined, cat.tools), id, 3, `coz ls ${server.name}`));
  if (ctx.opts.help) {
    if (!tool) throw cozError("CONNECT", `${server.name}: tool list unavailable`, `coz ls ${server.name}`);
    out(toolInfoText(server.name, tool, { full: ctx.opts.full }));
    return;
  }
  const parsed = tokensToPairs([...tokens, ...reclaimFlags(ctx, tool)], tool?.inputSchema);
  if (ctx.opts.each) return callEach(ctx, server, name, tool, parsed);
  const args = await callArgs(ctx, parsed, tool);
  const result = await doCall(ctx, server, name, args);
  const text = renderCallResult(result, outputMode(ctx), pretty());
  if (result.isError) {
    note(text || "tool reported an error");
    process.exitCode = EXIT.TOOL_ERROR;
    return;
  }
  if (text) out(text);
};

/** NDJSON in → one call per line (merged over k=v pairs) → NDJSON out, in input order. */
const callEach = async (ctx: Ctx, server: ServerDef, name: string, tool: ToolInfo | undefined, parsed: ParsedToolArgs): Promise<void> => {
  if (process.stdin.isTTY) throw cozError("USAGE", "--each reads NDJSON objects from stdin");
  if (parsed.stdinJson) throw cozError("USAGE", "stdin can feed only one of -, @-, or --each");
  const schema = tool?.inputSchema;
  const base = ctx.opts.args ? parseJsonObject(ctx.opts.args, "--args") : {};
  const io = makeIo(ctx);
  io.stdinUsers.push("--each"); // so a later @- reports the conflict
  // Command-line params are fixed for every line and take precedence over line fields.
  const fixed = assignPositionals(buildArgs(parsed.pairs, schema, {}, io), parsed.positionals, schema, io);
  const parallel = Math.max(1, Math.min(ctx.opts.parallel ?? 1, 16));
  const results = new Map<number, string>();
  let nextOut = 0;
  let failed = 0;
  const flush = (): void => {
    while (results.has(nextOut)) {
      const line = results.get(nextOut)!;
      results.delete(nextOut++);
      if (line) out(line);
    }
  };
  const running = new Set<Promise<void>>();
  let n = 0;
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const i = n++;
    const job = (async () => {
      try {
        const args = repairArgs({ ...base, ...parseJsonObject(line, `stdin line ${i + 1}`), ...fixed }, schema, ctx.opts.loose);
        const r = await doCall(ctx, server, name, args);
        if (r.isError) {
          failed++;
          note(`line ${i + 1}: ${clip(renderCallResult(r, "text", false), 300)}`);
          results.set(i, "");
        } else results.set(i, JSON.stringify(ctx.opts.raw ? r : callResultValue(r)));
      } catch (e) {
        failed++;
        note(`line ${i + 1}: ${e instanceof Error ? e.message : String(e)}`);
        results.set(i, "");
      }
      flush();
    })();
    running.add(job);
    void job.finally(() => running.delete(job));
    if (running.size >= parallel) await Promise.race(running);
  }
  await Promise.all(running);
  flush();
  if (failed) {
    note(`${failed}/${n} calls failed`);
    process.exitCode = EXIT.TOOL_ERROR;
  }
};

// ----- resources -----

type ResCursor = { sc?: string; o: number; s: string };

const decodeResCursor = (c: string, server: string): ResCursor => {
  let v: ResCursor;
  try {
    v = JSON.parse(Buffer.from(c, "base64url").toString("utf8")) as ResCursor;
  } catch {
    throw cozError("USAGE", "invalid --cursor");
  }
  if (typeof v?.o !== "number" || v.s !== server) throw cozError("USAGE", "--cursor belongs to a different listing", "re-run without --cursor");
  return v;
};

const cmdRes = async (ctx: Ctx): Promise<void> => {
  const [sub, name, uri] = ctx.positional;
  if (!sub || !name) throw cozError("USAGE", "coz res ls|templates|read <server> [uri]");
  const server = findServer(ctx, name);
  if (sub === "read") {
    if (!uri) throw cozError("USAGE", "coz res read <server> <uri>");
    const r = await rpc<{ contents: { uri: string; text?: string; blob?: string; mimeType?: string }[] }>("read", { server, baseEnv: ctx.env, uri });
    for (const c of r.contents) out(c.text !== undefined ? c.text : `[${c.mimeType ?? "blob"}: ${saveBlob(c.blob ?? "", c.mimeType)}]`);
    return;
  }
  if (sub !== "ls" && sub !== "templates") throw cozError("USAGE", `unknown res subcommand "${sub}"`);
  const cur: ResCursor = ctx.opts.cursor ? decodeResCursor(ctx.opts.cursor, `${sub}:${server.name}`) : { o: 0, s: `${sub}:${server.name}` };
  const method = sub === "ls" ? "resources" : "templates";
  const r = await rpc<{ resources?: Record<string, unknown>[]; resourceTemplates?: Record<string, unknown>[]; nextCursor?: string }>(method, {
    server,
    baseEnv: ctx.env,
    cursor: cur.sc,
  });
  const items = r.resources ?? r.resourceTemplates ?? [];
  const ndjson = ctx.opts.ndjson || ctx.opts.json;
  const render = (x: Record<string, unknown>): string =>
    ndjson
      ? JSON.stringify(x)
      : [x.uri ?? x.uriTemplate, x.mimeType ?? "", x.name ?? "", firstSentence(x.description as string | undefined, 60)].filter(Boolean).join("  ");
  const { limit, maxBytes } = pageOpts(ctx, 20);
  const page = paginate(items, cur.o, limit, maxBytes, render);
  for (const x of page.items) out(render(x));
  const next: ResCursor | undefined =
    page.next !== undefined ? { ...cur, o: page.next } : r.nextCursor ? { s: cur.s, sc: r.nextCursor, o: 0 } : undefined;
  const more = r.nextCursor ? "+ more on server" : "";
  footer(ctx, { ...page, total: page.total }, next ? Buffer.from(JSON.stringify(next)).toString("base64url") : undefined, more ? [more] : []);
};

// ----- auth -----

const cmdAuth = async (ctx: Ctx): Promise<void> => {
  const [sub, name] = ctx.positional;
  const { logout } = await import("./oauth.ts");
  if (sub === "status" || !sub) {
    const http = ctx.servers.filter((s) => s.kind === "http");
    for (const s of http) {
      const how = usesOAuth(s) ? (hasCredentials(s) ? "signed in" : "not signed in") : "header auth / none";
      out(`${s.name.padEnd(idWidth(http.map((x) => x.name)))}  ${how}`);
    }
    return;
  }
  if (!name) throw cozError("USAGE", `coz auth ${sub} <server>`);
  const server = findServer(ctx, name);
  if (sub === "logout") {
    out(logout(server) ? `signed out of ${server.name}` : `${server.name}: no stored credentials`);
    await rpcIfRunning("disconnect", { id: server.id });
    return;
  }
  if (sub !== "login") throw cozError("USAGE", `unknown auth subcommand "${sub}"`);
  if (!usesOAuth(server)) throw cozError("USAGE", `${server.name} does not use OAuth (${server.kind === "stdio" ? "stdio servers handle their own auth" : "it sends its own Authorization header"})`);
  const { login } = await import("./login.ts");
  if (ctx.opts.force) logout(server);
  await login(server, note);
  await rpc("disconnect", { id: server.id });
  const [n] = await ensureCatalogs(ctx, [server], 20_000, true);
  const tools = readCatalog(server.id)?.tools.length ?? 0;
  out(n ? `${server.name}: signed in, but listing tools failed: ${n.hint}` : `${server.name}: signed in · ${tools} tools`);
};

// ----- trust -----

const cmdTrust = async (ctx: Ctx): Promise<void> => {
  const project = ctx.servers.filter((s) => s.scope === "project");
  if (!project.length) {
    out("no project MCP servers here");
    return;
  }
  if (ctx.opts.revoke) {
    out(`revoked ${revoke(project)} approval(s)`);
    return;
  }
  const pending = project.filter((s) => !ctx.trusted(s));
  for (const s of project)
    out(`${ctx.trusted(s) ? "trusted  " : "UNTRUSTED"}  ${s.name}  ${s.display}  (${s.source})`);
  if (!pending.length) return;
  // Deliberately interactive-only: trust is the user's decision, not the agent's.
  if (!process.stdin.isTTY) throw cozError("UNTRUSTED", "trusting project servers needs a person at a terminal", "the user runs: coz trust (or /coz trust in Pi)");
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const answer = await new Promise<string>((r) => rl.question(`Trust ${pending.length} server(s)? They can run commands on this machine. [y/N] `, r));
  rl.close();
  if (!/^y(es)?$/i.test(answer.trim())) {
    out("not trusted");
    return;
  }
  out(`trusted ${approve(pending).length} server(s)`);
};

// ----- enable / disable -----

/**
 * coz enable|disable <server> [--project]. Saved in coz's overrides file, never in the server's
 * config (often shared with other MCP clients). An override equal to what the next layer down
 * already says is cleared instead of written.
 */
const cmdToggle = (enabled: boolean) => async (ctx: Ctx): Promise<void> => {
  const [name] = ctx.positional;
  if (!name) throw cozError("USAGE", `coz ${enabled ? "enable" : "disable"} <server> [--project]`);
  const s = ctx.servers.find((x) => x.name === name) ?? ctx.servers.find((x) => x.name.toLowerCase() === name.toLowerCase());
  if (!s) throw cozError("NOT_FOUND", `unknown server "${name}"`, `servers: ${ctx.servers.map((x) => x.name).join(", ")}`);
  const scope = ctx.opts.project ? "project" : "global";
  const root = projectRoot(ctx.cwd);
  // "Everywhere" also replaces this project's earlier choice; other projects keep theirs.
  if (scope === "global") setOverride("project", root, s.name, undefined);
  // What would apply with this scope's choice removed? Only write a choice that changes it.
  setOverride(scope, root, s.name, undefined);
  const below = loadServers(ctx.cwd, ctx.env).servers.find((x) => x.name === s.name)!;
  if (below.enabled !== enabled) setOverride(scope, root, s.name, enabled);
  const after = loadServers(ctx.cwd, ctx.env).servers.find((x) => x.name === s.name)!;
  if (!after.enabled) await rpcIfRunning("disconnect", { id: s.id });
  const where = scope === "project" ? `in ${root}` : "everywhere";
  out(`${s.name}: ${after.enabled ? "enabled" : "disabled"} ${where} (${OVERRIDES_FILE})`);
};

// ----- skills -----

const cmdSkill = async (ctx: Ctx): Promise<void> => {
  const [sub = "ls", name] = ctx.positional;
  if (sub === "ls") {
    const skills = discoverSkills(ctx.cwd, ctx.env);
    const ndjson = ctx.opts.ndjson || ctx.opts.json;
    const w = idWidth(skills.map((s) => `skill:${s.name}`));
    const render = (s: Skill): string =>
      ndjson
        ? JSON.stringify({ id: `skill:${s.name}`, name: s.name, description: s.description, file: s.file, dir: s.dir, root: s.root, source: s.source, native: s.native, hidden: s.hidden })
        : `${`skill:${s.name}`.padEnd(w)}  ${s.hidden ? "manual " : ""}${firstSentence(s.description, 90)}  (${s.source})`;
    const version = sha(skills.map((s) => s.file).join(","), 8);
    const { limit, maxBytes } = pageOpts(ctx, 20);
    const page = paginate(skills, startOffset(ctx, "skill-ls", version), limit, maxBytes, render);
    for (const s of page.items) out(render(s));
    footer(ctx, page, page.next !== undefined ? encodeCursor(page.next, "skill-ls", version) : undefined);
    return;
  }
  if (!name) throw cozError("USAGE", `coz skill ${sub} <name>`);
  const skill = findSkill(ctx, name);
  if (sub === "path") {
    out(skill.file);
    return;
  }
  if (sub === "info") return skillInfo(ctx, skill);
  if (sub !== "show") throw cozError("USAGE", `unknown skill subcommand "${sub}"`, "coz skill ls|show|info|path");
  const lines = readFileSync(skill.file, "utf8").split("\n");
  const offset = ctx.opts.offset ?? 0;
  const limit = ctx.opts.all ? Infinity : (ctx.opts.limit ?? 200);
  const slice = lines.slice(offset, offset + limit);
  if (offset === 0) out(`[skill:${skill.name} · dir: ${skill.dir} · resolve relative paths against dir]`);
  out(slice.join("\n"));
  const end = offset + slice.length;
  if (end < lines.length) note(`lines ${offset + 1}–${end} of ${lines.length} · next: coz skill show ${skill.name} --offset ${end}`);
};

// ----- refresh / daemon -----

const cmdRefresh = async (ctx: Ctx): Promise<void> => {
  const servers = ctx.positional.length ? ctx.positional.map((n) => findServer(ctx, n)) : active(ctx);
  const notes = await ensureCatalogs(ctx, servers, 30_000, true);
  for (const s of servers) {
    const n = notes.find((x) => x.name === s.name);
    out(`${s.name}  ${n ? `${n.status}${n.hint ? `: ${n.hint}` : ""}` : `ok · ${readCatalog(s.id)?.tools.length ?? 0} tools`}`);
  }
};

const cmdDaemon = async (ctx: Ctx): Promise<void> => {
  const [sub = "status"] = ctx.positional;
  if (sub === "status") {
    const s = await rpcIfRunning<{ version: string; pid: number; uptimeS: number; connections: { name: string; idleS?: number }[] }>("status");
    if (!s) {
      out("not running (starts on first use)");
      return;
    }
    out(`pid ${s.pid} · up ${s.uptimeS}s · version ${s.version}`);
    for (const c of s.connections) out(`  ${c.name}${c.idleS !== undefined ? ` idle ${c.idleS}s` : ""}`);
    return;
  }
  if (sub === "stop" || sub === "restart") {
    const r = await rpcIfRunning("shutdown");
    out(r ? "stopped" : "not running");
    if (sub === "stop") return;
    await new Promise((r) => setTimeout(r, 300));
  }
  if (sub === "start" || sub === "restart") {
    const s = await rpc<{ pid: number }>("hello");
    out(`running · pid ${s.pid}`);
    return;
  }
  if (sub === "log") {
    if (!existsSync(DAEMON_LOG)) return out("no log yet");
    const lines = readFileSync(DAEMON_LOG, "utf8").trimEnd().split("\n");
    out(lines.slice(-(ctx.opts.lines ?? 40)).join("\n"));
    return;
  }
  throw cozError("USAGE", `unknown daemon subcommand "${sub}"`, "coz daemon status|start|stop|restart|log");
};

// ----- setup / hook -----

/** coz setup omp|claude [--dry-run] [--undo] [--no-install] [--claude-config-dir <dir>]; bare `coz setup` shows what's applied. */
const cmdSetup = async (ctx: Ctx): Promise<void> => {
  const [h] = ctx.positional;
  if (!h) {
    for (const l of setupStatus()) out(l);
    return;
  }
  if (!HARNESSES.includes(h as Harness)) throw cozError("USAGE", `unknown harness "${h}"`, `coz setup ${HARNESSES.join("|")} [--dry-run] [--undo]`);
  let r: ReturnType<typeof runSetup>;
  try {
    r = runSetup(h as Harness, {
      cwd: ctx.cwd,
      env: ctx.env,
      dryRun: ctx.opts.dryRun,
      undo: ctx.opts.undo,
      install: !ctx.opts.noInstall,
      claudeConfigDir: ctx.opts.claudeConfigDir,
    });
  } catch (e) {
    throw cozError("USAGE", e instanceof Error ? e.message : String(e));
  }
  for (const l of r.lines) out(l);
  if (!r.ok) process.exitCode = EXIT.TOOL_ERROR;
};

/**
 * coz hook claude <event>: Claude Code plugin hooks. JSON in on stdin, JSON out on stdout. Never fails
 * the hook: on any error it prints nothing, which leaves Claude Code's own behavior in place.
 */
const runHook = async (argv: string[]): Promise<number> => {
  const [harness, event] = argv;
  const { claudeHooks } = await import("./hooks.ts");
  const handler = harness === "claude" ? claudeHooks[event] : undefined;
  if (!handler) {
    note(`coz: unknown hook "${argv.join(" ")}" (hooks: ${Object.keys(claudeHooks).map((e) => `claude ${e}`).join(", ")})`);
    return EXIT.USAGE;
  }
  try {
    const chunks: Buffer[] = [];
    if (!process.stdin.isTTY) for await (const c of process.stdin) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString("utf8").trim();
    const result = handler(text ? JSON.parse(text) : {});
    if (result) out(JSON.stringify(result));
  } catch (e) {
    note(`coz hook ${argv.join(" ")}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return EXIT.OK;
};

const HELP = `coz — MCP servers and skills from one CLI. Output is paginated; footers (stderr) give the next command.

discover
  coz search <query>             rank tools and skills (fuzzy). Filters: server:<name|glob> kind:tool|skill
                                ro:true destructive:false param:<name>  "exact phrase"  -exclude  glob: linear.*issue*
  coz ls [server]                servers and status (--offline: no connecting), or one server's tools
  coz info <server.tool>         signature, params, hints (--schema raw JSON schema, --full whole description)
  coz info <server> | skill:<n>  server instructions | skill summary and files
use
  coz <server.tool> [req…] [--param value …]   ("call" is optional) · coz <server.tool> --help
       required params by position · --flag / --no-flag for booleans · repeat --tag for arrays
       k=v (coerced by schema) · k:=<json> · k+=v appends · a.b=v nests
       k=@file (contents) · k:=@file.json · k=@- (stdin) · k=@@x (literal "@x")
       --args '<json>' | -      JSON object from flag or stdin (params override it)
       --each [-P n]            NDJSON objects on stdin → one call each → NDJSON out (input order)
       --text | --raw           text blocks only | full MCP result JSON (default: structured data, else text)
       --loose                  send parameter names the schema doesn't list (normally rejected)
  coz res ls|templates <server>  resources;  coz res read <server> <uri>
  coz skill ls | show <name> [--offset n] | info <name> | path <name>
admin
  coz enable|disable <server> [--project]  (saved in coz's own overrides, not the server's config)
  coz auth login|logout <server> · coz auth status · coz trust (user only) · coz refresh [server…] · coz daemon status|stop|restart|log
  coz setup omp|claude [--dry-run] [--undo] [--no-install] [--claude-config-dir <dir>]
                                 wire coz into a harness, turn off its own loading of the servers coz serves
paging: --limit n · --cursor c · --all (no paging) · --max-bytes n · --ndjson/--json for pipes · -C <dir>
exit: 0 ok · 1 tool error · 2 usage/not found · 3 sign-in or trust needed · 4 connection/timeout`;

const COMMANDS: Record<string, (ctx: Ctx) => Promise<void>> = {
  search: cmdSearch,
  s: cmdSearch,
  ls: cmdLs,
  info: cmdInfo,
  call: cmdCall,
  res: cmdRes,
  auth: cmdAuth,
  trust: cmdTrust,
  enable: cmdToggle(true),
  disable: cmdToggle(false),
  skill: cmdSkill,
  skills: cmdSkill,
  refresh: cmdRefresh,
  daemon: cmdDaemon,
  setup: cmdSetup,
};

const main = async (): Promise<number> => {
  const argv = process.argv.slice(2);
  // `coz linear.list_issues …` is `coz call linear.list_issues …`: only tool ids contain a dot.
  const implicit = argv[0] !== undefined && !COMMANDS[argv[0]] && /^[A-Za-z0-9_-]+\.\S+$/.test(argv[0]);
  const [cmd, ...rest] = implicit ? ["call", ...argv] : argv;
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    out(HELP);
    return EXIT.OK;
  }
  if (cmd === "hook") return runHook(rest);
  const fn = COMMANDS[cmd];
  try {
    if (!fn) throw cozError("USAGE", `unknown command "${cmd}"`, "coz help");
    const ctx = makeCtx(cmd, rest);
    if (ctx.opts.help && !(cmd === "call" && ctx.positional[0])) {
      out(HELP);
      return EXIT.OK;
    }
    await fn(ctx);
    return typeof process.exitCode === "number" ? process.exitCode : EXIT.OK;
  } catch (e) {
    const err = e instanceof CozError ? e : cozError("INTERNAL", e instanceof Error ? (e.stack ?? e.message) : String(e));
    note(`coz: ${err.message}`);
    if (err.hint) note(`hint: ${err.hint}`);
    return err.exit;
  } finally {
    await closeClient();
  }
};

process.exitCode = await main();
