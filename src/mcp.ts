import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { ServerDef } from "./config.ts";
import { CozError, cozError } from "./errors.ts";
import { makeProvider, usesOAuth } from "./oauth.ts";
import { errMsg } from "./util.ts";

export const CLIENT_INFO = { name: "coz", version: "0.1.0" };

export type Connected = { client: Client; transport: Transport; stderrTail: () => string };

export const makeTransport = (
  def: ServerDef,
  baseEnv: Record<string, string>,
  authProvider?: OAuthClientProvider,
): { transport: Transport; stderrTail: () => string } => {
  if (def.kind === "stdio") {
    const lines: string[] = [];
    const transport = new StdioClientTransport({
      command: def.command!,
      args: def.args,
      env: { ...baseEnv, ...def.env },
      cwd: def.cwd,
      stderr: "pipe",
    });
    transport.stderr?.on("data", (chunk: Buffer) => {
      lines.push(...chunk.toString("utf8").split("\n").filter(Boolean));
      if (lines.length > 40) lines.splice(0, lines.length - 40);
    });
    return { transport, stderrTail: () => lines.slice(-8).join("\n") };
  }
  const transport = new StreamableHTTPClientTransport(new URL(def.url!), {
    requestInit: { headers: def.headers },
    ...(authProvider ? { authProvider } : {}),
  });
  return { transport, stderrTail: () => "" };
};

const isAuthError = (e: unknown): boolean =>
  e instanceof UnauthorizedError ||
  // Non-interactive providers cannot register clients; the SDK reports that as this error.
  /\b401\b|unauthori[sz]ed|invalid_token|must be saveable for dynamic registration/i.test(errMsg(e));

/** Map transport/SDK failures onto coz error codes with an actionable hint. */
export const classify = (def: ServerDef, e: unknown, stderr = ""): CozError => {
  if (e instanceof CozError) return e;
  if (isAuthError(e)) return cozError("AUTH", `${def.name}: sign-in required`, `coz auth login ${def.name}`);
  const msg = errMsg(e);
  // A JSON-RPC error response means the server is up and answered: not a connection problem.
  if (e instanceof McpError) {
    if (e.code === ErrorCode.ConnectionClosed) return cozError("CONNECT", `${def.name}: ${msg}`, "coz daemon log");
    if (e.code === ErrorCode.RequestTimeout) return cozError("TIMEOUT", `${def.name}: ${msg}`);
    if (e.code === ErrorCode.InvalidParams || e.code === ErrorCode.MethodNotFound || e.code === ErrorCode.InvalidRequest)
      return cozError("USAGE", `${def.name}: ${msg}`, "check arguments with coz info");
    return cozError("TOOL_ERROR", `${def.name}: ${msg}`);
  }
  if (/timed? ?out/i.test(msg)) return cozError("TIMEOUT", `${def.name}: ${msg}`);
  const tail = stderr ? `\n${stderr}` : "";
  return cozError("CONNECT", `${def.name}: ${msg}${tail}`, `coz daemon log`);
};

const withTimeout = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(cozError("TIMEOUT", `${what} timed out after ${Math.round(ms / 1000)}s`)), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });

export const connectServer = async (def: ServerDef, baseEnv: Record<string, string>): Promise<Connected> => {
  const provider = usesOAuth(def) ? makeProvider(def, { interactive: false }) : undefined;
  const { transport, stderrTail } = makeTransport(def, baseEnv, provider);
  const client = new Client(CLIENT_INFO, { capabilities: {} });
  try {
    await withTimeout(client.connect(transport), def.timeoutMs, `${def.name}: connect`);
    return { client, transport, stderrTail };
  } catch (e) {
    await client.close().catch(() => {});
    throw classify(def, e, stderrTail());
  }
};
