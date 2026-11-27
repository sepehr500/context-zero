/**
 * coz for Pi — replaces in-process MCP (and the skills list) with one CLI the model drives through bash.
 *
 * What reaches the model: one short system-prompt section. No MCP tool declarations, no skill list.
 *   - before_agent_start: drop <available_skills>, add the <coz> section (structured edit, so prompt caching holds).
 *   - resources_discover: register skills Pi doesn't find natively (~/.claude, ~/.codex, …) so /skill:name works.
 *   - tool_result (bash): context guard — oversized output from top-level `coz` commands is trimmed to head/tail
 *     with the full text saved to a file. Codemode's nested bash calls are left whole; the script filters them.
 *   - tool_call (bash): confirm `coz call` of tools that declare destructiveHint.
 *   - /coz: status, login, logout, trust, restart.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadServers, projectRoot } from "../src/config.ts";
import { ensurePrivateDir, OUT_DIR } from "../src/paths.ts";
import { approve, trustState } from "../src/trust.ts";
import { type ServerRow, showPanel } from "./panel.ts";

const BIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../bin");
const BUNDLED_COZ = join(BIN_DIR, "coz");
const COZ = process.env.COZ_BIN || (existsSync(BUNDLED_COZ) ? BUNDLED_COZ : "coz");
const GUARD_BYTES = Number(process.env.COZ_GUARD_BYTES ?? 10_000);
const CONFIRM = (process.env.COZ_CONFIRM ?? "destructive") !== "off";

const ensureBundledBinOnPath = (): void => {
  if (process.env.COZ_BIN || !existsSync(BUNDLED_COZ)) return;
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  const entries = (process.env[pathKey] ?? "").split(delimiter).filter(Boolean);
  if (!entries.includes(BIN_DIR)) process.env[pathKey] = [BIN_DIR, ...entries].join(delimiter);
};

type SkillRow = { name: string; dir: string; native: boolean };

const lines = (s: string): string[] => s.split("\n").filter((l) => l.trim());
const parseNdjson = <T>(s: string): T[] =>
  lines(s).flatMap((l) => {
    try {
      return [JSON.parse(l) as T];
    } catch {
      return [];
    }
  });

/** `coz` appearing as a command word (start, after a pipe/;/&&/subshell), not inside another word. */
const COZ_CMD = /(^|[\s|;&(`]|\$\()coz\s/;
const COZ_CALL = /(?:^|[\s|;&(`]|\$\()coz\s+call\s+['"]?([A-Za-z0-9_-]+\.[^\s'"|;&)]+)/g;

const section = (servers: ServerRow[]): string => {
  const names = servers.map((s) => (s.status === "ok" || s.status === "unknown" ? s.name : `${s.name} (${s.status})`));
  return [
    `coz is the gateway to MCP servers${names.length ? ` (${names.join(", ")})` : ""} and to skills. It is a Unix CLI: run it with bash.`,
    "- Before saying a capability is missing, run `coz search <what you need>`. It ranks tools and skills together, a page at a time; the stderr footer prints the exact next-page command. `coz ls` lists servers.",
    "- Inspect, then call: `coz <server.tool> --help`, then `coz <server.tool> <required…> --param value` (also `param=value`, `param:=<json>`, `param=@file` for file contents, `param=@-` for stdin, `--each` maps NDJSON lines). stdout is pure data, so chain with jq, xargs, or pipes. Images in results are attached for you to see.",
    "- A `skill:<name>` hit is a set of instructions: load it with `coz skill show <name>` and follow it.",
    "- Keep output small: use the tool's own limit/filter params and `| jq`. Calls can be slow or billed per request: to process a result in several steps, save it once (`coz … > /tmp/r.json`) and iterate on the file instead of calling again. Exit 3 means sign-in or trust is needed: relay the printed hint to the user.",
    "- In codemode, call it through tools.bash; `coz call` prints only data on success, so `JSON.parse(r.output)` works.",
  ].join("\n");
};

const saveFull = (text: string): string => {
  const path = join(ensurePrivateDir(OUT_DIR), `bash-${createHash("sha256").update(text).digest("hex").slice(0, 12)}.txt`);
  writeFileSync(path, text, { mode: 0o600 });
  return path;
};

const guard = (text: string, path: string): string => {
  const head = text.slice(0, Math.floor(GUARD_BYTES * 0.6));
  const tail = text.slice(-Math.floor(GUARD_BYTES * 0.2));
  const omitted = text.length - head.length - tail.length;
  return `${head}\n…[coz guard: ${omitted} chars omitted; full output: ${path}. Narrow it with the tool's limit/filter params, pipe through jq/head, or read the file with offset/limit]…\n${tail}`;
};

const IMAGE_MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
const IMAGE_RE = /\[image: ([^\]\n]+)\]/g;
const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** `[image: <path>]` markers that coz printed (files inside coz's private output dir only) → image blocks. */
const attachImages = (text: string): { type: "image"; data: string; mimeType: string }[] => {
  let root: string;
  try {
    root = realpathSync(OUT_DIR) + sep;
  } catch {
    return [];
  }
  const paths = [...new Set([...text.matchAll(IMAGE_RE)].map((m) => m[1].trim()))].slice(0, MAX_IMAGES);
  return paths.flatMap((p) => {
    try {
      const real = realpathSync(p);
      const mimeType = IMAGE_MIME[extname(real).toLowerCase()];
      if (!real.startsWith(root) || !mimeType || statSync(real).size > MAX_IMAGE_BYTES) return [];
      return [{ type: "image" as const, data: readFileSync(real).toString("base64"), mimeType }];
    } catch {
      return [];
    }
  });
};

export default function coz(pi: ExtensionAPI) {
  ensureBundledBinOnPath();
  let servers: ServerRow[] = [];
  const destructive = new Map<string, boolean>();

  const run = (args: string[], cwd: string, timeout = 15_000) => pi.exec(COZ, args, { cwd, timeout });

  const refreshServers = async (cwd: string): Promise<void> => {
    const r = await run(["ls", "--offline", "--ndjson", "--all"], cwd, 5_000).catch(() => undefined);
    if (r?.code === 0) servers = parseNdjson<ServerRow>(r.stdout);
  };

  pi.on("session_start", async (_e, ctx) => {
    await refreshServers(ctx.cwd);
  });

  pi.on("resources_discover", async (event) => {
    const r = await run(["skill", "ls", "--ndjson", "--all", "-C", event.cwd], event.cwd, 5_000).catch(() => undefined);
    if (!r || r.code !== 0) return;
    // coz dedupes by name with Pi-native roots first, so non-native survivors never collide with Pi's own.
    return { skillPaths: parseNdjson<SkillRow>(r.stdout).filter((s) => !s.native).map((s) => s.dir) };
  });

  pi.on("before_agent_start", async (event) => {
    const o = event.systemPromptOptions;
    o.skills.length = 0; // skills are found through `coz search`; /skill:name still works
    o.sections.coz = section(servers);
  });

  // ---- context guard + image attachment ----
  pi.on("tool_result", async (event) => {
    if (event.toolName !== "bash" || event.parentToolCallId) return; // nested (codemode): script filters
    const command = String((event.input as { command?: string })?.command ?? "");
    if (!COZ_CMD.test(command)) return;
    const text = event.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    const images = attachImages(text);
    if (Buffer.byteLength(text) <= GUARD_BYTES && !images.length) return;
    const details = event.details as { fullOutputPath?: string } | undefined;
    const guarded = Buffer.byteLength(text) <= GUARD_BYTES ? text : guard(text, details?.fullOutputPath ?? saveFull(text));
    return { content: [{ type: "text" as const, text: guarded }, ...images] };
  });

  // ---- destructive-call confirmation ----
  /** true = declares destructiveHint; undefined = couldn't tell (lookup failed for a reason other than "no such tool"). */
  const isDestructive = async (id: string, cwd: string): Promise<boolean | undefined> => {
    if (destructive.has(id)) return destructive.get(id);
    const r = await run(["info", id, "--json", "--offline"], cwd, 5_000).catch(() => undefined);
    if (r?.code === 2) return false; // unknown tool or usage error: the call itself will fail the same way
    if (r?.code !== 0) return undefined;
    let d: boolean | undefined;
    try {
      d = JSON.parse(r.stdout)?.annotations?.destructiveHint === true;
    } catch {
      d = undefined;
    }
    if (d !== undefined) destructive.set(id, d);
    return d;
  };

  pi.on("tool_call", async (event, ctx) => {
    if (!CONFIRM || event.toolName !== "bash" || !ctx.hasUI) return;
    const command = String((event.input as { command?: string })?.command ?? "");
    const ids = [...command.matchAll(COZ_CALL)].map((m) => m[1]);
    if (!ids.length) return;
    const verdicts = await Promise.all(ids.map(async (id) => ({ id, d: await isDestructive(id, ctx.cwd) })));
    const flagged = verdicts.filter((v) => v.d !== false).map((v) => (v.d ? v.id : `${v.id} (hints unknown)`));
    if (!flagged.length) return;
    const ok = await ctx.ui.confirm(`Allow MCP call: ${flagged.join(", ")}?`, command.length > 400 ? `${command.slice(0, 400)}…` : command);
    if (!ok) return { block: true, reason: `user declined destructive call to ${flagged.join(", ")}` };
  });

  // ---- /coz ----
  const notifyResult = (ctx: ExtensionContext, r: { stdout: string; stderr: string; code: number }) =>
    ctx.ui.notify([r.stdout.trim(), r.stderr.trim()].filter(Boolean).join("\n") || `exit ${r.code}`, r.code === 0 ? "info" : "warning");

  pi.registerCommand("coz", {
    description: "Context Zero: manage MCP servers (sign in, trust, reconnect, tools) · or: status | login <server> | logout <server> | trust | restart",
    getArgumentCompletions: (prefix: string) => {
      const [sub, arg] = prefix.split(/\s+/);
      if (arg !== undefined && (sub === "login" || sub === "logout"))
        return servers.filter((s) => s.name.startsWith(arg)).map((s) => ({ value: `${sub} ${s.name}`, label: s.name }));
      const subs = ["panel", "status", "login", "logout", "trust", "restart"].filter((s) => s.startsWith(sub ?? ""));
      return subs.length ? subs.map((s) => ({ value: s, label: s })) : null;
    },
    handler: async (args, ctx) => {
      const [sub = ctx.mode === "tui" ? "panel" : "status", name] = args.trim().split(/\s+/).filter(Boolean);
      if (sub === "panel") {
        await refreshServers(ctx.cwd);
        return showPanel(
          ctx,
          {
            cwd: ctx.cwd,
            projectRoot: projectRoot(ctx.cwd),
            bin: COZ,
            run: (a, timeout) => run(a, ctx.cwd, timeout),
            trust: (names) => {
              const trusted = trustState();
              return approve(loadServers(ctx.cwd).servers.filter((s) => s.scope === "project" && names.includes(s.name) && !trusted(s))).length;
            },
            onChanged: () => refreshServers(ctx.cwd),
          },
          servers,
        );
      }
      if (sub === "status") return notifyResult(ctx, await run(["ls"], ctx.cwd, 20_000));
      if (sub === "restart") {
        notifyResult(ctx, await run(["daemon", "restart"], ctx.cwd));
        return refreshServers(ctx.cwd);
      }
      if (sub === "login" || sub === "logout") {
        if (!name) return ctx.ui.notify(`usage: /coz ${sub} <server>`, "warning");
        if (sub === "login") ctx.ui.notify(`Signing in to ${name}: complete it in the browser…`, "info");
        notifyResult(ctx, await run(["auth", sub, name], ctx.cwd, 320_000));
        return refreshServers(ctx.cwd);
      }
      if (sub === "trust") {
        // Approved in-process after the user confirms in Pi's UI: no flag or env var the agent could set.
        const trusted = trustState();
        const pending = loadServers(ctx.cwd).servers.filter((s) => s.scope === "project" && !trusted(s));
        if (!pending.length) return ctx.ui.notify("no untrusted project MCP servers here", "info");
        const list = pending.map((s) => `${s.name}  ${s.display}  (${s.source})`).join("\n");
        const ok = await ctx.ui.confirm("Trust these project MCP servers? They can run commands on this machine.", list);
        if (!ok) return ctx.ui.notify("not trusted", "info");
        ctx.ui.notify(`trusted ${approve(pending).length} server(s)`, "info");
        return refreshServers(ctx.cwd);
      }
      ctx.ui.notify(`unknown subcommand "${sub}"`, "warning");
    },
  });
}
