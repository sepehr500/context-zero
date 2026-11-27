import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const sha = (s: string, len = 16): string => createHash("sha256").update(s).digest("hex").slice(0, len);

/** Stable JSON: object keys sorted, so equal values hash equally. */
export const stableJson = (v: unknown): string =>
  JSON.stringify(v, (_k, val) =>
    val && typeof val === "object" && !Array.isArray(val)
      ? Object.fromEntries(Object.entries(val).sort(([a], [b]) => a.localeCompare(b)))
      : val,
  );

/** Strip // and /* *\/ comments and trailing commas outside strings (JSONC → JSON). */
export const stripJsonc = (src: string): string => {
  let out = "";
  let i = 0;
  let inStr = false;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (inStr) {
      out += c;
      if (c === "\\") {
        out += n ?? "";
        i += 2;
        continue;
      }
      if (c === '"') inStr = false;
      i++;
    } else if (c === '"') {
      inStr = true;
      out += c;
      i++;
    } else if (c === "/" && n === "/") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "/" && n === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
    } else {
      out += c;
      i++;
    }
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
};

export const readJson = <T>(path: string): T | undefined => {
  try {
    return JSON.parse(stripJsonc(readFileSync(path, "utf8"))) as T;
  } catch {
    return undefined;
  }
};

/** Atomic write: temp file + rename, so concurrent readers never see partial JSON. */
export const writeFileAtomic = (path: string, data: string, mode = 0o644): void => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = join(dirname(path), `.${randomBytes(6).toString("hex")}.tmp`);
  writeFileSync(tmp, data, { mode });
  renameSync(tmp, path);
};

export const writeJson = (path: string, v: unknown, mode = 0o644): void =>
  writeFileAtomic(path, JSON.stringify(v, null, 1), mode);

export const firstSentence = (s: string | undefined, max: number): string => {
  const flat = (s ?? "").replace(/\s+/g, " ").trim();
  const m = flat.match(/^(.+?[.!?])(\s|$)/);
  const sentence = m && m[1].length >= 20 ? m[1] : flat;
  return clip(sentence, max);
};

export const clip = (s: string, max: number): string => (s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`);

/** POSIX shell quoting for echoing reproducible commands. */
export const shellQuote = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** Glob with * and ? → anchored, case-insensitive RegExp. */
export const globToRegExp = (g: string): RegExp =>
  new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i");

export const isGlob = (s: string): boolean => /[*?]/.test(s);

export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
