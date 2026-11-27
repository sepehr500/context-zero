import type { Annotations, ToolInfo } from "./catalog.ts";
import type { Skill } from "./skills.ts";
import { globToRegExp, isGlob, sha } from "./util.ts";

export type Doc = {
  id: string;
  kind: "tool" | "skill";
  server?: string;
  name: string;
  title?: string;
  description: string;
  params: { name: string; description?: string }[];
  annotations?: Annotations;
  extra?: string[];
  serverText?: string;
};

export type Filters = {
  server?: RegExp[];
  kind?: Doc["kind"];
  ro?: boolean;
  destructive?: boolean;
  param?: RegExp[];
};

export type Query = {
  raw: string;
  terms: string[];
  phrases: string[];
  exclude: string[];
  globs: RegExp[];
  filters: Filters;
};

export type Hit = { doc: Doc; score: number };

// ---------- text processing ----------

const STOP = new Set(
  "a an the of to in on for and or with by is are be this that it as at from use used using when your you can will if into any all via my me mine i we our us how what which much many did done they them their he she his her its do does please want need should would could some".split(" "),
);

export const splitWords = (s: string): string[] =>
  s
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

const STEP: [RegExp, string, number][] = [
  [/ies$/, "y", 5],
  [/sses$/, "ss", 5],
  [/([^s])s$/, "$1", 4],
  [/ing$/, "", 6],
  [/ed$/, "", 5],
  [/e$/, "", 5],
];

/** Tiny suffix stemmer iterated to a fixpoint, so inflections converge (create/created/creates → creat). */
export const stem = (w: string): string => {
  let cur = w;
  for (let i = 0; i < 4; i++) {
    const rule = STEP.find(([re, , min]) => cur.length >= min && re.test(cur));
    if (!rule) return cur;
    cur = cur.replace(rule[0], rule[1]);
  }
  return cur;
};

export const tokenize = (s: string | undefined): string[] =>
  splitWords(s ?? "")
    .filter((w) => !STOP.has(w))
    .map(stem);

// ---------- query parsing ----------

const truthy = (v: string): boolean => /^(1|true|yes|y|on)$/i.test(v);

const FILTER_KEYS: Record<string, keyof Filters> = {
  server: "server",
  s: "server",
  kind: "kind",
  k: "kind",
  ro: "ro",
  readonly: "ro",
  destructive: "destructive",
  param: "param",
  p: "param",
};

const listRe = (v: string): RegExp[] => v.split(",").filter(Boolean).map((x) => globToRegExp(isGlob(x) ? x : x));

export const parseQuery = (raw: string): Query => {
  const q: Query = { raw, terms: [], phrases: [], exclude: [], globs: [], filters: {} };
  const parts = raw.match(/"[^"]*"|\S+/g) ?? [];
  for (const p of parts) {
    if (p.startsWith('"')) {
      const phrase = p.slice(1, -1).trim().toLowerCase();
      if (phrase) q.phrases.push(phrase);
      q.terms.push(...tokenize(phrase));
      continue;
    }
    const kv = p.match(/^([a-z]+):(.+)$/i);
    const key = kv && FILTER_KEYS[kv[1].toLowerCase()];
    if (kv && key) {
      const v = kv[2];
      if (key === "server" || key === "param") q.filters[key] = [...(q.filters[key] ?? []), ...listRe(v)];
      else if (key === "kind") q.filters.kind = v.toLowerCase().startsWith("s") ? "skill" : "tool";
      else q.filters[key] = truthy(v);
      continue;
    }
    if (p.startsWith("-") && p.length > 1) {
      q.exclude.push(...tokenize(p.slice(1)));
      continue;
    }
    if (isGlob(p)) {
      q.globs.push(globToRegExp(p));
      continue;
    }
    q.terms.push(...tokenize(p));
  }
  return q;
};

// ---------- index ----------

const FIELD_WEIGHT = { name: 3, title: 2, server: 1.2, description: 1, detail: 1, params: 0.6, extra: 0.5 } as const;

/** The lead of a description says what the tool is; the rest (examples, parameter docs) is detail. */
const LEAD_CHARS = 600;

/**
 * Detail text counts once per term, lightly: otherwise a 30 KB description both floods term
 * frequencies and, through BM25 length normalization, buries its own first sentence.
 */
const DETAIL_WEIGHT = 0.25;

const splitLead = (s: string): [string, string] => {
  if (s.length <= LEAD_CHARS) return [s, ""];
  const cut = s.lastIndexOf(" ", LEAD_CHARS);
  return [s.slice(0, cut > 200 ? cut : LEAD_CHARS), s.slice(cut > 200 ? cut : LEAD_CHARS)];
};

export type Index = {
  docs: Doc[];
  tf: Map<string, number>[];
  nameTerms: Set<string>[];
  len: number[];
  avgLen: number;
  df: Map<string, number>;
  vocab: string[];
  version: string;
};

const docFields = (d: Doc): [keyof typeof FIELD_WEIGHT, string | undefined][] => [
  ["name", d.name],
  ["title", d.title],
  ["server", d.serverText],
  ["description", splitLead(d.description)[0]],
  ["detail", splitLead(d.description)[1]],
  ["params", d.params.map((p) => `${p.name} ${p.description ?? ""}`).join(" ")],
  ["extra", d.extra?.join(" ")],
];

export const buildIndex = (docs: Doc[]): Index => {
  const tf = docs.map((d) => {
    const m = new Map<string, number>();
    for (const [field, text] of docFields(d)) {
      if (field === "detail") {
        for (const t of new Set(tokenize(text))) m.set(t, (m.get(t) ?? 0) + DETAIL_WEIGHT);
        continue;
      }
      for (const t of tokenize(text)) m.set(t, (m.get(t) ?? 0) + FIELD_WEIGHT[field]);
    }
    return m;
  });
  const len = tf.map((m) => [...m.values()].reduce((a, b) => a + b, 0));
  const df = new Map<string, number>();
  for (const m of tf) for (const t of m.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  return {
    docs,
    tf,
    nameTerms: docs.map((d) => new Set(tokenize(d.name))),
    len,
    avgLen: len.reduce((a, b) => a + b, 0) / Math.max(1, len.length),
    df,
    vocab: [...df.keys()],
    version: sha(docs.map((d) => `${d.id}\u0000${d.description}`).join("\u0001"), 10),
  };
};

// ---------- fuzzy term expansion ----------

/** Optimal-string-alignment distance with an early exit above `max`. */
export const editDistance = (a: string, b: string, max: number): number => {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur.push(v);
      rowMin = Math.min(rowMin, v);
    }
    if (rowMin > max) return max + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[b.length];
};

/** Small domain thesaurus (stemmed on use). Bridges user vocabulary to API vocabulary, e.g. Linear's save_* = create/update. */
const SYNONYMS: Record<string, string[]> = {
  ticket: ["issue"],
  bug: ["issue"],
  task: ["issue", "todo"],
  todo: ["task", "issue"],
  doc: ["document", "page"],
  docs: ["documentation", "document"],
  page: ["document"],
  remove: ["delete"],
  delete: ["remove"],
  fetch: ["get", "read"],
  get: ["fetch", "read"],
  read: ["get", "fetch"],
  find: ["search", "list", "query"],
  search: ["find", "query"],
  query: ["search"],
  make: ["create"],
  new: ["create"],
  add: ["create", "save"],
  create: ["save", "add"],
  edit: ["update", "save"],
  modify: ["update", "save"],
  change: ["update"],
  update: ["save", "edit"],
  show: ["get", "list"],
  view: ["get"],
  message: ["comment"],
  comment: ["message"],
  user: ["member", "people"],
  people: ["user", "member"],
  money: ["transaction", "account"],
  spend: ["cost", "transaction", "spending", "cashflow"],
  spent: ["cost", "spend", "transaction"],
  spending: ["cost", "transaction", "cashflow"],
  expense: ["cost", "transaction"],
  bill: ["cost", "billing", "invoice", "charge"],
  price: ["pricing", "cost"],
  cheaper: ["optimization", "saving", "cost"],
  balance: ["account"],
  repo: ["repository"],
  pr: ["pull", "request"],
  calendar: ["event"],
  meeting: ["event", "calendar"],
};

const synonymsOf = (() => {
  const table = new Map<string, string[]>();
  for (const [k, vs] of Object.entries(SYNONYMS)) table.set(stem(k), vs.map(stem));
  return (t: string): string[] => table.get(t) ?? [];
})();

export const expandTerm = (t: string, idx: Index): [string, number][] => {
  const out: [string, number][] = [];
  if (idx.df.has(t)) out.push([t, 1]);
  for (const syn of synonymsOf(t)) if (syn !== t && idx.df.has(syn)) out.push([syn, 0.6]);
  if (t.length >= 3) {
    const prefixed = idx.vocab.filter((v) => v !== t && v.startsWith(t)).slice(0, 25);
    out.push(...prefixed.map((v): [string, number] => [v, 0.7]));
  }
  if (!idx.df.has(t) && t.length >= 4) {
    const max = t.length >= 7 ? 2 : 1;
    const near = idx.vocab.filter((v) => v[0] === t[0] && editDistance(t, v, max) <= max).slice(0, 10);
    out.push(...near.map((v): [string, number] => [v, 0.5]));
  }
  return out;
};

// ---------- scoring ----------

const K1 = 1.2;
const B = 0.75;

const bm25 = (idx: Index, i: number, term: string): number => {
  const f = idx.tf[i].get(term);
  if (!f) return 0;
  const n = idx.docs.length;
  const df = idx.df.get(term) ?? 0;
  const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
  return (idf * f * (K1 + 1)) / (f + K1 * (1 - B + (B * idx.len[i]) / idx.avgLen));
};

const haystack = (d: Doc): string => `${d.id} ${d.title ?? ""} ${d.description}`.toLowerCase();

const passesFilters = (d: Doc, f: Filters): boolean =>
  (!f.kind || d.kind === f.kind) &&
  (!f.server || (d.server !== undefined && f.server.some((re) => re.test(d.server!)))) &&
  (f.ro === undefined || (d.annotations?.readOnlyHint === true) === f.ro) &&
  (f.destructive === undefined || (d.annotations?.destructiveHint === true) === f.destructive) &&
  (!f.param || f.param.every((re) => d.params.some((p) => re.test(p.name))));

const byId = (a: Hit, b: Hit): number => a.doc.id.localeCompare(b.doc.id);

/**
 * Reorder so one server cannot flood a page: past the first `free` hits of a group, each
 * further hit is discounted geometrically. Deterministic, so cursors over the ordering stay valid.
 */
export const diversify = (hits: Hit[], decay = 0.8, free = 2): Hit[] => {
  const groups = new Map<string, Hit[]>();
  for (const h of hits) {
    const g = h.doc.server ?? `#${h.doc.kind}`;
    groups.set(g, [...(groups.get(g) ?? []), h]);
  }
  const taken = new Map<string, number>();
  const out: Hit[] = [];
  while (out.length < hits.length) {
    let best: string | undefined;
    let bestScore = -Infinity;
    for (const [g, list] of groups) {
      const k = taken.get(g) ?? 0;
      if (k >= list.length) continue;
      const s = list[k].score * decay ** Math.max(0, k - free + 1);
      if (s > bestScore || (s === bestScore && best !== undefined && g < best)) {
        best = g;
        bestScore = s;
      }
    }
    const k = taken.get(best!) ?? 0;
    out.push(groups.get(best!)![k]);
    taken.set(best!, k + 1);
  }
  return out;
};

const WRITE_VERBS = new Set(
  "create add make new save update edit modify change set delete remove archive move assign send post write upload bulk merge share retire restore".split(" ").map(stem),
);
const READ_NAMES = new Set("get list search fetch query read find view show describe".split(" ").map(stem));

const intentPrior = (d: Doc, nameTerms: Set<string>): number => {
  if (d.annotations?.readOnlyHint || [...nameTerms].some((t) => READ_NAMES.has(t))) return 1.15;
  if (d.annotations?.destructiveHint || [...nameTerms].some((t) => WRITE_VERBS.has(t))) return 0.9;
  return 1;
};

export type SearchOptions = { regex?: RegExp; includeHidden?: boolean; floor?: number };

export const search = (idx: Index, q: Query, opts: SearchOptions = {}): Hit[] => {
  const candidates = idx.docs
    .map((doc, i) => ({ doc, i }))
    .filter(({ doc }) => passesFilters(doc, q.filters))
    .filter(({ doc }) => !q.globs.length || q.globs.every((re) => re.test(doc.id) || re.test(doc.name)))
    .filter(({ doc }) => !opts.regex || opts.regex.test(`${doc.id} ${doc.description}`))
    .filter(({ doc }) => !q.phrases.length || q.phrases.every((p) => haystack(doc).includes(p)))
    .filter(({ i }) => !q.exclude.some((t) => idx.tf[i].has(t)));

  if (!q.terms.length) return candidates.map(({ doc }) => ({ doc, score: 0 })).sort(byId);

  const expansions = q.terms.map((t) => expandTerm(t, idx));
  // No action verb in the query → it is most likely a lookup: nudge read tools up, mutations down.
  const lookup = !q.terms.some((t) => WRITE_VERBS.has(t));
  const rawLower = q.raw.trim().toLowerCase();
  const scored = candidates
    .map(({ doc, i }) => {
      const perTerm = expansions.map((ex) => Math.max(0, ...ex.map(([v, w]) => w * bm25(idx, i, v))));
      const matched = perTerm.filter((s) => s > 0).length;
      if (!matched) return { doc, score: 0 };
      const base = perTerm.reduce((a, b) => a + b, 0);
      const coverage = matched / q.terms.length;
      const inName = expansions.every((ex) => ex.some(([v]) => idx.nameTerms[i].has(v)));
      const exact = rawLower === doc.id.toLowerCase() || rawLower === doc.name.toLowerCase();
      const prior = lookup ? intentPrior(doc, idx.nameTerms[i]) : 1;
      return { doc, score: base * (0.35 + 0.65 * coverage) * (inName ? 1.5 : 1) * (exact ? 3 : 1) * prior };
    })
    .filter((h) => h.score > 0)
    .sort((a, b) => b.score - a.score || byId(a, b));

  const top = scored[0]?.score ?? 0;
  const kept = scored.filter((h) => h.score >= top * (opts.floor ?? 0.12));
  if (q.filters.server) return kept;
  // Diversify only the relevant band; weak matches must not be promoted over strong ones.
  const band = kept.filter((h) => h.score >= top * 0.4);
  return [...diversify(band), ...kept.slice(band.length)];
};

// ---------- doc builders ----------

const paramsOf = (t: ToolInfo): Doc["params"] =>
  Object.entries(t.inputSchema?.properties ?? {}).map(([name, s]) => ({ name, description: s?.description }));

export const toolDocs = (server: string, serverText: string | undefined, tools: ToolInfo[]): Doc[] =>
  tools.map((t) => ({
    id: `${server}.${t.name}`,
    kind: "tool",
    server,
    name: t.name,
    title: t.title ?? t.annotations?.title,
    description: t.description ?? "",
    params: paramsOf(t),
    annotations: t.annotations,
    serverText: `${server} ${serverText ?? ""}`,
  }));

export const skillDocs = (skills: Skill[]): Doc[] =>
  skills.map((s) => ({
    id: `skill:${s.name}`,
    kind: "skill",
    name: s.name,
    description: s.description,
    params: [],
    extra: s.headings,
    serverText: "skill",
  }));
