import { join } from "node:path";
import { CATALOG_DIR } from "./paths.ts";
import { readJson, writeJson } from "./util.ts";

export type Annotations = {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

export type ToolInfo = {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: JsonSchema;
  outputSchema?: JsonSchema;
  annotations?: Annotations;
};

export type JsonSchema = {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  const?: unknown;
  default?: unknown;
  description?: string;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  allOf?: JsonSchema[];
  $ref?: string;
  [k: string]: unknown;
};

export type ServerStatus = "ok" | "auth" | "error";

/** One cached record per resolved server config (keyed by ServerDef.id). Written only by the daemon. */
export type CatalogEntry = {
  v: 1;
  id: string;
  name: string;
  status: ServerStatus;
  error?: string;
  checkedAt: number;
  /** Last successful tool listing; kept across later failures so search still works offline. */
  fetchedAt?: number;
  serverInfo?: { name: string; version: string };
  instructions?: string;
  capabilities?: { tools?: boolean; resources?: boolean; prompts?: boolean };
  tools: ToolInfo[];
};

const file = (id: string): string => join(CATALOG_DIR, `${id}.json`);

export const readCatalog = (id: string): CatalogEntry | undefined => {
  const e = readJson<CatalogEntry>(file(id));
  return e?.v === 1 ? e : undefined;
};

export const writeCatalog = (e: CatalogEntry): void => writeJson(file(e.id), e);

/** Catalogs older than this are refreshed in the background on use. */
export const STALE_MS = 24 * 60 * 60 * 1000;
