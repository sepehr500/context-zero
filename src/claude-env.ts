/**
 * Which Claude Code config directory `coz setup claude` acts on.
 *
 * Claude Code keeps settings.json in $CLAUDE_CONFIG_DIR (default ~/.claude) and its state file in
 * $CLAUDE_CONFIG_DIR/.claude.json (default ~/.claude.json). The plugin install (run through the `claude`
 * on PATH) and the denylist (written by coz) must land in the same directory. Two things can split them:
 *
 *   - a `claude` on PATH that is a wrapper script setting CLAUDE_CONFIG_DIR itself (account switchers do
 *     this). coz reads the wrapper, and the scripts it execs (literal paths, up to 3 levels), but never
 *     runs it to find out; when one sets CLAUDE_CONFIG_DIR and the user hasn't said which directory to
 *     use, setup refuses.
 *   - anything else that relocates Claude's files. After installing, setup asks Claude where the plugin
 *     went (`claude plugin list --json` → installPath) and rolls the install back on a mismatch.
 *
 * The safe choice is refusing, not adopting the wrapper's directory: a wrapper may pick a different
 * directory per account or per run, so the denylist could end up in a place Claude later stops reading.
 */
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { claudeDir } from "./config.ts";
import { HOME } from "./paths.ts";

type Env = Record<string, string | undefined>;

/** First executable named `bin` on PATH. */
export const resolveOnPath = (bin: string, env: Env): string | undefined => {
  for (const d of (env.PATH ?? "").split(delimiter)) {
    if (!d) continue;
    const p = join(d, bin);
    try {
      if (statSync(p).isFile() && (statSync(p).mode & 0o111) !== 0) return p;
    } catch {
      // not here
    }
  }
  return undefined;
};

/** The start of a file if it's a text script (`#!`), else undefined. Reads at most 64 KB. */
const readScript = (path: string): string | undefined => {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(65_536);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const text = buf.subarray(0, n);
    if (text.subarray(0, 2).toString() !== "#!" || text.includes(0)) return undefined;
    return text.toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};

/** Commands a script hands over to with `exec` (literal names or paths only; `exec "$var"` can't be followed). */
export const execTargets = (script: string): string[] =>
  script
    .split(/[\n;&|]/)
    .map((part) => part.trim().split(/\s+/))
    .flatMap((words) => {
      const at = words.indexOf("exec");
      if (at < 0) return [];
      const rest = words.slice(at + 1);
      const skip = (i: number): number => (rest[i] === "-a" ? skip(i + 2) : rest[i]?.startsWith("-") ? skip(i + 1) : i);
      const t = rest[skip(0)]?.replace(/^["']|["']$/g, "");
      return t && !t.startsWith("$") ? [t] : [];
    });

/** Assigns CLAUDE_CONFIG_DIR (`X=`, `export X`, or names it as a string for indirect export, as account switchers do); reading it doesn't count. */
const SETS_CONFIG_DIR = /\bCLAUDE_CONFIG_DIR\s*=|\bexport\s+CLAUDE_CONFIG_DIR\b|["']CLAUDE_CONFIG_DIR["']|\benv\b[^\n]*\bCLAUDE_CONFIG_DIR=/;

export type Wrapper = { path: string; setBy: string };

/**
 * Is the `claude` on PATH a script that sets CLAUDE_CONFIG_DIR, directly or through a script it execs
 * (up to 3 levels)? Returns the script on PATH and the one that mentions the variable.
 */
export const detectClaudeWrapper = (env: Env): Wrapper | undefined => {
  const start = resolveOnPath("claude", env);
  if (!start) return undefined;
  const seen = new Set<string>();
  const visit = (path: string, depth: number): string | undefined => {
    if (depth > 3 || seen.has(path)) return undefined;
    seen.add(path);
    const text = readScript(path);
    if (!text) return undefined;
    if (SETS_CONFIG_DIR.test(text)) return path;
    for (const t of execTargets(text)) {
      const target = t.startsWith("~/") ? join(HOME, t.slice(2)) : isAbsolute(t) ? t : t.includes("/") ? resolve(path, "..", t) : resolveOnPath(t, env);
      const hit = target && existsSync(target) ? visit(target, depth + 1) : undefined;
      if (hit) return hit;
    }
    return undefined;
  };
  const setBy = visit(start, 0);
  return setBy ? { path: start, setBy } : undefined;
};

export type ClaudeTarget = {
  /** Environment for planning and for running `claude`: CLAUDE_CONFIG_DIR set, or removed for the default. */
  env: Env;
  /** Claude Code's config directory everything is written to. */
  dir: string;
  /** Why setup must stop before changing anything. */
  refuse?: string;
};

const defaultDir = (): string => join(HOME, ".claude");

/**
 * The directory to act on: `--claude-config-dir` > $CLAUDE_CONFIG_DIR > ~/.claude. A wrapper that sets
 * CLAUDE_CONFIG_DIR is only accepted with an explicit choice (flag or env var), and the install is
 * still verified afterwards. `--claude-config-dir ~/.claude` means Claude's default layout
 * (CLAUDE_CONFIG_DIR unset, state in ~/.claude.json).
 */
export const claudeTarget = (env: Env, flagDir?: string): ClaudeTarget => {
  const chosen = flagDir ? resolve(flagDir.startsWith("~/") ? join(HOME, flagDir.slice(2)) : flagDir) : env.CLAUDE_CONFIG_DIR;
  const { CLAUDE_CONFIG_DIR: _drop, ...rest } = env;
  const target: Env = chosen && resolve(chosen) !== defaultDir() ? { ...rest, CLAUDE_CONFIG_DIR: resolve(chosen) } : rest;
  const dir = claudeDir(target);
  const wrapper = detectClaudeWrapper(env);
  if (wrapper && !chosen)
    return {
      env: target,
      dir,
      refuse: [
        `The claude on PATH (${wrapper.path}) is a wrapper that sets CLAUDE_CONFIG_DIR (in ${wrapper.setBy}),`,
        `so Claude Code may read a different config directory than ${dir}. Nothing was changed.`,
        "Find the directory Claude Code really uses (in a Claude session: ! echo ${CLAUDE_CONFIG_DIR:-~/.claude}), then rerun:",
        "  coz setup claude --claude-config-dir <that directory>",
        "setup passes it to the wrapper, writes the denylist there, and checks where Claude installed the plugin.",
      ].join("\n"),
    };
  return { env: target, dir };
};

/**
 * Claude Code's config dir as Claude itself reports it: the part of a user-scope plugin's installPath
 * before /plugins/cache/. Undefined when no installed plugin says, or CLAUDE_CODE_PLUGIN_CACHE_DIR moved
 * the cache elsewhere.
 */
export const installedConfigDir = (list: unknown, pluginId: string, env: Env): string | undefined => {
  if (env.CLAUDE_CODE_PLUGIN_CACHE_DIR || !Array.isArray(list)) return undefined;
  const p = list.find((x) => x && typeof x === "object" && (x as { id?: string }).id === pluginId) as { installPath?: string } | undefined;
  const m = p?.installPath?.match(/^(.*)\/plugins\/cache\//);
  return m ? resolve(m[1]) : undefined;
};
