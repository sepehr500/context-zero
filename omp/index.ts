/// <reference path="./omp-host.d.ts" />
/**
 * coz for oh-my-pi (omp) — the same job as the Pi extension in ../pi, on omp's extension API.
 *
 * omp loads Pi packages (`pi.extensions`) but differs where it matters here, so this entry point exists:
 *   - It can't import `@earendil-works/pi-tui` (omp refuses to load such a module), so the Pi `/coz` panel
 *     is replaced by a menu built from omp's own select/confirm dialogs.
 *   - `before_agent_start` gets the system prompt as an array of blocks (no `systemPromptOptions`). The
 *     skills list is turned off through omp's `skillful` setting (a runtime override, nothing written to
 *     disk), and the <coz> section is appended as one block.
 *   - omp never fires `resources_discover`, and discovers ~/.claude, ~/.codex and ~/.agents skills itself,
 *     so there is nothing to register: `/skill:name` keeps working.
 *
 * Shared with Pi (src/harness.ts): the prompt section, context guard, image attachment, the
 * destructive-call confirmation, and the warning when another extension drops the <coz> section.
 */
import { existsSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadServers } from "../src/config.ts";
import {
  clipCommand,
  cozCallIds,
  cozSection,
  destructiveCheck,
  dropWatch,
  flaggedCalls,
  guard,
  imageBlocks,
  needsGuard,
  parseNdjson,
  prependPath,
  runsCoz,
  saveFull,
  type ServerRow,
  wrapSection,
} from "../src/harness.ts";
import { approve, trustState } from "../src/trust.ts";

// ---------- the slice of omp's ExtensionAPI this file uses (@oh-my-pi/pi-coding-agent, v19) ----------

type Exec = { stdout: string; stderr: string; code: number };
type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
type UI = {
  select(title: string, options: string[]): Promise<string | undefined>;
  confirm(title: string, message: string): Promise<boolean>;
  notify(message: string, type?: "info" | "warning" | "error"): void;
};
export type OmpContext = {
  cwd: string;
  hasUI: boolean;
  mode: "tui" | "rpc" | "json" | "print";
  ui: UI;
  /** The effective system prompt (after before_agent_start overrides). */
  getSystemPrompt?(): string[];
};
type ToolEvent = { toolName: string; parentToolCallId?: string; input: Record<string, unknown> };
type Settings = unknown;
type ToolInfo = { name: string; mcpServerName?: string };

export type OmpAPI = {
  on(event: "session_start", h: (e: unknown, ctx: OmpContext) => unknown): void;
  on(event: "before_agent_start", h: (e: { systemPrompt: string[]; reason?: string }, ctx: OmpContext) => unknown): void;
  on(event: "tool_result", h: (e: ToolEvent & { content: Content[]; details?: unknown; isError: boolean }, ctx: OmpContext) => unknown): void;
  on(event: "tool_call", h: (e: ToolEvent, ctx: OmpContext) => unknown): void;
  on(event: "agent_start", h: (e: unknown, ctx: OmpContext) => unknown): void;
  on(event: "before_provider_request", h: (e: { payload: unknown }, ctx: OmpContext) => unknown): void;
  on(event: "after_provider_response", h: (e: unknown, ctx: OmpContext) => unknown): void;
  exec(command: string, args: string[], options?: { cwd?: string; timeout?: number }): Promise<Exec>;
  registerCommand(
    name: string,
    def: {
      description?: string;
      getArgumentCompletions?: (prefix: string) => { value: string; label: string }[] | null;
      handler: (args: string, ctx: OmpContext) => Promise<void>;
    },
  ): void;
  getAllTools?(): ToolInfo[];
  /** Package exports; `settings` is the session settings scope for registry handles. */
  pi?: { settings?: Settings };
};

// ---------- setup ----------

const BIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../bin");
const BUNDLED_COZ = join(BIN_DIR, "coz");
const COZ = process.env.COZ_BIN || (existsSync(BUNDLED_COZ) ? BUNDLED_COZ : "coz");
const CONFIRM = (process.env.COZ_CONFIRM ?? "destructive") !== "off";

/** Menu label → `coz <verb> <server> [--project]`. */
const TOGGLES: Record<string, string[]> = {
  "Enable everywhere": ["enable"],
  "Enable in this project": ["enable", "--project"],
  "Disable everywhere": ["disable"],
  "Disable in this project": ["disable", "--project"],
};

/** omp's skills block in the system prompt template (system-prompt.md, "# Skills & Rules"). */
const SKILLS_BLOCK = /Matching skill → MUST read skill:\/\/<name> first\.\n<skills>\n[\s\S]*?<\/skills>\n?/;

/** Drop omp's skill catalog from the prompt blocks (fallback when the `skillful` override isn't available). */
export const stripSkills = (blocks: string[]): string[] => blocks.map((b) => b.replace(SKILLS_BLOCK, ""));

/** Append the coz section unless an earlier pass of the same chain already did. */
export const withSection = (blocks: string[], section: string): string[] =>
  blocks.includes(section) ? blocks : [...stripSkills(blocks), section];

/** MCP tools omp loaded itself for servers coz already serves: the double-loading `coz setup omp` turns off. */
export const duplicateMcpServers = (tools: ToolInfo[], served: Set<string>): string[] =>
  [...new Set(tools.flatMap((t) => (t.mcpServerName && served.has(t.mcpServerName) ? [t.mcpServerName] : [])))].sort();

/**
 * Turn off omp's skills list for this process through its settings registry, deferring to an explicit
 * user setting. Uses a deep import omp documents for extensions; any failure leaves the regex fallback.
 */
const hideSkillCatalog = async (pi: OmpAPI): Promise<void> => {
  const scope = pi.pi?.settings;
  if (!scope) return;
  try {
    // A literal specifier: omp rewrites it onto the host's bundled copy (it has no node_modules entry).
    const { lookup } = await import("@oh-my-pi/pi-coding-agent/config/registry");
    const skillful = lookup("skillful");
    if (skillful && !skillful.isConfigured(scope)) skillful.override(scope, false);
  } catch {
    // not omp, or the registry moved: before_agent_start strips the block instead
  }
};

export default async function coz(pi: OmpAPI): Promise<void> {
  if (!process.env.COZ_BIN && existsSync(BUNDLED_COZ)) prependPath(process.env, BIN_DIR, delimiter);
  await hideSkillCatalog(pi);
  let servers: ServerRow[] = [];
  let warnedDuplicates = false;

  const run = (args: string[], cwd: string, timeout = 15_000) => pi.exec(COZ, args, { cwd, timeout });

  const refreshServers = async (cwd: string): Promise<void> => {
    const r = await run(["ls", "--offline", "--ndjson", "--all"], cwd, 5_000).catch(() => undefined);
    if (r?.code === 0) servers = parseNdjson<ServerRow>(r.stdout);
  };

  pi.on("session_start", async (_e, ctx) => {
    drops.reset();
    await refreshServers(ctx.cwd);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (!warnedDuplicates && ctx.hasUI && pi.getAllTools) {
      const dup = duplicateMcpServers(pi.getAllTools(), new Set(servers.filter((s) => s.enabled !== false).map((s) => s.name)));
      if (dup.length) {
        warnedDuplicates = true;
        ctx.ui.notify(`omp is also loading MCP servers that coz serves (${dup.join(", ")}). Run \`coz setup omp\` to stop the double loading.`, "warning");
      }
    }
    return { systemPrompt: withSection(event.systemPrompt, wrapSection(cozSection(servers, { images: "attached" }))) };
  });

  // ---- is the <coz> section still there once every extension has had its say? ----
  // omp applies the final before_agent_start override to the agent before the loop starts, so
  // ctx.getSystemPrompt() at agent_start is what the run sends; before_provider_request shows payload rewrites.
  const drops = dropWatch(
    "in before_agent_start, return a systemPrompt that keeps the blocks of event.systemPrompt; an extension loaded after coz that returns fresh blocks replaces coz's",
  );
  const warnIn = (ctx: OmpContext) => (m: string) => (ctx.hasUI ? ctx.ui.notify(m, "warning") : process.stderr.write(`${m}\n`));
  pi.on("agent_start", async (_e, ctx) => {
    if (ctx.getSystemPrompt) drops.prompt(ctx.getSystemPrompt(), warnIn(ctx));
  });
  pi.on("before_provider_request", async (event, ctx) => {
    drops.payload(event.payload, warnIn(ctx));
    return undefined;
  });
  pi.on("after_provider_response", (_e, ctx) => {
    drops.responded(warnIn(ctx));
  });

  // ---- context guard + image attachment ----
  pi.on("tool_result", async (event) => {
    if (event.toolName !== "bash" || event.parentToolCallId) return; // nested (eval): the script filters
    const command = String(event.input?.command ?? "");
    if (!runsCoz(command)) return;
    const text = event.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    const images = imageBlocks(text);
    if (!needsGuard(text) && !images.length) return;
    const guarded = needsGuard(text) ? guard(text, saveFull(text)) : text;
    return { content: [{ type: "text" as const, text: guarded }, ...images] };
  });

  // ---- destructive-call confirmation ----
  const isDestructive = destructiveCheck((id, cwd) => run(["info", id, "--json", "--offline"], cwd, 5_000));

  pi.on("tool_call", async (event, ctx) => {
    if (!CONFIRM || event.toolName !== "bash" || !ctx.hasUI) return;
    const command = String(event.input?.command ?? "");
    const ids = cozCallIds(command);
    if (!ids.length) return;
    const flagged = flaggedCalls(await Promise.all(ids.map(async (id) => ({ id, destructive: await isDestructive(id, ctx.cwd) }))));
    if (!flagged.length) return;
    const ok = await ctx.ui.confirm(`Allow MCP call: ${flagged.join(", ")}?`, clipCommand(command));
    if (!ok) return { block: true, reason: `user declined destructive call to ${flagged.join(", ")}` };
  });

  // ---- /coz ----
  const notifyResult = (ctx: OmpContext, r: Exec) =>
    ctx.ui.notify([r.stdout.trim(), r.stderr.trim()].filter(Boolean).join("\n") || `exit ${r.code}`, r.code === 0 ? "info" : "warning");

  const trustPending = async (ctx: OmpContext, names?: string[]): Promise<void> => {
    // Approved in-process after the user confirms in omp's UI: no flag or env var the agent could set.
    const trusted = trustState();
    const pending = loadServers(ctx.cwd).servers.filter((s) => s.scope === "project" && !trusted(s) && (!names || names.includes(s.name)));
    if (!pending.length) return ctx.ui.notify("no untrusted project MCP servers here", "info");
    const list = pending.map((s) => `${s.name}  ${s.display}  (${s.source})`).join("\n");
    const ok = await ctx.ui.confirm("Trust these project MCP servers? They can run commands on this machine.", list);
    if (!ok) return ctx.ui.notify("not trusted", "info");
    ctx.ui.notify(`trusted ${approve(pending).length} server(s)`, "info");
    await refreshServers(ctx.cwd);
  };

  /** The Pi panel's jobs as two select dialogs: pick a server, then an action. */
  const menu = async (ctx: OmpContext): Promise<void> => {
    const r = await run(["ls", "--ndjson", "--all"], ctx.cwd, 60_000).catch(() => undefined);
    if (r?.code === 0) servers = parseNdjson<ServerRow>(r.stdout);
    if (!servers.length) return ctx.ui.notify("coz: no MCP servers configured (see `coz ls`)", "info");
    const label = (s: ServerRow) => `${s.name}  ·  ${s.status}${s.status === "ok" ? ` · ${s.tools} tools` : ""}  ·  ${s.scope}`;
    const picked = await ctx.ui.select("Context Zero: MCP servers", servers.map(label));
    const s = servers.find((x) => label(x) === picked);
    if (!s) return;
    const actions = [
      ...(s.status === "untrusted" ? ["Trust"] : []),
      ...(s.auth === "signed-out" || s.status === "auth" ? ["Sign in"] : s.auth === "signed-in" ? ["Sign out"] : []),
      ...(s.status === "ok" ? ["Show tools"] : []),
      ...(s.status !== "untrusted" && s.status !== "disabled" ? ["Reconnect"] : []),
      ...(s.enabled === false ? ["Enable everywhere", "Enable in this project"] : ["Disable everywhere", "Disable in this project"]),
    ];
    const action = await ctx.ui.select(`${s.name}: ${s.display ?? s.kind}`, actions);
    if (!action) return;
    if (action === "Trust") return trustPending(ctx, [s.name]);
    if (action === "Show tools") return notifyResult(ctx, await run(["ls", s.name, "--limit", "100"], ctx.cwd, 30_000));
    if (action === "Reconnect") notifyResult(ctx, await run(["refresh", s.name], ctx.cwd, 60_000));
    else if (action === "Sign in") {
      ctx.ui.notify(`Signing in to ${s.name}: complete it in the browser…`, "info");
      notifyResult(ctx, await run(["auth", "login", s.name], ctx.cwd, 320_000));
    } else if (action === "Sign out") notifyResult(ctx, await run(["auth", "logout", s.name], ctx.cwd));
    else if (TOGGLES[action]) notifyResult(ctx, await run([...TOGGLES[action].slice(0, 1), s.name, ...TOGGLES[action].slice(1)], ctx.cwd));
    await refreshServers(ctx.cwd);
  };

  pi.registerCommand("coz", {
    description: "Context Zero: manage MCP servers (sign in, trust, reconnect, tools) · or: status | login <server> | logout <server> | trust | restart",
    getArgumentCompletions: (prefix: string) => {
      const [sub, arg] = prefix.split(/\s+/);
      if (arg !== undefined && (sub === "login" || sub === "logout"))
        return servers.filter((s) => s.name.startsWith(arg)).map((s) => ({ value: `${sub} ${s.name}`, label: s.name }));
      const subs = ["menu", "status", "login", "logout", "trust", "restart"].filter((s) => s.startsWith(sub ?? ""));
      return subs.length ? subs.map((s) => ({ value: s, label: s })) : null;
    },
    handler: async (args, ctx) => {
      const [sub = ctx.mode === "tui" ? "menu" : "status", name] = args.trim().split(/\s+/).filter(Boolean);
      if (sub === "menu" || sub === "panel") return menu(ctx);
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
      if (sub === "trust") return trustPending(ctx);
      ctx.ui.notify(`unknown subcommand "${sub}"`, "warning");
    },
  });
}
