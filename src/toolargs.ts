/**
 * Tool arguments from the command line, read against the tool's JSON schema.
 *
 *   coz linear.get_issue LIN-1                      required params by position
 *   --state open  --state=open  --draft  --no-draft  repeated --tag a --tag b
 *   state=open  ids:=[1,2]  tags+=x  filter.state=open
 *   body=@notes.md  body=@-  params:=@p.json  body=@@sam   (@@ = literal "@")
 *
 * Then repair (the model's dialect, never the contract): parameter names match case- and
 * separator-insensitively, values are coerced to the declared type, and unknown names are
 * rejected with a suggestion instead of being sent to a server that would ignore them.
 */
import type { JsonSchema } from "./catalog.ts";
import { cozError } from "./errors.ts";
import { editDistance } from "./search.ts";

export type Io = { file: (path: string) => string; stdin: () => string };

const noIo: Io = {
  file: () => {
    throw cozError("USAGE", "@file is not available here");
  },
  stdin: () => {
    throw cozError("USAGE", "@- is not available here");
  },
};

// ---------- schema helpers ----------

export const schemaType = (s: JsonSchema | undefined): string | undefined => {
  if (!s) return undefined;
  if (Array.isArray(s.enum) && s.enum.length && s.enum.every((v) => typeof v === "string")) return "string";
  const t = Array.isArray(s.type) ? s.type.find((x) => x !== "null") : s.type;
  if (t) return t;
  if (s.properties) return "object";
  const alts = s.anyOf ?? s.oneOf;
  const types = alts?.map(schemaType).filter(Boolean) ?? [];
  return types.includes("string") ? "string" : types[0];
};

const norm = (k: string): string => k.toLowerCase().replace(/[-_\s]/g, "");

/** Exact property name, else the unique one equal after ignoring case and -/_ (order_by → orderBy). */
export const matchKey = (props: Record<string, JsonSchema> | undefined, key: string): string | undefined => {
  if (!props) return undefined;
  if (Object.hasOwn(props, key)) return key;
  const n = norm(key);
  const hits = Object.keys(props).filter((p) => norm(p) === n);
  return hits.length === 1 ? hits[0] : undefined;
};

const propAt = (schema: JsonSchema | undefined, path: string[]): JsonSchema | undefined =>
  path.reduce<JsonSchema | undefined>((s, k) => {
    const key = matchKey(s?.properties, k);
    return key ? s?.properties?.[key] : undefined;
  }, schema);

const allowsExtra = (s: JsonSchema): boolean =>
  s.additionalProperties === true ||
  (!!s.additionalProperties && typeof s.additionalProperties === "object" && Object.keys(s.additionalProperties).length > 0);

const closest = (key: string, names: string[]): string | undefined => {
  const n = norm(key);
  const scored = names.map((p) => ({ p, d: editDistance(n, norm(p), 3) })).filter((x) => x.d <= Math.max(1, Math.floor(n.length / 3)));
  return scored.sort((a, b) => a.d - b.d)[0]?.p;
};

// ---------- value coercion ----------

const LOOKS_JSON = /^(-?\d+(\.\d+)?([eE][+-]?\d+)?|true|false|null|\[[\s\S]*\]|\{[\s\S]*\})$/;

/** Every non-null type a schema admits, looking through anyOf/oneOf. */
const unionTypes = (s: JsonSchema | undefined): string[] => {
  if (!s) return [];
  const alts = s.anyOf ?? s.oneOf;
  if (alts) return [...new Set(alts.flatMap(unionTypes))];
  if (Array.isArray(s.enum) && s.enum.every((v) => typeof v === "string")) return ["string"];
  const t = Array.isArray(s.type) ? s.type : s.type ? [s.type] : s.properties ? ["object"] : [];
  return t.filter((x) => x !== "null");
};

const arrayBranch = (s: JsonSchema | undefined): JsonSchema | undefined =>
  (s?.anyOf ?? s?.oneOf)?.find((a) => unionTypes(a).includes("array")) ?? (unionTypes(s).includes("array") ? s : undefined);

/** A command-line string → the value the schema asks for; without a schema, only obvious JSON is parsed. */
export const coerce = (raw: string, schema: JsonSchema | undefined): unknown => {
  const types = unionTypes(schema);
  // Unions like `string | string[]` (common in Python servers: "a list, or the list as a JSON string"):
  // structured input wins. JSON-looking text is parsed; a bare value fills a list of scalars.
  if (types.includes("string") && types.length > 1) {
    const v = raw.trim();
    if ((v.startsWith("[") && types.includes("array")) || (v.startsWith("{") && types.includes("object"))) {
      try {
        return JSON.parse(v);
      } catch {
        return raw;
      }
    }
    const arr = arrayBranch(schema);
    const itemTypes = unionTypes(arr?.items);
    if (arr && (!itemTypes.length || itemTypes.every((x) => x !== "object" && x !== "array")))
      return v.split(",").map((x) => x.trim()).filter(Boolean).map((x) => coerce(x, arr.items));
    return raw;
  }
  const t = schemaType(schema);
  if (t === "string") return raw;
  if (t === "array" && !raw.trim().startsWith("[")) {
    return raw
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean)
      .map((x) => coerce(x, schema?.items));
  }
  if (t || LOOKS_JSON.test(raw.trim())) {
    try {
      return JSON.parse(raw);
    } catch {
      if (t && t !== "string") throw cozError("USAGE", `expected ${t}, got ${JSON.stringify(raw)}`);
    }
  }
  return raw;
};

/** `@path` / `@-` / `@@literal` indirection for one value. */
const deref = (val: string, io: Io): { text: string; fromFile: boolean } => {
  if (val.startsWith("@@")) return { text: val.slice(1), fromFile: false };
  if (val.startsWith("@") && val.length > 1) return { text: val === "@-" ? io.stdin() : io.file(val.slice(1)), fromFile: true };
  return { text: val, fromFile: false };
};

const valueOf = (op: string, val: string, prop: JsonSchema | undefined, io: Io, key: string): unknown => {
  const { text, fromFile } = deref(val, io);
  if (op === ":=") {
    try {
      return JSON.parse(text);
    } catch {
      throw cozError("USAGE", `${key}:= needs valid JSON${fromFile ? ` (in ${val})` : ""}`);
    }
  }
  // File contents for a string param are passed byte-for-byte; other types parse the trimmed text.
  if (fromFile && schemaType(prop) === "string") return text;
  return coerce(fromFile ? text.trim() : text, prop);
};

// ---------- building ----------

const setPath = (obj: Record<string, unknown>, path: string[], v: unknown, append: boolean): void => {
  const [head, ...rest] = path;
  if (!rest.length) {
    if (append) {
      const prev = obj[head];
      obj[head] = [...(Array.isArray(prev) ? prev : prev === undefined ? [] : [prev]), ...(Array.isArray(v) ? v : [v])];
    } else obj[head] = v;
    return;
  }
  const child = obj[head];
  const next = child && typeof child === "object" && !Array.isArray(child) ? (child as Record<string, unknown>) : {};
  obj[head] = next;
  setPath(next, rest, v, append);
};

const PAIR_RE = /^([A-Za-z_$][\w$-]*(?:\.[\w$-]+)*)(:=|\+=|=)([\s\S]*)$/;

export const isPair = (t: string): boolean => PAIR_RE.test(t);

/** `k=v`, `k:=json`, `k+=v` (append), dotted keys for nesting. Later pairs override `base`. */
export const buildArgs = (
  pairs: string[],
  schema: JsonSchema | undefined,
  base: Record<string, unknown> = {},
  io: Io = noIo,
): Record<string, unknown> => {
  const out: Record<string, unknown> = structuredClone(base);
  for (const p of pairs) {
    const m = p.match(PAIR_RE);
    if (!m) throw cozError("USAGE", `expected key=value, got ${JSON.stringify(p)}`, "use --key value, key=value, key:=<json>, key=@file");
    const [, key, op, val] = m;
    const path = key.split(".");
    const prop = propAt(schema, path);
    setPath(out, path, valueOf(op, val, prop, io, key), op === "+=");
  }
  return out;
};

const isBool = (s: JsonSchema | undefined): boolean => schemaType(s) === "boolean";

export type ParsedToolArgs = { pairs: string[]; positionals: string[]; stdinJson: boolean };

/** Turn raw tokens (after the tool id) into pairs + positionals, using the schema to read flags. */
export const tokensToPairs = (tokens: string[], schema: JsonSchema | undefined): ParsedToolArgs => {
  const pairs: string[] = [];
  const positionals: string[] = [];
  const seen = new Map<string, number>();
  let stdinJson = false;
  let literal = false;
  const flagPair = (name: string, value: string): string => {
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    return `${name}${n > 1 && schemaType(propAt(schema, name.split("."))) === "array" ? "+=" : "="}${value}`;
  };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (literal) {
      positionals.push(t);
      continue;
    }
    if (t === "--") {
      literal = true;
      continue;
    }
    if (t === "-") {
      stdinJson = true;
      continue;
    }
    if (t.startsWith("--") && t.length > 2) {
      const eq = t.indexOf("=");
      const name = eq > 0 ? t.slice(2, eq) : t.slice(2);
      const path = name.split(".");
      if (eq > 0) {
        pairs.push(flagPair(name, t.slice(eq + 1)));
        continue;
      }
      const prop = propAt(schema, path);
      if (!prop && name.startsWith("no-") && isBool(propAt(schema, name.slice(3).split(".")))) {
        pairs.push(`${name.slice(3)}=false`);
        continue;
      }
      if (isBool(prop)) {
        const next = tokens[i + 1];
        if (next === "true" || next === "false") pairs.push(`${name}=${tokens[++i]}`);
        else pairs.push(`${name}=true`);
        continue;
      }
      const v = tokens[i + 1];
      if (v === undefined) throw cozError("USAGE", `--${name} needs a value`);
      i++;
      pairs.push(flagPair(name, v));
      continue;
    }
    if (t.startsWith("-") && t.length > 1 && !/^-\d/.test(t)) throw cozError("USAGE", `unknown flag ${t}`, "tool parameters use --name value");
    if (isPair(t)) pairs.push(t);
    else positionals.push(t);
  }
  return { pairs, positionals, stdinJson };
};

/** Bare values fill required parameters, in schema order, that were not given by name. */
export const assignPositionals = (
  args: Record<string, unknown>,
  positionals: string[],
  schema: JsonSchema | undefined,
  io: Io = noIo,
): Record<string, unknown> => {
  if (!positionals.length) return args;
  if (!schema?.properties) throw cozError("USAGE", `unexpected argument ${JSON.stringify(positionals[0])}`, "pass parameters as --name value");
  const given = new Set(Object.keys(args).map((k) => matchKey(schema.properties, k) ?? k));
  const open = (schema.required ?? []).filter((k) => !given.has(k));
  if (positionals.length > open.length) {
    const extra = positionals[open.length];
    const hint = open.length || schema.required?.length ? `required params: ${(schema.required ?? []).join(", ")}` : "this tool has no required params; use --name value";
    throw cozError("USAGE", `unexpected argument ${JSON.stringify(extra)}`, hint);
  }
  const out = { ...args };
  positionals.forEach((v, i) => {
    out[open[i]] = valueOf("=", v, schema.properties?.[open[i]], io, open[i]);
  });
  return out;
};

// ---------- repair ----------

/** Coerce an already-parsed value (e.g. from JSON input) toward its schema, when the mapping is unambiguous. */
export const repairValue = (v: unknown, s: JsonSchema | undefined, path: string, loose: boolean): unknown => {
  const t = schemaType(s);
  if (v === null || v === undefined || !t) return v;
  if (t === "array") {
    let arr: unknown[];
    if (Array.isArray(v)) arr = v;
    else if (typeof v === "string" && v.trim().startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(v);
        arr = Array.isArray(parsed) ? parsed : [v];
      } catch {
        arr = [v];
      }
    } else if (typeof v === "string" && v.includes(",") && schemaType(s?.items) !== "object") arr = v.split(",").map((x) => x.trim()).filter(Boolean);
    else arr = [v];
    return arr.map((x, i) => repairValue(x, s?.items, `${path}[${i}]`, loose));
  }
  if ((t === "number" || t === "integer") && typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim())) return Number(v);
  if (t === "boolean" && typeof v === "string" && /^(true|false)$/i.test(v)) return v.toLowerCase() === "true";
  if (t === "string" && (typeof v === "number" || typeof v === "boolean")) return String(v);
  if (t === "object") {
    let obj = v;
    if (typeof v === "string" && v.trim().startsWith("{")) {
      try {
        obj = JSON.parse(v);
      } catch {
        return v;
      }
    }
    return obj && typeof obj === "object" && !Array.isArray(obj) && s?.properties ? repairArgs(obj as Record<string, unknown>, s, loose, `${path}.`) : obj;
  }
  return v;
};

export const repairArgs = (args: Record<string, unknown>, schema: JsonSchema | undefined, loose = false, prefix = ""): Record<string, unknown> => {
  const props = schema?.properties;
  if (!schema || !props) return args;
  const out: Record<string, unknown> = {};
  const unknown: string[] = [];
  for (const [k, v] of Object.entries(args)) {
    const key = matchKey(props, k);
    if (!key) {
      if (loose || allowsExtra(schema)) out[k] = v;
      else unknown.push(k);
      continue;
    }
    out[key] = repairValue(v, props[key], `${prefix}${key}`, loose);
  }
  if (unknown.length) {
    const names = Object.keys(props);
    const k = unknown[0];
    const guess = closest(k, names);
    const list = names.slice(0, 12).join(", ") + (names.length > 12 ? ", …" : "");
    throw cozError(
      "USAGE",
      `unknown parameter "${prefix}${k}"${unknown.length > 1 ? ` (+${unknown.length - 1} more)` : ""}`,
      `${guess ? `did you mean ${prefix}${guess}? ` : ""}params: ${list} · --loose sends it anyway`,
    );
  }
  return out;
};

export const parseJsonObject = (src: string, what: string): Record<string, unknown> => {
  let v: unknown;
  try {
    v = JSON.parse(src);
  } catch {
    throw cozError("USAGE", `${what}: invalid JSON`);
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw cozError("USAGE", `${what}: expected a JSON object`);
  return v as Record<string, unknown>;
};
