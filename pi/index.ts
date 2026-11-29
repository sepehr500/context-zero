/**
 * coz for Pi — replaces in-process MCP (and the skills list) with one CLI the model drives through bash.
 *
 * What reaches the model: one short system-prompt section. No MCP tool declarations, no skill list.
 *   - before_agent_start: drop <available_skills>, add the <coz> section (structured edit, so prompt caching holds).
 *   - resources_discover: register skills Pi doesn't find natively (~/.claude, ~/.codex, …) so /skill:name works.
 *   - tool_result (bash): context guard — oversized output from top-level `coz` commands is trimmed to head/tail
 *     with the full text saved to a file. Codemode's nested bash calls are left whole; the script filters them.
 *   - tool_call (bash): confirm `coz call` (or implicit `coz server.tool`) of tools that declare destructiveHint.
 *   - agent_start + before_provider_request: warn once if another extension dropped the <coz> section.
 *   - /coz: status, login, logout, trust, restart.
 */
import { existsSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadServers, projectRoot } from "../src/config.ts";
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
} from "../src/harness.ts";
import { approve, trustState } from "../src/trust.ts";
import { showPanel } from "./panel.ts";

const BIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../bin");
const BUNDLED_COZ = join(BIN_DIR, "coz");
const COZ = process.env.COZ_BIN || (existsSync(BUNDLED_COZ) ? BUNDLED_COZ : "coz");
const CONFIRM = (process.env.COZ_CONFIRM ?? "destructive") !== "off";

const ensureBundledBinOnPath = (): void => {
  if (!process.env.COZ_BIN && existsSync(BUNDLED_COZ)) prependPath(process.env, BIN_DIR, delimiter);
};

type SkillRow = { name: string; dir: string; native: boolean };

export default function coz(pi: ExtensionAPI) {
  ensureBundledBinOnPath();
  let servers: ServerRow[] = [];

  const run = (args: string[], cwd: string, timeout = 15_000) => pi.exec(COZ, args, { cwd, timeout });

  const refreshServers = async (cwd: string): Promise<void> => {
    const r = await run(["ls", "--offline", "--ndjson", "--all"], cwd, 5_000).catch(() => undefined);
    if (r?.code === 0) servers = parseNdjson<ServerRow>(r.stdout);
  };

  pi.on("session_start", async (_e, ctx) => {
    drops.reset();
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
    o.sections.coz = cozSection(servers, { images: "attached", codemode: true });
  });

  // ---- is the <coz> section still there once every extension has had its say? ----
  // agent_start: after the whole before_agent_start chain, ctx.getSystemPrompt() is the prompt the run
  // uses, so a forced/returned systemPrompt that dropped the section shows here. before_provider_request:
  // the serialized request, for payload rewrites getSystemPrompt() can't see.
  const drops = dropWatch(
    "in before_agent_start, add to event.systemPromptOptions.sections or append to event.systemPrompt; returning a fresh systemPrompt or setting forceSystemPrompt replaces everything",
  );
  const warnIn = (ctx: ExtensionContext) => (m: string) => (ctx.hasUI ? ctx.ui.notify(m, "warning") : process.stderr.write(`${m}\n`));
  pi.on("agent_start", async (_e, ctx) => drops.prompt(ctx.getSystemPrompt(), warnIn(ctx)));
  pi.on("before_provider_request", (event, ctx) => {
    drops.payload(event.payload, warnIn(ctx));
    return undefined;
  });
  pi.on("after_provider_response", (_e, ctx) => {
    drops.responded(warnIn(ctx));
  });

  // ---- context guard + image attachment ----
  pi.on("tool_result", async (event) => {
    if (event.toolName !== "bash" || event.parentToolCallId) return; // nested (codemode): script filters
    const command = String((event.input as { command?: string })?.command ?? "");
    if (!runsCoz(command)) return;
    const text = event.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    const images = imageBlocks(text);
    if (!needsGuard(text) && !images.length) return;
    const details = event.details as { fullOutputPath?: string } | undefined;
    const guarded = needsGuard(text) ? guard(text, details?.fullOutputPath ?? saveFull(text)) : text;
    return { content: [{ type: "text" as const, text: guarded }, ...images] };
  });

  // ---- destructive-call confirmation ----
  const isDestructive = destructiveCheck((id, cwd) => run(["info", id, "--json", "--offline"], cwd, 5_000));

  pi.on("tool_call", async (event, ctx) => {
    if (!CONFIRM || event.toolName !== "bash" || !ctx.hasUI) return;
    const command = String((event.input as { command?: string })?.command ?? "");
    const ids = cozCallIds(command);
    if (!ids.length) return;
    const flagged = flaggedCalls(await Promise.all(ids.map(async (id) => ({ id, destructive: await isDestructive(id, ctx.cwd) }))));
    if (!flagged.length) return;
    const ok = await ctx.ui.confirm(`Allow MCP call: ${flagged.join(", ")}?`, clipCommand(command));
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
