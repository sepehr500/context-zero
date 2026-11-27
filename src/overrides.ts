/**
 * Enable/disable choices made through coz, stored in coz's own file so configs shared with other
 * clients (.mcp.json is also read by Claude Code, Cursor, …) are never rewritten.
 *
 *   { "global": { "<server>": { "enabled": false } },
 *     "projects": { "/abs/project/root": { "<server>": { "enabled": true } } } }
 *
 * Precedence: project choice > global choice > the server's own config.
 */
import { join } from "node:path";
import { CONFIG_DIR } from "./paths.ts";
import { readJson, writeJson } from "./util.ts";

type Choice = { enabled: boolean };
export type Overrides = { global: Record<string, Choice>; projects: Record<string, Record<string, Choice>> };

export const OVERRIDES_FILE = join(CONFIG_DIR, "overrides.json");

export const readOverrides = (): Overrides => {
  const o = readJson<Partial<Overrides>>(OVERRIDES_FILE);
  return { global: o?.global ?? {}, projects: o?.projects ?? {} };
};

export type Scope = "global" | "project";

/** Record (or, with `enabled` undefined, clear) a choice. Returns the new overrides. */
export const setOverride = (scope: Scope, projectRoot: string, name: string, enabled: boolean | undefined): Overrides => {
  const o = readOverrides();
  const table = scope === "global" ? { ...o.global } : { ...(o.projects[projectRoot] ?? {}) };
  if (enabled === undefined) delete table[name];
  else table[name] = { enabled };
  const next: Overrides =
    scope === "global"
      ? { ...o, global: table }
      : {
          ...o,
          projects: Object.fromEntries(
            Object.entries({ ...o.projects, [projectRoot]: table }).filter(([, t]) => Object.keys(t).length > 0),
          ),
        };
  writeJson(OVERRIDES_FILE, next, 0o600);
  return next;
};
