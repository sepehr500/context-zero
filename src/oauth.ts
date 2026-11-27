import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { ServerDef } from "./config.ts";
import { cozError } from "./errors.ts";
import { AUTH_DIR } from "./paths.ts";
import { readJson, sha, writeJson } from "./util.ts";

type Store = {
  name: string;
  serverUrl: string;
  redirectUrl?: string;
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens & { savedAt?: number };
  codeVerifier?: string;
  discoveryState?: unknown;
};

export const DEFAULT_CALLBACK_PORT = 33418;

const storePath = (def: ServerDef): string => join(AUTH_DIR, `${sha(`${def.name}\n${def.url}`)}.json`);

const load = (def: ServerDef): Store => readJson<Store>(storePath(def)) ?? { name: def.name, serverUrl: def.url ?? "" };
const save = (def: ServerDef, patch: Partial<Store>): void => writeJson(storePath(def), { ...load(def), ...patch }, 0o600);

export const hasCredentials = (def: ServerDef): boolean => !!load(def).tokens;

export const logout = (def: ServerDef): boolean => {
  const p = storePath(def);
  if (!existsSync(p)) return false;
  rmSync(p);
  return true;
};

/** HTTP servers authenticate with OAuth unless the config disables it or supplies its own Authorization header. */
export const usesOAuth = (def: ServerDef): boolean =>
  def.kind === "http" && def.oauth !== false && !Object.keys(def.headers).some((h) => h.toLowerCase() === "authorization");

type ProviderOpts = { interactive: boolean; state?: string; onRedirect?: (url: URL) => void };

export const makeProvider = (def: ServerDef, opts: ProviderOpts): OAuthClientProvider => {
  const cfg = def.oauth || {};
  const redirectUrl = `http://127.0.0.1:${cfg.callbackPort ?? DEFAULT_CALLBACK_PORT}/callback`;
  const metadata: OAuthClientMetadata = {
    client_name: cfg.clientName ?? "Context Zero",
    redirect_uris: [redirectUrl],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: cfg.clientSecret ? "client_secret_post" : "none",
    ...(cfg.scope ? { scope: cfg.scope } : {}),
  };
  return {
    get redirectUrl() {
      return redirectUrl;
    },
    get clientMetadata() {
      return metadata;
    },
    state: () => opts.state ?? randomBytes(16).toString("hex"),
    clientInformation: () => {
      if (cfg.clientId) return { client_id: cfg.clientId, ...(cfg.clientSecret ? { client_secret: cfg.clientSecret } : {}) };
      const s = load(def);
      // A client registered for another redirect URI cannot complete our flow; re-register.
      return s.redirectUrl === redirectUrl ? s.clientInformation : undefined;
    },
    // Only an interactive sign-in may register a client; background connects must not create
    // registrations at the authorization server on every retry.
    ...(opts.interactive ? { saveClientInformation: (clientInformation: OAuthClientInformationMixed) => save(def, { clientInformation, redirectUrl }) } : {}),
    tokens: () => load(def).tokens,
    saveTokens: (tokens) => save(def, { tokens: { ...tokens, savedAt: Date.now() } }),
    redirectToAuthorization: (url) => {
      if (opts.interactive) opts.onRedirect?.(url);
      // Non-interactive: the transport raises UnauthorizedError, which callers report as AUTH.
    },
    // The verifier belongs to an in-progress interactive sign-in; a background attempt must not overwrite it.
    saveCodeVerifier: (codeVerifier) => (opts.interactive ? save(def, { codeVerifier }) : undefined),
    codeVerifier: () => {
      const v = load(def).codeVerifier;
      if (!v) throw cozError("AUTH", "no PKCE verifier saved; restart sign-in");
      return v;
    },
    invalidateCredentials: (scope) => {
      const s = load(def);
      const next: Store = {
        ...s,
        ...(scope === "all" || scope === "client" ? { clientInformation: undefined, redirectUrl: undefined } : {}),
        ...(scope === "all" || scope === "tokens" ? { tokens: undefined } : {}),
        ...(scope === "all" || scope === "verifier" ? { codeVerifier: undefined } : {}),
        ...(scope === "all" || scope === "discovery" ? { discoveryState: undefined } : {}),
      };
      writeJson(storePath(def), next, 0o600);
    },
    saveDiscoveryState: (discoveryState) => save(def, { discoveryState }),
    discoveryState: () => load(def).discoveryState as never,
  };
};

const PAGE = (title: string, body: string): string =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px system-ui;padding:3em"><h2>${title}</h2><p>${body}</p>`;

/** Loopback listener for the OAuth redirect. Resolves with the authorization code. */
export const awaitCallback = (
  port: number,
  state: string,
  timeoutMs = 300_000,
): { code: Promise<string>; ready: Promise<void>; close: () => void } => {
  let close = (): void => {};
  let markReady = (): void => {};
  let failReady = (_e: Error): void => {};
  const ready = new Promise<void>((res, rej) => {
    markReady = res;
    failReady = rej;
  });
  const code = new Promise<string>((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      if (url.pathname !== "/callback") {
        res.writeHead(404).end();
        return;
      }
      const err = url.searchParams.get("error");
      const got = url.searchParams.get("code");
      if (err || !got || url.searchParams.get("state") !== state) {
        const reason = err ? `${err}: ${url.searchParams.get("error_description") ?? ""}` : "missing code or state mismatch";
        res.writeHead(400, { "content-type": "text/html" }).end(PAGE("Sign-in failed", reason));
        finish(() => reject(cozError("AUTH", `sign-in failed: ${reason}`)));
        return;
      }
      res.writeHead(200, { "content-type": "text/html" }).end(PAGE("Signed in", "You can close this tab and return to the terminal."));
      finish(() => resolve(got));
    });
    const timer = setTimeout(() => finish(() => reject(cozError("TIMEOUT", "sign-in timed out"))), timeoutMs);
    const finish = (f: () => void): void => {
      clearTimeout(timer);
      server.close();
      f();
    };
    close = () => finish(() => reject(cozError("AUTH", "sign-in cancelled")));
    server.on("error", (e) => {
      const err = cozError("CONNECT", `callback port ${port}: ${e.message}`, "set oauth.callbackPort for this server");
      failReady(err);
      finish(() => reject(err));
    });
    server.listen(port, "127.0.0.1", () => markReady());
  });
  code.catch(() => {}); // observed via `ready` / awaited later; never an unhandled rejection
  return { code, ready, close };
};

export const openBrowser = (url: string): void => {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  try {
    spawn(cmd, [url], { detached: true, stdio: "ignore" }).on("error", () => {}).unref();
  } catch {
    // printing the URL is the fallback
  }
};
