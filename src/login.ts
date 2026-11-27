import { randomBytes } from "node:crypto";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { ServerDef } from "./config.ts";
import { cozError } from "./errors.ts";
import { CLIENT_INFO, classify, makeTransport } from "./mcp.ts";
import { awaitCallback, DEFAULT_CALLBACK_PORT, makeProvider, openBrowser } from "./oauth.ts";

/**
 * Interactive OAuth sign-in, run in the CLI process (it owns the browser and the terminal).
 * Tokens land in the shared store; the daemon picks them up on its next connect.
 */
export const login = async (def: ServerDef, log: (s: string) => void): Promise<void> => {
  const state = randomBytes(16).toString("hex");
  const port = (def.oauth && def.oauth.callbackPort) || DEFAULT_CALLBACK_PORT;
  const callback = awaitCallback(port, state);
  await callback.ready;
  const provider = makeProvider(def, {
    interactive: true,
    state,
    onRedirect: (url) => {
      log(`Opening browser to sign in to ${def.name}. If it does not open, visit:\n${url.toString()}`);
      if (process.env.COZ_LOGIN_URL_LINE === "1") log(`COZ_AUTH_URL ${url.toString()}`);
      openBrowser(url.toString());
    },
  });
  const { transport } = makeTransport(def, {}, provider);
  const client = new Client(CLIENT_INFO, { capabilities: {} });
  try {
    await client.connect(transport);
    // Existing credentials were valid (or refreshed); nothing to do.
    callback.close();
    await client.close();
    log(`${def.name}: already signed in (use --force to sign in again)`);
    return;
  } catch (e) {
    if (!(e instanceof UnauthorizedError)) {
      callback.close();
      throw classify(def, e);
    }
  }
  const code = await callback.code;
  await (transport as unknown as { finishAuth: (c: string) => Promise<void> }).finishAuth(code);
  await client.close().catch(() => {});

  const verify = new Client(CLIENT_INFO, { capabilities: {} });
  const { transport: t2 } = makeTransport(def, {}, makeProvider(def, { interactive: false }));
  try {
    await verify.connect(t2);
  } catch (e) {
    throw cozError("AUTH", `${def.name}: signed in but connecting still failed: ${classify(def, e).message}`);
  } finally {
    await verify.close().catch(() => {});
  }
};
