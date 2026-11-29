import type { ServerDef } from "./config.ts";
import { TRUST_FILE } from "./paths.ts";
import { readJson, writeJson } from "./util.ts";

type Approval = { trustKey: string; name: string; source: string; at: string };
type TrustFile = { approvals: Approval[] };

const load = (): TrustFile => readJson<TrustFile>(TRUST_FILE) ?? { approvals: [] };

/** Global and local servers are the user's own config; project servers can run arbitrary commands and need approval. */
export const isTrusted = (s: ServerDef, file: TrustFile = load()): boolean =>
  s.scope !== "project" || file.approvals.some((a) => a.trustKey === s.trustKey);

export const trustState = (): ((s: ServerDef) => boolean) => {
  const file = load();
  return (s) => isTrusted(s, file);
};

export const approve = (servers: ServerDef[]): Approval[] => {
  const file = load();
  const added = servers
    .filter((s) => !isTrusted(s, file))
    .map((s) => ({ trustKey: s.trustKey, name: s.name, source: s.source, at: new Date().toISOString() }));
  writeJson(TRUST_FILE, { approvals: [...file.approvals, ...added] }, 0o600);
  return added;
};

export const revoke = (servers: ServerDef[]): number => {
  const file = load();
  const keys = new Set(servers.map((s) => s.trustKey));
  const kept = file.approvals.filter((a) => !keys.has(a.trustKey));
  writeJson(TRUST_FILE, { approvals: kept }, 0o600);
  return file.approvals.length - kept.length;
};
