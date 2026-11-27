import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { parseArgv } from "../src/args.ts";
import { assignPositionals, buildArgs, coerce, repairArgs, tokensToPairs } from "../src/toolargs.ts";
import { decodeCursor, encodeCursor, paginate, paramLines, renderCallResult } from "../src/format.ts";
import { buildIndex, diversify, type Doc, editDistance, parseQuery, search, stem, tokenize, toolDocs } from "../src/search.ts";
import { stripJsonc } from "../src/util.ts";

const doc = (id: string, description: string, extra: Partial<Doc> = {}): Doc => {
  const [server, name] = id.split(".");
  return { id, kind: "tool", server, name, description, params: [], ...extra };
};

test("stemmer converges inflections", () => {
  const same = (a: string, b: string) => assert.equal(stem(a), stem(b), `${a} vs ${b}`);
  same("create", "created");
  same("create", "creates");
  same("issue", "issues");
  same("list", "listing");
  same("string", "strings");
  same("query", "queries");
  same("update", "updated");
});

test("tokenize splits identifier styles and drops stopwords", () => {
  assert.deepEqual(tokenize("listIssues"), tokenize("list_issues"));
  assert.deepEqual(tokenize("notion-get-comments"), [stem("notion"), "get", stem("comments")]);
  assert.deepEqual(tokenize("the issue of a page"), [stem("issue"), stem("page")]);
});

test("parseQuery extracts filters, phrases, excludes, globs", () => {
  const q = parseQuery('create "exact words" server:linear,notion kind:tool ro:true -archive linear.*issue*');
  assert.deepEqual(q.phrases, ["exact words"]);
  assert.equal(q.filters.kind, "tool");
  assert.equal(q.filters.ro, true);
  assert.equal(q.filters.server?.length, 2);
  assert.ok(q.filters.server?.[0].test("linear"));
  assert.ok(!q.filters.server?.[0].test("linear2"));
  assert.deepEqual(q.exclude, [stem("archive")]);
  assert.ok(q.globs[0].test("linear.save_issue"));
  assert.ok(q.terms.includes(stem("create")));
});

test("editDistance handles transpositions and bails early", () => {
  assert.equal(editDistance("delte", "delete", 2), 1);
  assert.equal(editDistance("abcd", "abdc", 1), 1);
  assert.ok(editDistance("short", "completely different", 2) > 2);
});

const docs = [
  doc("linear.save_issue", "Create or update a Linear issue."),
  doc("linear.list_issues", "List issues in the workspace with filters."),
  doc("linear.create_comment", "Comment on an issue."),
  doc("notion.notion-search", "Search pages and databases in Notion."),
  doc("notion.notion-create-pages", "Create new pages in Notion."),
  doc("monarch.GetTransactions", "Get transactions for accounts.", { annotations: { readOnlyHint: true } }),
  doc("monarch.DeleteTransaction", "Delete a transaction.", { annotations: { destructiveHint: true } }),
];
const idx = buildIndex(docs);
const ids = (q: string) => search(idx, parseQuery(q)).map((h) => h.doc.id);

test("search ranks by relevance with synonyms and typos", () => {
  assert.equal(ids("list issues")[0], "linear.list_issues");
  assert.equal(ids("ticket")[0].startsWith("linear."), true, "ticket → issue synonym");
  assert.ok(ids("transactons").slice(0, 2).includes("monarch.GetTransactions"), "typo");
  assert.ok(ids("remove transaction").includes("monarch.DeleteTransaction"), "remove → delete");
  assert.equal(ids("linear.save_issue")[0], "linear.save_issue", "exact id");
});

test("search filters", () => {
  assert.deepEqual(ids("server:notion"), ["notion.notion-create-pages", "notion.notion-search"]);
  assert.deepEqual(ids("transaction ro:true"), ["monarch.GetTransactions"]);
  assert.deepEqual(ids("transaction destructive:true"), ["monarch.DeleteTransaction"]);
  assert.deepEqual(ids("issue -comment server:linear").includes("linear.create_comment"), false);
  assert.deepEqual(ids('"or update"'), ["linear.save_issue"]);
  assert.deepEqual(ids("notion.*create*"), ["notion.notion-create-pages"]);
});

test("diversify caps a dominant group without dropping hits", () => {
  const hits = [10, 9, 8, 7, 6].map((s, i) => ({ doc: doc(`a.t${i}`, ""), score: s })).concat([{ doc: doc("b.x", ""), score: 5 }]);
  const out = diversify(hits);
  assert.equal(out.length, hits.length);
  assert.ok(out.findIndex((h) => h.doc.id === "b.x") < 5, "other group surfaces before the dominant tail");
});

test("paginate honours count and byte budget, always ≥ 1 row", () => {
  const rows = Array.from({ length: 10 }, (_, i) => `row-${i}-${"x".repeat(40)}`);
  const p1 = paginate(rows, 0, 5, 10_000, (r) => r);
  assert.equal(p1.items.length, 5);
  assert.equal(p1.next, 5);
  const p2 = paginate(rows, 0, 10, 100, (r) => r);
  assert.equal(p2.items.length, 2);
  const p3 = paginate(rows, 0, 10, 1, (r) => r);
  assert.equal(p3.items.length, 1);
  assert.equal(paginate(rows, 8, 5, 10_000, (r) => r).next, undefined);
});

test("cursors bind to query and index version", () => {
  const c = encodeCursor(20, "q1", "v1");
  assert.equal(decodeCursor(c, "q1", "v1"), 20);
  assert.throws(() => decodeCursor(c, "q2", "v1"), /different query/);
  assert.throws(() => decodeCursor(c, "q1", "v2"), /results changed/);
});

test("argv parsing", () => {
  const { positional, opts } = parseArgv(["fx.add", "a=1", "--limit", "5", "--raw", "-", "b=-2", "--cursor=abc"]);
  assert.deepEqual(positional, ["fx.add", "a=1", "-", "b=-2"]);
  assert.equal(opts.limit, 5);
  assert.equal(opts.raw, true);
  assert.equal(opts.cursor, "abc");
  assert.throws(() => parseArgv(["--bogus"]), /unknown flag/);
});

test("tool args coerce by schema", () => {
  const schema = {
    type: "object",
    properties: { n: { type: "number" }, s: { type: "string" }, tags: { type: "array", items: { type: "string" } }, f: { type: "object", properties: { state: { type: "string" } } } },
  };
  assert.deepEqual(buildArgs(["n=5", "s=5", "tags=a,b", "f.state=open", "raw:=[1,2]"], schema), {
    n: 5,
    s: "5",
    tags: ["a", "b"],
    f: { state: "open" },
    raw: [1, 2],
  });
  assert.deepEqual(buildArgs(["n=1"], schema, { n: 0, s: "keep" }), { n: 1, s: "keep" });
  assert.equal(coerce("true", undefined), true);
  assert.equal(coerce("hello", undefined), "hello");
  assert.throws(() => buildArgs(["n=x"], schema), /expected number/);
  assert.throws(() => buildArgs(["oops"], schema), /key=value/);
});

test("call results: structured first, JSON text compacted, isError text", () => {
  assert.equal(renderCallResult({ structuredContent: { a: 1 }, content: [] }, "auto", false), '{"a":1}');
  assert.equal(renderCallResult({ content: [{ type: "text", text: '{\n  "a": 1\n}' }] }, "auto", false), '{"a":1}');
  assert.equal(renderCallResult({ content: [{ type: "text", text: '{\n  "a": 1\n}' }] }, "text", false), '{\n  "a": 1\n}');
  assert.equal(renderCallResult({ isError: true, structuredContent: { x: 1 }, content: [{ type: "text", text: "bad" }] }, "auto", false), "bad");
});

test("param signature lines", () => {
  const lines = paramLines({
    type: "object",
    required: ["id"],
    properties: { id: { type: "string", description: "The id. More text." }, state: { enum: ["open", "closed"] }, limit: { type: "integer", default: 50 } },
  });
  assert.deepEqual(lines, ["  id: string — The id. More text.", '  state?: "open"|"closed"', "  limit?: integer = 50"]);
});

test("jsonc", () => {
  assert.deepEqual(JSON.parse(stripJsonc('{ // c\n "a": "http://x", /* b */ "b": [1,], }')), { a: "http://x", b: [1] });
});

const REAL = new URL("./data/real-catalog.json", import.meta.url);
test("real catalog: representative queries hit the right tools", { skip: !existsSync(REAL) }, () => {
  const data = JSON.parse(readFileSync(REAL, "utf8")).servers as Record<string, { tools: never[] }>;
  const real = buildIndex(Object.entries(data).flatMap(([s, v]) => toolDocs(s, undefined, v.tools)));
  const top = (q: string, n = 3) => search(real, parseQuery(q)).slice(0, n).map((h) => h.doc.id);
  assert.ok(top("my transactions").includes("monarch.GetTransactions"));
  assert.ok(top("add label to ticket").some((id) => id.startsWith("linear.") && id.includes("label")));
  assert.ok(top("delete comment").some((id) => id.includes("delete") && id.includes("comment")));
  assert.ok(top("search documentation", 1)[0] === "linear.search_documentation");
});

const FIND = {
  type: "object",
  required: ["query"],
  additionalProperties: false,
  properties: {
    query: { type: "string" },
    orderBy: { type: "string", enum: ["name", "createdAt"] },
    includeArchived: { type: "boolean" },
    maxResults: { type: "number" },
    tags: { type: "array", items: { type: "string" } },
    filter: { type: "object", additionalProperties: false, properties: { state: { type: "string" }, ownerId: { type: "string" } } },
  },
};
const io = { file: (p: string) => (p === "q.txt" ? "multi\nline \"quoted\" $text\n" : p === "f.json" ? '{"state":"open"}' : (() => { throw new Error("nofile"); })()), stdin: () => "from stdin" };
const run = (tokens: string[], loose = false) => {
  const p = tokensToPairs(tokens, FIND);
  return repairArgs(assignPositionals(buildArgs(p.pairs, FIND, {}, io), p.positionals, FIND, io), FIND, loose);
};

test("flags: --k v, --k=v, booleans, --no-, repeated arrays, nesting", () => {
  assert.deepEqual(run(["widgets", "--orderBy", "name", "--maxResults=5", "--includeArchived", "--tags", "a", "--tags", "b,c", "--filter.state", "open"]), {
    query: "widgets",
    orderBy: "name",
    maxResults: 5,
    includeArchived: true,
    tags: ["a", "b", "c"],
    filter: { state: "open" },
  });
  assert.deepEqual(run(["--query", "x", "--no-includeArchived"]), { query: "x", includeArchived: false });
  assert.deepEqual(run(["x", "--includeArchived", "false"]), { query: "x", includeArchived: false });
  assert.deepEqual(run(["--", "--looks-like-a-flag"]), { query: "--looks-like-a-flag" });
});

test("@file, @-, :=@file, @@ escape", () => {
  assert.deepEqual(run(["query=@q.txt"]), { query: 'multi\nline "quoted" $text\n' });
  assert.deepEqual(run(["@-"]), { query: "from stdin" }, "positional @-");
  assert.deepEqual(run(["x", "filter:=@f.json"]), { query: "x", filter: { state: "open" } });
  assert.deepEqual(run(["query=@@sam"]), { query: "@sam" });
  assert.throws(() => run(["query=@missing.txt"]), /nofile/);
});

test("repair: names by case/separator, types from JSON-ish values, unknown names rejected", () => {
  assert.deepEqual(run(["x", "--order-by", "name", "max_results=3", "--filter.owner_id", "u1", "--include_archived"]), {
    query: "x",
    orderBy: "name",
    maxResults: 3,
    filter: { ownerId: "u1" },
    includeArchived: true,
  });
  assert.deepEqual(repairArgs({ query: 5, tags: "a,b", maxResults: "7", includeArchived: "true", filter: '{"state":"x"}' }, FIND), {
    query: "5",
    tags: ["a", "b"],
    maxResults: 7,
    includeArchived: true,
    filter: { state: "x" },
  });
  assert.throws(() => run(["x", "--sort", "name"]), /unknown parameter "sort"/);
  assert.throws(() => run(["x", "--maxResult", "3"]), (e: Error & { hint?: string }) => /did you mean maxResults/.test(e.hint ?? ""));
  assert.throws(() => run(["x", "--filter.stat", "open"]), /unknown parameter "filter.stat"/);
  assert.deepEqual(run(["x", "--sort", "name"], true), { query: "x", sort: "name" });
  assert.throws(() => run(["x", "y"]), /unexpected argument "y"/);
});

test("union params: structured input wins (string|string[], string|object[])", () => {
  const U = {
    type: "object",
    properties: {
      metrics: { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }, { type: "null" }] },
      group_by: { anyOf: [{ type: "string" }, { type: "array", items: { type: "object" } }, { type: "null" }] },
      filter: { anyOf: [{ type: "string" }, { type: "object" }, { type: "null" }] },
    },
  };
  assert.deepEqual(buildArgs(["metrics=UnblendedCost"], U), { metrics: ["UnblendedCost"] });
  assert.deepEqual(buildArgs(["metrics=UnblendedCost,BlendedCost"], U), { metrics: ["UnblendedCost", "BlendedCost"] });
  assert.deepEqual(buildArgs(['group_by=[{"Type":"DIMENSION","Key":"SERVICE"}]'], U), { group_by: [{ Type: "DIMENSION", Key: "SERVICE" }] });
  assert.deepEqual(buildArgs(["group_by=SERVICE"], U), { group_by: "SERVICE" }, "can't build objects from a word: pass through");
  assert.deepEqual(buildArgs(['filter={"Dimensions":{"Key":"SERVICE"}}'], U), { filter: { Dimensions: { Key: "SERVICE" } } });
  assert.deepEqual(buildArgs(["filter=plain"], U), { filter: "plain" });
});
