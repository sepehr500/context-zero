/** Error codes map 1:1 to process exit codes so shells can branch on them. */
export const EXIT = {
  OK: 0,
  TOOL_ERROR: 1, // the MCP tool ran and reported isError, or some --each items failed
  USAGE: 2, // bad arguments, unknown server/tool/skill
  AUTH: 3, // sign-in or project trust required
  CONNECT: 4, // daemon, transport, or timeout failure
} as const;

export type ErrorCode = "TOOL_ERROR" | "USAGE" | "NOT_FOUND" | "AUTH" | "UNTRUSTED" | "CONNECT" | "TIMEOUT" | "INTERNAL";

const exitFor: Record<ErrorCode, number> = {
  TOOL_ERROR: EXIT.TOOL_ERROR,
  USAGE: EXIT.USAGE,
  NOT_FOUND: EXIT.USAGE,
  AUTH: EXIT.AUTH,
  UNTRUSTED: EXIT.AUTH,
  CONNECT: EXIT.CONNECT,
  TIMEOUT: EXIT.CONNECT,
  INTERNAL: EXIT.CONNECT,
};

export class CozError extends Error {
  readonly code: ErrorCode;
  readonly hint?: string;
  constructor(code: ErrorCode, message: string, hint?: string) {
    super(message);
    this.code = code;
    this.hint = hint;
  }
  get exit(): number {
    return exitFor[this.code];
  }
}

export const cozError = (code: ErrorCode, message: string, hint?: string): CozError => new CozError(code, message, hint);

export const toWire = (e: unknown): { code: ErrorCode; message: string; hint?: string } =>
  e instanceof CozError
    ? { code: e.code, message: e.message, hint: e.hint }
    : { code: "INTERNAL", message: e instanceof Error ? e.message : String(e) };

export const fromWire = (w: { code: ErrorCode; message: string; hint?: string }): CozError => new CozError(w.code, w.message, w.hint);
