import { readdirSync, statSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ErrorCode } from "./errors.ts";
import { sha } from "./util.ts";

export type Request = { id: number; method: string; params: unknown };
export type Response =
  | { id: number; result: unknown }
  | { id: number; error: { code: ErrorCode; message: string; hint?: string } }
  | { id: number; progress: string };

const SELF_FILE = fileURLToPath(import.meta.url);
const SELF_EXT = extname(SELF_FILE);
export const SRC_DIR = dirname(SELF_FILE);
export const DAEMON_ENTRY = join(SRC_DIR, `daemon${SELF_EXT}`);

/** Code version: changes whenever a source file changes, so a stale daemon is replaced automatically. */
export const codeVersion = (): string =>
  sha(
    readdirSync(SRC_DIR)
      .filter((f) => f.endsWith(SELF_EXT))
      .sort()
      .map((f) => {
        const s = statSync(join(SRC_DIR, f));
        return `${f}:${s.size}:${s.mtimeMs}`;
      })
      .join("|"),
    12,
  );

/** Split a stream into newline-delimited messages. StringDecoder keeps multi-byte chars split across chunks intact. */
export const lineReader = (onLine: (line: string) => void): ((chunk: Buffer) => void) => {
  let buf = "";
  const decoder = new StringDecoder("utf8");
  return (chunk) => {
    buf += decoder.write(chunk);
    let nl = buf.indexOf("\n");
    while (nl >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line.trim()) onLine(line);
      nl = buf.indexOf("\n");
    }
  };
};
