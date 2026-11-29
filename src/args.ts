import { cozError } from "./errors.ts";

export type Opts = {
  json: boolean;
  ndjson: boolean;
  all: boolean;
  full: boolean;
  schema: boolean;
  raw: boolean;
  text: boolean;
  each: boolean;
  force: boolean;
  help: boolean;
  revoke: boolean;
  offline: boolean;
  loose: boolean;
  project: boolean;
  dryRun: boolean;
  undo: boolean;
  noInstall: boolean;
  limit?: number;
  offset?: number;
  cursor?: string;
  maxBytes?: number;
  cwd?: string;
  args?: string;
  parallel?: number;
  timeout?: number;
  kind?: string;
  server?: string;
  regex?: string;
  lines?: number;
  claudeConfigDir?: string;
};

const BOOL: Record<string, keyof Opts> = {
  "--json": "json",
  "--ndjson": "ndjson",
  "--all": "all",
  "--full": "full",
  "--schema": "schema",
  "--raw": "raw",
  "--text": "text",
  "--each": "each",
  "--force": "force",
  "--help": "help",
  "-h": "help",
  "--revoke": "revoke",
  "--offline": "offline",
  "--loose": "loose",
  "--project": "project",
  "--dry-run": "dryRun",
  "--undo": "undo",
  "--no-install": "noInstall",
};

const VALUE: Record<string, [keyof Opts, "int" | "str"]> = {
  "--limit": ["limit", "int"],
  "-n": ["limit", "int"],
  "--offset": ["offset", "int"],
  "--cursor": ["cursor", "str"],
  "--max-bytes": ["maxBytes", "int"],
  "-C": ["cwd", "str"],
  "--cwd": ["cwd", "str"],
  "--args": ["args", "str"],
  "-P": ["parallel", "int"],
  "--parallel": ["parallel", "int"],
  "--timeout": ["timeout", "int"],
  "--kind": ["kind", "str"],
  "--server": ["server", "str"],
  "--regex": ["regex", "str"],
  "--lines": ["lines", "int"],
  "--claude-config-dir": ["claudeConfigDir", "str"],
};

export type Parsed = { positional: string[]; opts: Opts; consumed: { name: string; value?: string }[] };

/** In `coz call`, only these are coz's own flags; every other --flag belongs to the tool. */
const CALL_FLAGS = new Set(["--raw", "--text", "--each", "--help", "-h", "--loose", "--args", "-P", "--parallel", "--timeout", "-C", "--cwd"]);

export type ParseMode = "default" | "search" | "call";

/**
 * Flags may appear anywhere; `--` ends flag parsing; `k=v` and `-` stay positional.
 * search: `-word` is query syntax. call: unknown flags (and everything after `--`) pass through
 * to the tool-argument parser, which knows the tool's schema.
 */
export const parseArgv = (argv: string[], mode: ParseMode = "default"): Parsed => {
  const opts: Opts = {
    json: false,
    ndjson: false,
    all: false,
    full: false,
    schema: false,
    raw: false,
    text: false,
    each: false,
    force: false,
    help: false,
    revoke: false,
    offline: false,
    loose: false,
    project: false,
    dryRun: false,
    undo: false,
    noInstall: false,
  };
  const positional: string[] = [];
  const consumed: Parsed["consumed"] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      positional.push(...(mode === "call" ? argv.slice(i) : argv.slice(i + 1)));
      break;
    }
    const [flag, inline] = a.startsWith("--") && a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined];
    const ours = mode !== "call" || CALL_FLAGS.has(flag);
    if (ours && BOOL[flag]) {
      (opts as Record<string, unknown>)[BOOL[flag]] = true;
      consumed.push({ name: flag });
      continue;
    }
    const spec = ours ? VALUE[flag] : undefined;
    if (spec) {
      const v = inline ?? argv[++i];
      if (v === undefined) throw cozError("USAGE", `${flag} needs a value`);
      consumed.push({ name: flag, value: v });
      const val = spec[1] === "int" ? Number.parseInt(v, 10) : v;
      if (spec[1] === "int" && Number.isNaN(val)) throw cozError("USAGE", `${flag} expects a number`);
      (opts as Record<string, unknown>)[spec[0]] = val;
      continue;
    }
    const flagLike = a.startsWith("-") && a !== "-" && !a.includes("=") && !/^-\d/.test(a);
    const passes = mode === "call" || (mode === "search" && !a.startsWith("--"));
    if (flagLike && !passes) throw cozError("USAGE", `unknown flag ${a}`, "coz help");
    positional.push(a);
  }
  return { positional, opts, consumed };
};
