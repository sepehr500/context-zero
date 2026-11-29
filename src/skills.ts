import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { parse as parseYaml } from "yaml";
import { claudeDir, ompAgentDir, projectDirs } from "./config.ts";
import { CONFIG_DIR, HOME } from "./paths.ts";
import { readJson } from "./util.ts";

export type Skill = {
  name: string;
  description: string;
  file: string;
  dir: string;
  root: string;
  /** Short origin label such as "~/.claude/skills" or "project:.agents/skills". */
  source: string;
  /** Pi discovers this root itself, so the Pi extension must not re-add it. */
  native: boolean;
  /** disable-model-invocation: reachable by name, excluded from search. */
  hidden: boolean;
  headings: string[];
};

type Root = { dir: string; native: boolean; label: string };
type CozConfig = { skills?: { exclude?: string[]; roots?: string[] } };

const tilde = (p: string): string => (p.startsWith(HOME) ? `~${p.slice(HOME.length)}` : p);

/** Skill roots in precedence order: the first skill with a given name wins. */
export const skillRoots = (cwd: string, env: Record<string, string | undefined> = process.env): Root[] => {
  const nearestFirst = projectDirs(cwd).reverse();
  const agentDir = env.PI_CODING_AGENT_DIR || join(HOME, ".pi/agent");
  const extra = readJson<CozConfig>(join(CONFIG_DIR, "config.json"))?.skills?.roots ?? [];
  const project = (subs: string[], native: boolean): Root[] =>
    nearestFirst.flatMap((d) => subs.map((s) => ({ dir: join(d, s), native, label: `project:${s}` })));
  const global = (dirs: string[], native: boolean): Root[] => dirs.map((dir) => ({ dir, native, label: tilde(dir) }));
  const all = [
    ...project([".agents/skills", ".pi/skills"], true),
    ...project([".claude/skills", ".codex/skills", ".omp/skills"], false),
    ...global([join(agentDir, "skills"), join(HOME, ".agents/skills")], true),
    ...global([join(claudeDir(env), "skills"), join(HOME, ".codex/skills"), join(ompAgentDir(env), "skills"), ...extra], false),
  ];
  const seen = new Set<string>();
  return all.filter((r) => {
    if (!existsSync(r.dir)) return false;
    const real = realpathSync(r.dir);
    if (seen.has(real)) return false;
    seen.add(real);
    return true;
  });
};

const SKIP = new Set(["node_modules", ".git", "dist", "build"]);

/** SKILL.md files under a root. A directory holding SKILL.md is a skill; its subdirectories are its assets. */
export const findSkillFiles = (root: string, depth = 4): string[] => {
  const skillFile = join(root, "SKILL.md");
  if (existsSync(skillFile)) return [skillFile];
  if (depth === 0) return [];
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return [];
  }
  return entries
    .filter((e) => !SKIP.has(e) && !e.startsWith("."))
    .map((e) => join(root, e))
    .filter((p) => {
      try {
        return statSync(p).isDirectory();
      } catch {
        return false;
      }
    })
    .flatMap((p) => findSkillFiles(p, depth - 1));
};

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

export const parseSkillFile = (src: string): { meta: Record<string, unknown>; body: string } => {
  const m = src.match(FRONTMATTER_RE);
  if (!m) return { meta: {}, body: src };
  try {
    const meta = parseYaml(m[1]);
    return { meta: meta && typeof meta === "object" ? (meta as Record<string, unknown>) : {}, body: src.slice(m[0].length) };
  } catch {
    return { meta: {}, body: src.slice(m[0].length) };
  }
};

const headingsOf = (body: string): string[] =>
  body
    .split("\n")
    .map((l) => l.match(/^#{1,3}\s+(.+?)\s*#*$/)?.[1])
    .filter((h): h is string => !!h)
    .slice(0, 40);

const loadSkill = (file: string, root: Root): Skill | undefined => {
  let src: string;
  try {
    src = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  const { meta, body } = parseSkillFile(src);
  const description = typeof meta.description === "string" ? meta.description.trim() : "";
  if (!description) return undefined;
  const dir = dirname(file);
  return {
    name: typeof meta.name === "string" && meta.name ? meta.name : basename(dir),
    description,
    file,
    dir,
    root: root.dir,
    source: root.label,
    native: root.native,
    hidden: meta["disable-model-invocation"] === true,
    headings: headingsOf(body),
  };
};

/** All skills visible from cwd, deduplicated by name (first root wins), minus configured exclusions. */
export const discoverSkills = (cwd: string, env: Record<string, string | undefined> = process.env): Skill[] => {
  const exclude = new Set(readJson<CozConfig>(join(CONFIG_DIR, "config.json"))?.skills?.exclude ?? []);
  const seen = new Set<string>();
  return skillRoots(cwd, env)
    .flatMap((root) => findSkillFiles(root.dir).map((f) => loadSkill(f, root)))
    .filter((s): s is Skill => !!s && !exclude.has(s.name))
    .filter((s) => (seen.has(s.name) ? false : (seen.add(s.name), true)));
};

/** Files bundled with a skill, relative to its directory (bounded walk). */
export const skillFiles = (dir: string, limit = 200): string[] => {
  const out: string[] = [];
  const walk = (d: string, depth: number): void => {
    if (out.length >= limit || depth > 4) return;
    let entries: string[];
    try {
      entries = readdirSync(d).sort();
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= limit) return;
      if (SKIP.has(e) || e.startsWith(".")) continue;
      const p = join(d, e);
      try {
        if (statSync(p).isDirectory()) walk(p, depth + 1);
        else out.push(relative(dir, p));
      } catch {
        // unreadable entries are skipped
      }
    }
  };
  walk(dir, 0);
  return out;
};
