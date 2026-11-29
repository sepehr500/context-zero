/**
 * Claude Code hooks (`coz hook claude <event>`), run by the plugin in ../claude.
 *
 * Each handler takes the hook's JSON input and returns the JSON to print (or undefined: print nothing,
 * which leaves Claude Code's normal behavior alone). They run in-process against coz's cached catalogs,
 * never connecting to a server, so a hook costs one short-lived node process.
 *
 *   SessionStart  → the <coz> section as additionalContext
 *   PreToolUse    → "ask" before a Bash command calls a destructive coz tool
 *   PostToolUse   → context guard for oversized coz output (above COZ_GUARD_BYTES, below the size Claude Code
 *                   itself persists to a file), and a pointer to images coz saved
 */
import { readCatalog } from "./catalog.ts";
import { loadServers, type ServerDef } from "./config.ts";
import { clipCommand, cozCallIds, cozSection, flaggedCalls, guard, imageFiles, needsGuard, runsCoz, saveFull, type ServerRow, wrapSection } from "./harness.ts";
import { trustState } from "./trust.ts";

type Env = Record<string, string | undefined>;

export type HookInput = {
  hook_event_name?: string;
  cwd?: string;
  source?: string;
  tool_name?: string;
  tool_input?: { command?: string };
  tool_response?: { stdout?: string; stderr?: string; interrupted?: boolean; isImage?: boolean; [k: string]: unknown } | string;
};

export type HookOutput = { hookSpecificOutput: Record<string, unknown> };

const statusOf = (s: ServerDef, trusted: (s: ServerDef) => boolean): Pick<ServerRow, "name" | "status"> => {
  if (!s.enabled) return { name: s.name, status: "disabled" };
  if (!trusted(s)) return { name: s.name, status: "untrusted" };
  return { name: s.name, status: readCatalog(s.id)?.status ?? "unknown" };
};

/** Servers and their cached status, as `coz ls --offline` reports them. */
export const serverStatuses = (cwd: string, env: Env = process.env): Pick<ServerRow, "name" | "status">[] => {
  const trusted = trustState();
  return loadServers(cwd, env).servers.map((s) => statusOf(s, trusted));
};

export const sessionStart = (input: HookInput, env: Env = process.env): HookOutput => ({
  hookSpecificOutput: {
    hookEventName: "SessionStart",
    additionalContext: wrapSection(cozSection(serverStatuses(input.cwd ?? process.cwd(), env), { images: { tool: "the Read tool" } })),
  },
});

/**
 * Does `server.tool` declare destructiveHint? Mirrors what `coz call` would do: a call that will fail
 * anyway (unknown, disabled, or untrusted server; tool missing from a cached list) is not flagged;
 * a tool coz has no cached list for is "unknown".
 */
export const destructiveHint = (id: string, servers: ServerDef[], trusted: (s: ServerDef) => boolean): boolean | undefined => {
  const lower = id.toLowerCase();
  const server = [...servers].sort((a, b) => b.name.length - a.name.length).find((s) => lower.startsWith(`${s.name.toLowerCase()}.`));
  if (!server || !server.enabled || !trusted(server)) return false;
  const name = id.slice(server.name.length + 1);
  const cat = readCatalog(server.id);
  if (!cat?.tools.length) return undefined;
  const tool = cat.tools.find((t) => t.name === name) ?? cat.tools.find((t) => t.name.toLowerCase() === name.toLowerCase());
  return tool ? tool.annotations?.destructiveHint === true : false;
};

export const preToolUse = (input: HookInput, env: Env = process.env): HookOutput | undefined => {
  if ((env.COZ_CONFIRM ?? "destructive") === "off" || input.tool_name !== "Bash") return undefined;
  const command = String(input.tool_input?.command ?? "");
  const ids = cozCallIds(command);
  if (!ids.length) return undefined;
  const { servers } = loadServers(input.cwd ?? process.cwd(), env);
  const trusted = trustState();
  const flagged = flaggedCalls(ids.map((id) => ({ id, destructive: destructiveHint(id, servers, trusted) })));
  if (!flagged.length) return undefined;
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "ask",
      permissionDecisionReason: `coz: ${flagged.join(", ")} may change or delete data (destructiveHint). Command: ${clipCommand(command, 200)}`,
    },
  };
};

export const postToolUse = (input: HookInput): HookOutput | undefined => {
  if (input.tool_name !== "Bash") return undefined;
  const command = String(input.tool_input?.command ?? "");
  const response = input.tool_response;
  if (!runsCoz(command) || !response || typeof response !== "object" || typeof response.stdout !== "string") return undefined;
  const stdout = response.stdout;
  const images = imageFiles(stdout);
  // Claude Code already moved a very large output to a file and shows the model a short preview: leave that alone.
  const oversized = needsGuard(stdout) && !response.persistedOutputPath;
  if (!oversized && !images.length) return undefined;
  const note = images.length
    ? `coz saved ${images.length} image(s): ${images.map((i) => i.path).join(", ")}. Open one with the Read tool to see it.`
    : undefined;
  return {
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      ...(oversized ? { updatedToolOutput: { ...response, stdout: guard(stdout, saveFull(stdout)) } } : {}),
      ...(note ? { additionalContext: note } : {}),
    },
  };
};

export const claudeHooks: Record<string, (input: HookInput, env?: Env) => HookOutput | undefined> = {
  "session-start": sessionStart,
  "pre-tool-use": preToolUse,
  "post-tool-use": postToolUse,
};
