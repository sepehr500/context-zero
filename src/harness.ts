/**
 * What every agent-harness integration of coz shares (Pi, omp, Claude Code): the short prompt section,
 * recognizing coz commands inside a bash command line, the context guard, and image markers.
 *
 * Pure functions plus two small file helpers, with no harness imports, so the Pi and omp extensions and
 * the Claude Code hooks (`coz hook claude …`) all use the same logic.
 */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { extname, join, sep } from "node:path";
import { ensurePrivateDir, OUT_DIR } from "./paths.ts";

/** One row of `coz ls --ndjson`. */
export type ServerRow = {
  name: string;
  status: string; // ok | auth | error | untrusted | disabled | unknown
  tools: number;
  kind: "stdio" | "http";
  scope: "global" | "local" | "project";
  source: string;
  display?: string;
  description?: string;
  auth?: "signed-in" | "signed-out" | "none";
  enabled?: boolean;
  enabledBy?: "config" | "global" | "project";
  error?: string;
};

export const parseNdjson = <T>(s: string): T[] =>
  s
    .split("\n")
    .filter((l) => l.trim())
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as T];
      } catch {
        return [];
      }
    });

// ---------- recognizing coz in a command line ----------

/** `coz` appearing as a command word (start, after a pipe/;/&&/subshell), not inside another word. */
export const COZ_CMD = /(^|[\s|;&(`]|\$\()coz\s/;
/** `coz call server.tool` and the implicit form `coz server.tool` (only tool ids contain a dot). */
const COZ_CALL = /(?:^|[\s|;&(`]|\$\()coz\s+(?:call\s+)?['"]?([A-Za-z0-9_-]+\.[^\s'"|;&)]+)/g;

export const runsCoz = (command: string): boolean => COZ_CMD.test(command);

/** Tool ids a bash command line calls through coz, in order, without duplicates. */
export const cozCallIds = (command: string): string[] => [...new Set([...command.matchAll(COZ_CALL)].map((m) => m[1]))];

/** true = declares destructiveHint, false = doesn't, undefined = couldn't tell. */
export type Verdict = { id: string; destructive: boolean | undefined };

/** The calls that need a person's OK: destructive ones, and ones whose hints are unknown. */
export const flaggedCalls = (verdicts: Verdict[]): string[] =>
  verdicts.filter((v) => v.destructive !== false).map((v) => (v.destructive ? v.id : `${v.id} (hints unknown)`));

type Exec = { code: number; stdout: string };

/**
 * Cached destructive-hint lookup through `coz info <id> --json --offline` (no connecting), for harnesses
 * that run coz as a child process. Exit 2 (unknown tool, usage error) counts as "not destructive": the
 * call itself fails the same way.
 */
export const destructiveCheck = (info: (id: string, cwd: string) => Promise<Exec | undefined>) => {
  const cache = new Map<string, boolean>();
  return async (id: string, cwd: string): Promise<boolean | undefined> => {
    if (cache.has(id)) return cache.get(id);
    const r = await info(id, cwd).catch(() => undefined);
    if (r?.code === 2) return false;
    if (r?.code !== 0) return undefined;
    let d: boolean | undefined;
    try {
      d = JSON.parse(r.stdout)?.annotations?.destructiveHint === true;
    } catch {
      d = undefined;
    }
    if (d !== undefined) cache.set(id, d);
    return d;
  };
};

export const clipCommand = (command: string, max = 400): string => (command.length > max ? `${command.slice(0, max)}…` : command);

// ---------- prompt section ----------

export type SectionOptions = {
  /** How the model gets to see images coz saved: attached by the harness, or opened with a file-reading tool. */
  images: "attached" | { tool: string };
  /** Pi's codemode extension: nested bash calls from scripts. */
  codemode?: boolean;
};

const serverLabel = (s: Pick<ServerRow, "name" | "status">): string => (s.status === "ok" || s.status === "unknown" ? s.name : `${s.name} (${s.status})`);

/** The few lines that replace MCP tool declarations and the skills list in the system prompt. */
export const cozSection = (servers: Pick<ServerRow, "name" | "status">[], opts: SectionOptions): string => {
  const names = servers.map(serverLabel);
  const images = opts.images === "attached" ? "Images in results are attached for you to see." : `Images in results are saved as files: open the printed path with ${opts.images.tool} to see one.`;
  return [
    `coz is the gateway to MCP servers${names.length ? ` (${names.join(", ")})` : ""} and to skills. It is a Unix CLI: run it with bash.`,
    "- Before saying a capability is missing, run `coz search <what you need>`. It ranks tools and skills together, a page at a time; the stderr footer prints the exact next-page command. `coz ls` lists servers.",
    `- Inspect, then call: \`coz <server.tool> --help\`, then \`coz <server.tool> <required…> --param value\` (also \`param=value\`, \`param:=<json>\`, \`param=@file\` for file contents, \`param=@-\` for stdin, \`--each\` maps NDJSON lines). stdout is pure data, so chain with jq, xargs, or pipes. ${images}`,
    "- A `skill:<name>` hit is a set of instructions: load it with `coz skill show <name>` and follow it.",
    "- Keep output small: use the tool's own limit/filter params and `| jq`. Calls can be slow or billed per request: to process a result in several steps, save it once (`coz … > /tmp/r.json`) and iterate on the file instead of calling again. Exit 3 means sign-in or trust is needed: relay the printed hint to the user.",
    ...(opts.codemode ? ["- In codemode, call it through tools.bash; `coz call` prints only data on success, so `JSON.parse(r.output)` works."] : []),
  ].join("\n");
};

// ---------- context guard ----------

export const GUARD_BYTES = Number(process.env.COZ_GUARD_BYTES ?? 10_000);

export const needsGuard = (text: string, limit = GUARD_BYTES): boolean => Buffer.byteLength(text) > limit;

/** Head and tail of an oversized output, plus where the full text is. */
export const guard = (text: string, path: string, limit = GUARD_BYTES): string => {
  const head = text.slice(0, Math.floor(limit * 0.6));
  const tail = text.slice(-Math.floor(limit * 0.2));
  const omitted = text.length - head.length - tail.length;
  return `${head}\n…[coz guard: ${omitted} chars omitted; full output: ${path}. Narrow it with the tool's limit/filter params, pipe through jq/head, or read the file with offset/limit]…\n${tail}`;
};

/** Save a full output in coz's private output dir (content-addressed) and return its path. */
export const saveFull = (text: string): string => {
  const path = join(ensurePrivateDir(OUT_DIR), `bash-${createHash("sha256").update(text).digest("hex").slice(0, 12)}.txt`);
  writeFileSync(path, text, { mode: 0o600 });
  return path;
};

// ---------- images ----------

const IMAGE_MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
const IMAGE_RE = /\[image: ([^\]\n]+)\]/g;
const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export type ImageFile = { path: string; mimeType: string };

/** `[image: <path>]` markers coz printed, limited to real image files inside coz's private output dir. */
export const imageFiles = (text: string, outDir = OUT_DIR): ImageFile[] => {
  let root: string;
  try {
    root = realpathSync(outDir) + sep;
  } catch {
    return [];
  }
  const paths = [...new Set([...text.matchAll(IMAGE_RE)].map((m) => m[1].trim()))].slice(0, MAX_IMAGES);
  return paths.flatMap((p) => {
    try {
      const real = realpathSync(p);
      const mimeType = IMAGE_MIME[extname(real).toLowerCase()];
      if (!real.startsWith(root) || !mimeType || statSync(real).size > MAX_IMAGE_BYTES) return [];
      return [{ path: real, mimeType }];
    } catch {
      return [];
    }
  });
};

/** Image blocks in the shape Pi and omp tool results use. */
export const imageBlocks = (text: string): { type: "image"; data: string; mimeType: string }[] =>
  imageFiles(text).map((f) => ({ type: "image" as const, data: readFileSync(f.path).toString("base64"), mimeType: f.mimeType }));

// ---------- bundled binary ----------

/** Put a directory first on PATH (case-insensitive key, as on Windows), once. */
export const prependPath = (env: NodeJS.ProcessEnv, dir: string, delimiter: string): void => {
  const key = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  const entries = (env[key] ?? "").split(delimiter).filter(Boolean);
  if (!entries.includes(dir)) env[key] = [dir, ...entries].join(delimiter);
};
