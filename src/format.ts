import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonSchema, ToolInfo } from "./catalog.ts";
import { cozError } from "./errors.ts";
import { ensurePrivateDir, OUT_DIR } from "./paths.ts";
import type { Doc } from "./search.ts";
import { schemaType } from "./toolargs.ts";
import { clip, firstSentence, sha } from "./util.ts";

// ---------- pagination ----------

export type Page<T> = { items: T[]; offset: number; next?: number; total: number };

/** Slice by count, then stop early once rendered rows would exceed the byte budget (always ≥ 1 row). */
export const paginate = <T>(all: T[], offset: number, limit: number, maxBytes: number, render: (t: T) => string): Page<T> => {
  const items: T[] = [];
  let bytes = 0;
  for (let i = offset; i < all.length && items.length < limit; i++) {
    const size = Buffer.byteLength(render(all[i])) + 1;
    if (items.length > 0 && bytes + size > maxBytes) break;
    items.push(all[i]);
    bytes += size;
  }
  const end = offset + items.length;
  return { items, offset, next: end < all.length ? end : undefined, total: all.length };
};

type CursorBody = { o: number; q: string; v: string };

export const encodeCursor = (offset: number, queryKey: string, version: string): string =>
  Buffer.from(JSON.stringify({ o: offset, q: sha(queryKey, 8), v: version } satisfies CursorBody)).toString("base64url");

export const decodeCursor = (cursor: string, queryKey: string, version: string): number => {
  let body: CursorBody;
  try {
    body = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as CursorBody;
  } catch {
    throw cozError("USAGE", "invalid --cursor");
  }
  if (body.q !== sha(queryKey, 8)) throw cozError("USAGE", "--cursor belongs to a different query", "re-run without --cursor");
  if (body.v !== version) throw cozError("USAGE", "results changed since this cursor was issued", "re-run without --cursor");
  return body.o;
};

// ---------- rows ----------

export const flagOf = (d: Pick<Doc, "kind" | "annotations">): string => {
  if (d.kind === "skill") return "skill";
  const a = d.annotations;
  if (a?.readOnlyHint) return "ro";
  if (a?.destructiveHint) return "rw!";
  return "rw";
};

const pad = (s: string, n: number): string => (s.length >= n ? s : s + " ".repeat(n - s.length));

/** Width for the id column on one page, capped so a single long id doesn't widen every row. */
export const idWidth = (ids: string[]): number => Math.min(36, Math.max(0, ...ids.map((s) => s.length)));

export const docRow = (d: Doc, width: number, descMax = 100): string =>
  `${pad(d.id, width)}  ${pad(flagOf(d), 5)} ${firstSentence(d.description, descMax)}`;

export const docJson = (d: Doc): Record<string, unknown> => ({
  id: d.id,
  kind: d.kind,
  ...(d.server ? { server: d.server } : {}),
  name: d.name,
  flag: flagOf(d),
  summary: firstSentence(d.description, 200),
});

// ---------- schema signatures ----------

const typeOf = (s: JsonSchema | undefined, depth = 0): string => {
  if (!s || typeof s !== "object") return "any";
  if (s.const !== undefined) return JSON.stringify(s.const);
  if (Array.isArray(s.enum)) {
    const vals = s.enum.slice(0, 6).map((v) => JSON.stringify(v));
    return vals.join("|") + (s.enum.length > 6 ? "|…" : "");
  }
  const alts = s.anyOf ?? s.oneOf;
  if (alts) return [...new Set(alts.map((a) => typeOf(a, depth)))].filter((t) => t !== "null").join("|") || "null";
  if (s.$ref) return "object";
  const t = Array.isArray(s.type) ? s.type.filter((x) => x !== "null")[0] : s.type;
  if (t === "array") return `${typeOf(s.items, depth + 1)}[]`;
  if (t === "object" || (!t && s.properties)) {
    const keys = Object.keys(s.properties ?? {});
    if (!keys.length || depth > 0) return "object";
    const req = new Set(s.required ?? []);
    const shown = keys.slice(0, 5).map((k) => `${k}${req.has(k) ? "" : "?"}`);
    return `{${shown.join(", ")}${keys.length > 5 ? ", …" : ""}}`;
  }
  return t ?? "any";
};

const PAGINATION_PARAMS = /^(cursor|next_?token|page_?token|after|start_?cursor|offset|page|starting_?after)$/i;
const LIMIT_PARAMS = /^(limit|max_?items|max_?results|first|per_?page|page_?size|count|top)$/i;

export const paramLines = (schema: JsonSchema | undefined, descMax = 80): string[] => {
  const props = schema?.properties ?? {};
  const req = new Set(schema?.required ?? []);
  const entries = Object.entries(props).sort(([a], [b]) => Number(req.has(b)) - Number(req.has(a)));
  return entries.map(([name, s]) => {
    const def = s?.default !== undefined ? ` = ${clip(JSON.stringify(s.default), 30)}` : "";
    const desc = s?.description ? ` — ${firstSentence(s.description, descMax)}` : "";
    return `  ${name}${req.has(name) ? "" : "?"}: ${typeOf(s)}${def}${desc}`;
  });
};

export const paginationHint = (schema: JsonSchema | undefined): string | undefined => {
  const names = Object.keys(schema?.properties ?? {});
  const cursor = names.filter((n) => PAGINATION_PARAMS.test(n));
  const limit = names.filter((n) => LIMIT_PARAMS.test(n));
  if (!cursor.length && !limit.length) return undefined;
  return `paginated via ${[...limit, ...cursor].join(", ")} — request small pages`;
};

export const toolInfoText = (server: string, t: ToolInfo, opts: { full?: boolean; descMax?: number } = {}): string => {
  const desc = (t.description ?? "").trim();
  const max = opts.full ? Infinity : (opts.descMax ?? 1200);
  const descText = desc.length > max ? `${desc.slice(0, max)}… (+${desc.length - max} chars: --full)` : desc;
  const a = t.annotations ?? {};
  const hints = [
    a.readOnlyHint ? "read-only" : "writes",
    a.destructiveHint ? "destructive" : undefined,
    a.idempotentHint ? "idempotent" : undefined,
    a.openWorldHint === false ? "closed-world" : undefined,
  ].filter(Boolean);
  const props = t.inputSchema?.properties ?? {};
  const req = (t.inputSchema?.required ?? []).filter((k) => props[k]);
  const optional = Object.keys(props).filter((k) => !req.includes(k));
  const flag = (k: string): string => (schemaType(props[k]) === "boolean" ? `[--${k}]` : `[--${k} <${schemaType(props[k]) ?? "value"}>]`);
  const usage = [`coz ${server}.${t.name}`, ...req.map((k) => `<${k}>`), ...optional.slice(0, 4).map(flag), ...(optional.length > 4 ? ["[…]"] : [])].join(" ");
  const out = t.outputSchema ? `returns: ${typeOf(t.outputSchema)}` : undefined;
  const params = paramLines(t.inputSchema);
  return [
    `${server}.${t.name}  [${hints.join(", ")}]`,
    descText,
    "",
    params.length ? "params:" : "params: none",
    ...params,
    ...(out ? [out] : []),
    ...(paginationHint(t.inputSchema) ? [paginationHint(t.inputSchema)!] : []),
    `usage: ${usage}`,
    ...(req.length || optional.length ? ["values: --name v or name=v · name=@path sends a file's contents · name=@- sends stdin"] : []),
  ].join("\n");
};

// ---------- call results ----------

type ContentBlock = {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  uri?: string;
  name?: string;
  resource?: { uri: string; text?: string; blob?: string; mimeType?: string };
};

export type CallResult = { content?: ContentBlock[]; structuredContent?: unknown; isError?: boolean; [k: string]: unknown };

const EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "audio/wav": "wav",
  "audio/mpeg": "mp3",
  "application/pdf": "pdf",
};

export const saveBlob = (b64: string, mimeType: string | undefined): string => {
  const path = join(ensurePrivateDir(OUT_DIR), `${sha(b64, 12)}.${EXT[mimeType ?? ""] ?? "bin"}`);
  writeFileSync(path, Buffer.from(b64, "base64"), { mode: 0o600 });
  return path;
};

/** Re-emit JSON text compactly: identical data, far fewer tokens than pretty-printed server output. */
export const compactJsonText = (s: string): string => {
  const t = s.trim();
  if (!(t.startsWith("{") || t.startsWith("["))) return s;
  try {
    return JSON.stringify(JSON.parse(t));
  } catch {
    return s;
  }
};

export const blockText = (b: ContentBlock, opts: { compact: boolean }): string => {
  switch (b.type) {
    case "text":
      return opts.compact ? compactJsonText(b.text ?? "") : (b.text ?? "");
    case "image":
    case "audio":
      return `[${b.type}: ${saveBlob(b.data ?? "", b.mimeType)}]`;
    case "resource_link":
      return `[resource: ${b.uri}${b.name ? ` (${b.name})` : ""}]`;
    case "resource": {
      const r = b.resource;
      if (!r) return "";
      if (r.text !== undefined) return opts.compact ? compactJsonText(r.text) : r.text;
      return `[resource: ${r.uri} → ${saveBlob(r.blob ?? "", r.mimeType)}]`;
    }
    default:
      return JSON.stringify(b);
  }
};

export type OutputMode = "auto" | "text" | "raw";

/** Turn an MCP CallToolResult into stdout text according to the output mode. */
export const renderCallResult = (r: CallResult, mode: OutputMode, pretty: boolean): string => {
  if (mode === "raw") return JSON.stringify(r, null, pretty ? 2 : undefined);
  if (mode === "auto" && r.structuredContent !== undefined && !r.isError)
    return JSON.stringify(r.structuredContent, null, pretty ? 2 : undefined);
  return (r.content ?? []).map((b) => blockText(b, { compact: mode === "auto" && !pretty })).join("\n");
};

/** One JSON value per call for --each output. */
export const callResultValue = (r: CallResult): unknown => {
  if (r.structuredContent !== undefined) return r.structuredContent;
  const texts = (r.content ?? []).map((b) => blockText(b, { compact: true }));
  const joined = texts.join("\n");
  try {
    return JSON.parse(joined);
  } catch {
    return joined;
  }
};
