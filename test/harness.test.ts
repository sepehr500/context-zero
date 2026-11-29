/**
 * omp and Claude Code support: MCP sources, setup/undo, Claude hooks, and the omp extension.
 * Everything runs against a throwaway HOME and COZ_HOME set before any coz module loads (paths are
 * resolved at import time), so the real ~/.omp, ~/.claude and ~/.claude.json are never read or written.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const tmp = mkdtempSync(join(tmpdir(), "coz-harness-"));
const home = join(tmp, "home");
const cozHome = join(tmp, "coz");
const project = join(home, "proj");
for (const k of ["XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR", "PI_CODING_AGENT_DIR", "PI_CONFIG_DIR", "OMP_PROFILE", "CLAUDE_CONFIG_DIR", "COZ_BIN", "COZ_CONFIRM"])
  delete process.env[k];
process.env.HOME = home;
process.env.COZ_HOME = cozHome;
mkdirSync(join(project, ".git"), { recursive: true });

const ROOT = new URL("..", import.meta.url).pathname;
const CLI = join(ROOT, "src/cli.ts");

const write = (path: string, data: unknown): void => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof data === "string" ? data : JSON.stringify(data, null, 2));
};
const readJ = (path: string) => JSON.parse(readFileSync(path, "utf8"));

// ---------- fixture configs (fake servers, no secrets) ----------

const claudeJsonPath = join(home, ".claude.json");
write(claudeJsonPath, {
  numStartups: 3,
  mcpServers: { "cc-user": { type: "http", url: "https://example.test/mcp", timeout: 45_000 }, shared: { command: "user-shared" } },
  projects: {
    [project]: { mcpServers: { "cc-local": { command: "local-cmd", args: ["--x"], cwd: "sub" } }, allowedTools: [] },
    "/elsewhere": { mcpServers: { "cc-other": { command: "other" }, "cc-off": { command: "off", enabled: false } } },
  },
});
write(join(home, ".omp/agent/mcp.json"), {
  $schema: "https://example.test/schema.json",
  mcpServers: { "omp-user": { type: "stdio", command: "omp-cmd", timeout: 2_000 }, shared: { command: "omp-shared" } },
  disabledServers: ["omp-user"], // omp's own denylist: coz ignores it
});
write(join(project, ".omp/mcp.json"), { mcpServers: { "omp-proj": { command: "proj-cmd" } } });
write(join(project, ".mcp.json"), { mcpServers: { "cc-local": { command: "repo-version-loses" } } });
write(join(home, ".omp/agent/skills/omp-skill/SKILL.md"), "---\nname: omp-skill\ndescription: A skill only omp knew about.\n---\n# Body\n");

after(() => rmSync(tmp, { recursive: true, force: true }));

const { loadServers } = await import("../src/config.ts");
const { discoverSkills } = await import("../src/skills.ts");
const { writeCatalog } = await import("../src/catalog.ts");
const { OUT_DIR, ensurePrivateDir } = await import("../src/paths.ts");
const harness = await import("../src/harness.ts");
const hooks = await import("../src/hooks.ts");
const setup = await import("../src/setup.ts");
const omp = await import("../omp/index.ts");

// ---------- MCP sources ----------

test("sources: Claude Code user + local scope and omp user + project configs are read", () => {
  const { servers, warnings } = loadServers(project, process.env);
  const by = Object.fromEntries(servers.map((s) => [s.name, s]));
  assert.deepEqual(warnings, []);
  assert.equal(by["cc-user"].kind, "http");
  assert.equal(by["cc-user"].scope, "global");
  assert.equal(by["cc-user"].timeoutMs, 45_000, "Claude Code timeouts are milliseconds");
  assert.match(by["cc-user"].source, /\.claude\.json \(user scope\)/);
  assert.equal(by["omp-user"].timeoutMs, 2_000, "omp timeouts are milliseconds");
  assert.equal(by["omp-user"].enabled, true, "omp's disabledServers is omp's business, not coz's");
  assert.equal(by.shared.command, "omp-shared", "omp's user file outranks ~/.claude.json");
  // local scope beats the repo's .mcp.json (as in Claude Code), is user-owned (trusted), and resolves cwd against the project
  assert.equal(by["cc-local"].command, "local-cmd");
  assert.equal(by["cc-local"].scope, "local");
  assert.equal(by["cc-local"].cwd, join(project, "sub"));
  assert.equal(by["omp-proj"].scope, "project");
  assert.equal(by["cc-other"], undefined, "another project's local scope does not apply here");
});

test("sources: CLAUDE_CONFIG_DIR moves ~/.claude.json, and Claude/omp skill roots follow", () => {
  const alt = join(tmp, "cc-account");
  write(join(alt, ".claude.json"), { mcpServers: { "acct-only": { command: "acct" } } });
  write(join(alt, "skills/acct-skill/SKILL.md"), "---\nname: acct-skill\ndescription: From the account dir.\n---\n");
  const env = { ...process.env, CLAUDE_CONFIG_DIR: alt };
  const names = loadServers(project, env).servers.map((s) => s.name);
  assert.ok(names.includes("acct-only") && !names.includes("cc-user"));
  assert.ok(discoverSkills(project, env).some((s) => s.name === "acct-skill"));
  const omp = discoverSkills(project).find((s) => s.name === "omp-skill");
  assert.equal(omp?.native, false, "Pi doesn't discover ~/.omp/agent/skills, so the Pi extension registers it");
});

test("cli: coz ls shows the new scopes; project omp servers need trust, local ones don't", () => {
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, "ls", "--offline", "--ndjson", "--all"], {
    cwd: project,
    env: process.env,
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  const rows = Object.fromEntries(r.stdout.trim().split("\n").map((l) => [JSON.parse(l).name, JSON.parse(l)]));
  assert.equal(rows["omp-proj"].status, "untrusted");
  assert.equal(rows["cc-local"].status, "unknown");
  assert.equal(rows["cc-local"].scope, "local");
});

// ---------- shared harness logic ----------

test("cozCallIds: explicit and implicit calls, pipes, subshells; not other subcommands", () => {
  assert.deepEqual(harness.cozCallIds("coz call linear.delete_issue X && coz notion.update_page --id 1 | jq ."), ["linear.delete_issue", "notion.update_page"]);
  assert.deepEqual(harness.cozCallIds("echo $(coz fx.add 1 2)"), ["fx.add"]);
  assert.deepEqual(harness.cozCallIds("coz search linear.*issue* && coz info fx.add && coz skill show a.b && recoz x.y"), []);
  assert.deepEqual(harness.flaggedCalls([{ id: "a.b", destructive: true }, { id: "c.d", destructive: false }, { id: "e.f", destructive: undefined }]), ["a.b", "e.f (hints unknown)"]);
});

test("cozSection: harness-specific image guidance, server status labels", () => {
  const s = harness.cozSection([{ name: "a", status: "ok" }, { name: "b", status: "auth" }], { images: { tool: "the Read tool" } });
  assert.match(s, /MCP servers \(a, b \(auth\)\)/);
  assert.match(s, /open the printed path with the Read tool/);
  assert.doesNotMatch(s, /codemode/);
  assert.match(harness.cozSection([], { images: "attached", codemode: true }), /codemode/);
});

// ---------- setup / undo ----------

/** A fake harness CLI on PATH: records its argv, answers `plugin list --json`. */
const fakeCli = (name: string, listJson: string): { bin: string; log: string } => {
  const dir = join(tmp, `bin-${name}`);
  const log = join(tmp, `${name}.log`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, name),
    `#!/bin/sh\necho "$*" >> '${log}'\ncase "$*" in *"list --json"*) echo '${listJson}' ;; esac\nexit 0\n`,
  );
  chmodSync(join(dir, name), 0o755);
  return { bin: dir, log };
};

const runSetup = (h: "omp" | "claude", extra: Partial<Parameters<typeof setup.runSetup>[1]> = {}) =>
  setup.runSetup(h, { cwd: project, env: process.env, dryRun: false, undo: false, install: true, ...extra });

const backups = (file: string): string[] => readdirSync(join(file, "..")).filter((f) => f.startsWith(`${file.split("/").pop()}.coz-backup-`));

test("setup omp: links the package, appends to disabledServers with a backup, idempotent, undo is exact", () => {
  const fake = fakeCli("omp", '{"npm":[]}');
  const env = { ...process.env, PATH: `${fake.bin}:${process.env.PATH}` };
  const file = join(home, ".omp/agent/mcp.json");
  const original = readFileSync(file, "utf8");

  const dry = runSetup("omp", { env, dryRun: true });
  assert.ok(dry.lines.some((l) => l.startsWith("would run: omp plugin link")));
  assert.equal(readFileSync(file, "utf8"), original, "dry run changes nothing");
  assert.equal(existsSync(setup.stateFile("omp")), false);

  const r = runSetup("omp", { env });
  assert.equal(r.ok, true, r.lines.join("\n"));
  assert.match(readFileSync(fake.log, "utf8"), new RegExp(`plugin link ${ROOT.replace(/\/$/, "")}`));
  const after1 = readJ(file);
  assert.deepEqual(after1.mcpServers, readJ(join(home, ".omp/agent/mcp.json")).mcpServers);
  assert.deepEqual(JSON.parse(original).mcpServers, after1.mcpServers, "server definitions untouched");
  assert.equal(after1.$schema, "https://example.test/schema.json");
  assert.deepEqual(after1.disabledServers.slice(0, 1), ["omp-user"], "existing entries kept first");
  for (const n of ["cc-user", "cc-local", "cc-other", "shared"]) assert.ok(after1.disabledServers.includes(n), n);
  assert.ok(!after1.disabledServers.includes("cc-off"), "servers disabled at the source stay with the harness");
  assert.ok(!after1.disabledServers.includes("omp-proj"), "an untrusted project server isn't served by coz yet");
  assert.ok(r.lines.some((l) => /"omp-proj"\. coz won't run "omp-proj" until you approve it/.test(l)), r.lines.join("\n"));
  assert.equal(backups(file).length, 1);
  assert.equal(readFileSync(join(home, ".omp/agent", backups(file)[0]), "utf8"), original, "backup is the original");

  // idempotent: no second backup, no duplicate names, no second link
  const again = runSetup("omp", { env: { ...env, PATH: `${fakeCli("omp", '{"npm":[{"name":"@sepehr500/context-zero"}]}').bin}:${process.env.PATH}` } });
  assert.ok(again.lines.some((l) => /already installed/.test(l)) && again.lines.some((l) => /already lists/.test(l)), again.lines.join("\n"));
  assert.equal(backups(file).length, 1);
  assert.equal(new Set(readJ(file).disabledServers).size, readJ(file).disabledServers.length);

  // the user adds their own entry; undo removes only setup's
  write(file, { ...readJ(file), disabledServers: [...readJ(file).disabledServers, "users-own"] });
  const u = runSetup("omp", { env, undo: true });
  assert.equal(u.ok, true, u.lines.join("\n"));
  assert.deepEqual(readJ(file).disabledServers, ["omp-user", "users-own"]);
  assert.deepEqual(readJ(file).mcpServers, JSON.parse(original).mcpServers);
  assert.match(readFileSync(fake.log, "utf8"), /plugin uninstall @sepehr500\/context-zero/);
  assert.equal(existsSync(setup.stateFile("omp")), false);
  assert.match(runSetup("omp", { env, undo: true }).lines[0], /has not been applied/);
});

test("setup claude: marketplace + plugin install, deniedMcpServers entries, undo restores, comments refused", () => {
  const fake = fakeCli("claude", "[]");
  const env = { ...process.env, PATH: `${fake.bin}:${process.env.PATH}` };
  const settings = join(home, ".claude/settings.json");
  write(settings, { model: "opus", deniedMcpServers: [{ serverUrl: "https://blocked.test/*" }] });
  const claudeJsonBefore = readFileSync(claudeJsonPath, "utf8");

  const r = runSetup("claude", { env });
  assert.equal(r.ok, true, r.lines.join("\n"));
  const log = readFileSync(fake.log, "utf8");
  assert.match(log, /plugin marketplace add /);
  assert.match(log, /plugin install context-zero@context-zero --scope user/);
  const denied = readJ(settings).deniedMcpServers;
  assert.deepEqual(denied[0], { serverUrl: "https://blocked.test/*" });
  assert.ok(denied.some((d: { serverName?: string }) => d.serverName === "cc-user"));
  assert.ok(!denied.some((d: { serverName?: string }) => d.serverName === "omp-user"), "Claude Code never loads omp's own servers");
  assert.equal(readJ(settings).model, "opus");
  assert.equal(readFileSync(claudeJsonPath, "utf8"), claudeJsonBefore, "~/.claude.json is only read");
  assert.match(setup.setupStatus()[1], /^claude: set up .* installed/);

  const u = runSetup("claude", { env, undo: true });
  assert.equal(u.ok, true, u.lines.join("\n"));
  assert.deepEqual(readJ(settings), { model: "opus", deniedMcpServers: [{ serverUrl: "https://blocked.test/*" }] });
  assert.match(readFileSync(fake.log, "utf8"), /plugin uninstall context-zero@context-zero --scope user\nplugin marketplace remove context-zero/);

  // a settings file that isn't plain JSON is refused, not rewritten
  writeFileSync(settings, '{\n  // mine\n  "model": "opus"\n}\n');
  assert.throws(() => runSetup("claude", { env, install: false }), /not plain JSON/);
  assert.equal(readFileSync(settings, "utf8"), '{\n  // mine\n  "model": "opus"\n}\n');
  rmSync(settings);

  // created from scratch → undo removes the key it created
  runSetup("claude", { env, install: false });
  assert.ok(readJ(settings).deniedMcpServers.length > 0);
  runSetup("claude", { env, undo: true, install: false });
  assert.deepEqual(readJ(settings), {});
});

test("setup: harness CLI missing or install failing → config left alone; list helpers", () => {
  const env = { ...process.env, PATH: "/nonexistent" };
  const before = readFileSync(join(home, ".omp/agent/mcp.json"), "utf8");
  const r = runSetup("omp", { env });
  assert.equal(r.ok, false);
  assert.ok(r.lines.some((l) => /omp is not on PATH, so nothing was changed/.test(l)));
  assert.ok(r.lines.some((l) => /^ {2}omp plugin link /.test(l)));
  assert.equal(readFileSync(join(home, ".omp/agent/mcp.json"), "utf8"), before);
  const failing = setup.runSetup("omp", { cwd: project, env: { ...process.env, PATH: `${fakeCli("omp", '{"npm":[]}').bin}:${process.env.PATH}` }, dryRun: false, undo: false, install: true, run: (argv: string[]) => (argv.includes("link") ? { code: 1, stdout: "", stderr: "boom" } : { code: 0, stdout: '{"npm":[]}', stderr: "" }) });
  assert.equal(failing.ok, false);
  assert.match(failing.lines.join("\n"), /failed \(exit 1\): boom[\s\S]*MCP config was left alone/);
  assert.equal(readFileSync(join(home, ".omp/agent/mcp.json"), "utf8"), before);
  assert.equal(existsSync(setup.stateFile("omp")), false);
  assert.deepEqual(setup.applyList(["a"], "names", ["a", "b"]), { list: ["a", "b"], added: ["b"] });
  assert.deepEqual(setup.removeFromList([{ serverName: "a" }, { serverName: "b", note: "user's" }], "serverName", ["a", "b"]), {
    list: [{ serverName: "b", note: "user's" }],
    removed: ["a"],
  });
});

test("cli: coz setup --dry-run and bad harness", () => {
  const nodeOnly = join(tmp, "node-only-bin"); // PATH with node and nothing else: no real omp or claude
  mkdirSync(nodeOnly, { recursive: true });
  if (!existsSync(join(nodeOnly, "node"))) symlinkSync(process.execPath, join(nodeOnly, "node"));
  const run = (args: string[]) =>
    spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...args], { cwd: project, env: { ...process.env, PATH: nodeOnly }, encoding: "utf8" });
  const r = run(["setup", "claude", "--dry-run", "--no-install"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /would add to deniedMcpServers/);
  const missing = run(["setup", "claude"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /claude is not on PATH, so nothing was changed/);
  assert.equal(run(["setup", "cursor"]).status, 2);
});

// ---------- Claude Code hooks ----------

const seedCatalog = (server: string, tools: { name: string; destructive?: boolean }[]) => {
  const def = loadServers(project, process.env).servers.find((s) => s.name === server)!;
  writeCatalog({
    v: 1,
    id: def.id,
    name: def.name,
    status: "ok",
    checkedAt: Date.now(),
    fetchedAt: Date.now(),
    tools: tools.map((t) => ({ name: t.name, annotations: t.destructive ? { destructiveHint: true } : { readOnlyHint: true } })),
  });
};

test("hook pre-tool-use: asks for destructive or unknown coz calls only", () => {
  seedCatalog("cc-user", [{ name: "delete_thing", destructive: true }, { name: "list_things" }]);
  const ask = (command: string) => hooks.preToolUse({ tool_name: "Bash", cwd: project, tool_input: { command } });
  const out = ask("coz cc-user.delete_thing --id 3");
  assert.equal(out?.hookSpecificOutput.permissionDecision, "ask");
  assert.match(String(out?.hookSpecificOutput.permissionDecisionReason), /cc-user\.delete_thing/);
  assert.equal(ask("coz call cc-user.list_things | jq ."), undefined);
  assert.equal(ask("coz cc-user.no_such_tool"), undefined, "a call that will fail anyway");
  assert.equal(ask("coz nope.thing"), undefined, "unknown server");
  assert.match(String(ask("coz omp-user.anything")?.hookSpecificOutput.permissionDecisionReason), /hints unknown/, "no cached catalog");
  assert.equal(ask("coz omp-proj.anything"), undefined, "untrusted project server: coz refuses the call itself");
  assert.equal(ask("ls -la"), undefined);
  assert.equal(hooks.preToolUse({ tool_name: "Bash", cwd: project, tool_input: { command: "coz cc-user.delete_thing" } }, { ...process.env, COZ_CONFIRM: "off" }), undefined);
});

test("hook session-start: <coz> section with servers and Read-tool image guidance", () => {
  const out = hooks.sessionStart({ cwd: project, source: "startup" });
  const ctx = String(out.hookSpecificOutput.additionalContext);
  assert.equal(out.hookSpecificOutput.hookEventName, "SessionStart");
  assert.match(ctx, /^<coz>\n/);
  assert.match(ctx, /cc-user/);
  assert.match(ctx, /omp-proj \(untrusted\)/);
  assert.match(ctx, /Read tool/);
  assert.ok(ctx.length < 10_000, "Claude Code caps additionalContext at 10,000 chars");
});

test("hook post-tool-use: guards oversized coz output, points at saved images, ignores the rest", () => {
  const big = "x".repeat(50_000);
  const out = hooks.postToolUse({ tool_name: "Bash", tool_input: { command: "coz cc-user.list_things" }, tool_response: { stdout: big, stderr: "", interrupted: false, isImage: false } });
  const updated = out?.hookSpecificOutput.updatedToolOutput as { stdout: string; stderr: string; interrupted: boolean; isImage: boolean };
  assert.ok(updated.stdout.length < 11_000);
  assert.equal(updated.interrupted, false);
  const saved = updated.stdout.match(/full output: (\S+)\./)?.[1];
  assert.ok(saved && readFileSync(saved, "utf8") === big);
  assert.equal(hooks.postToolUse({ tool_name: "Bash", tool_input: { command: "cat big.txt" }, tool_response: { stdout: big } }), undefined);
  const persisted = { stdout: big, persistedOutputPath: "/x/tool-results/a.txt", persistedOutputSize: 50_000 };
  assert.equal(hooks.postToolUse({ tool_name: "Bash", tool_input: { command: "coz a.b" }, tool_response: persisted }), undefined, "Claude Code already persisted it");
  assert.equal(hooks.postToolUse({ tool_name: "Bash", tool_input: { command: "coz ls" }, tool_response: { stdout: "small" } }), undefined);

  const img = join(ensurePrivateDir(OUT_DIR), "shot.png");
  writeFileSync(img, "png-bytes");
  const withImg = hooks.postToolUse({ tool_name: "Bash", tool_input: { command: "coz fx.image" }, tool_response: { stdout: `[image: ${img}]` } });
  assert.match(String(withImg?.hookSpecificOutput.additionalContext), /Read tool/);
  assert.equal(withImg?.hookSpecificOutput.updatedToolOutput, undefined);
  const outside = join(tmp, "elsewhere.png");
  writeFileSync(outside, "png");
  assert.equal(hooks.postToolUse({ tool_name: "Bash", tool_input: { command: "coz fx.image" }, tool_response: { stdout: `[image: ${outside}]` } }), undefined, "only coz's own output dir");
});

test("cli: coz hook claude reads stdin JSON and never fails the hook", () => {
  const run = (args: string[], input: string) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...args], { cwd: project, env: process.env, input, encoding: "utf8" });
  const r = run(["hook", "claude", "pre-tool-use"], JSON.stringify({ tool_name: "Bash", cwd: project, tool_input: { command: "coz cc-user.delete_thing" } }));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "ask");
  const bad = run(["hook", "claude", "pre-tool-use"], "{not json");
  assert.equal(bad.status, 0);
  assert.equal(bad.stdout, "");
  assert.equal(run(["hook", "claude", "nope"], "{}").status, 2);
});

test("claude plugin files: manifest, hooks, and the bin wrapper resolve to this package's coz", () => {
  const hooksJson = readJ(join(ROOT, "claude/hooks/hooks.json")).hooks;
  for (const [event, arg] of [["SessionStart", "session-start"], ["PreToolUse", "pre-tool-use"], ["PostToolUse", "post-tool-use"]]) {
    const h = hooksJson[event][0].hooks[0];
    assert.equal(h.command, "${CLAUDE_PLUGIN_ROOT}/bin/coz");
    assert.deepEqual(h.args, ["hook", "claude", arg]);
    assert.ok(hooks.claudeHooks[arg]);
  }
  assert.equal(readJ(join(ROOT, ".claude-plugin/marketplace.json")).plugins[0].source, "./claude");
  const r = spawnSync(join(ROOT, "claude/bin/coz"), ["help"], { env: { ...process.env, PATH: `${process.execPath.replace(/\/node$/, "")}:/usr/bin:/bin` }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /coz setup omp\|claude/);
});

// ---------- omp extension ----------

type Handler = (e: unknown, ctx: unknown) => Promise<unknown>;

const mockOmp = (exec: (args: string[]) => { code: number; stdout: string; stderr?: string }, tools: { name: string; mcpServerName?: string }[] = []) => {
  const handlers = new Map<string, Handler>();
  const commands = new Map<string, { handler: (a: string, c: unknown) => Promise<void> }>();
  const calls: string[][] = [];
  const api = {
    on: (event: string, h: Handler) => handlers.set(event, h),
    exec: async (_cmd: string, args: string[]) => (calls.push(args), { stderr: "", ...exec(args) }),
    registerCommand: (name: string, def: { handler: (a: string, c: unknown) => Promise<void> }) => commands.set(name, def),
    getAllTools: () => tools,
  };
  return { api, handlers, commands, calls };
};

const lsRows = [
  { name: "linear", status: "ok", tools: 3, kind: "http", scope: "global", source: "x", enabled: true },
  { name: "notion", status: "auth", tools: 0, kind: "http", scope: "global", source: "x", enabled: true },
];

const ompExec = (args: string[]) => {
  if (args[0] === "ls") return { code: 0, stdout: lsRows.map((r) => JSON.stringify(r)).join("\n") };
  if (args[0] === "info" && args[1] === "linear.delete_issue") return { code: 0, stdout: JSON.stringify({ annotations: { destructiveHint: true } }) };
  if (args[0] === "info" && args[1] === "linear.list_issues") return { code: 0, stdout: JSON.stringify({ annotations: { readOnlyHint: true } }) };
  return { code: 2, stdout: "" };
};

const ui = (answers: { confirm?: boolean } = {}) => {
  const seen = { notify: [] as string[], confirm: [] as string[] };
  return {
    seen,
    ctx: {
      cwd: project,
      hasUI: true,
      mode: "tui",
      ui: {
        select: async () => undefined,
        confirm: async (title: string) => (seen.confirm.push(title), answers.confirm ?? false),
        notify: (m: string) => seen.notify.push(m),
      },
    },
  };
};

test("omp extension: system prompt gets the coz section and loses omp's skill catalog", async () => {
  const m = mockOmp(ompExec);
  await omp.default(m.api as never);
  assert.ok(m.commands.has("coz"));
  const { ctx } = ui();
  await m.handlers.get("session_start")!({}, ctx);
  const base = ["You are omp.", "⁂ Runtime\n# Skills & Rules\nMatching skill → MUST read skill://<name> first.\n<skills>\n- pdf: Read PDFs\n- git: Use git\n</skills>\n\n# Internal URLs\n"];
  const r = (await m.handlers.get("before_agent_start")!({ systemPrompt: base, reason: "prompt" }, ctx)) as { systemPrompt: string[] };
  assert.equal(r.systemPrompt.length, 3);
  assert.doesNotMatch(r.systemPrompt[1], /<skills>/);
  assert.match(r.systemPrompt[1], /# Internal URLs/);
  assert.match(r.systemPrompt[2], /^<coz>\ncoz is the gateway to MCP servers \(linear, notion \(auth\)\)/);
  assert.match(r.systemPrompt[2], /attached for you to see/);
  const again = (await m.handlers.get("before_agent_start")!({ systemPrompt: r.systemPrompt }, ctx)) as { systemPrompt: string[] };
  assert.deepEqual(again.systemPrompt, r.systemPrompt, "re-entry (omp retries preparation) is stable");
});

test("omp extension: warns once when omp also loads MCP servers coz serves", async () => {
  const m = mockOmp(ompExec, [{ name: "mcp__linear_list", mcpServerName: "linear" }, { name: "bash" }, { name: "mcp__other_x", mcpServerName: "other" }]);
  await omp.default(m.api as never);
  const { ctx, seen } = ui();
  await m.handlers.get("session_start")!({}, ctx);
  await m.handlers.get("before_agent_start")!({ systemPrompt: [] }, ctx);
  await m.handlers.get("before_agent_start")!({ systemPrompt: [] }, ctx);
  assert.equal(seen.notify.length, 1);
  assert.match(seen.notify[0], /\(linear\).*coz setup omp/);
});

test("omp extension: confirms destructive calls (explicit and implicit), blocks on decline", async () => {
  const m = mockOmp(ompExec);
  await omp.default(m.api as never);
  const declined = ui({ confirm: false });
  const r = (await m.handlers.get("tool_call")!({ toolName: "bash", input: { command: "coz linear.delete_issue LIN-1" } }, declined.ctx)) as { block?: boolean };
  assert.equal(r?.block, true);
  assert.match(declined.seen.confirm[0], /linear\.delete_issue/);
  const ok = ui({ confirm: true });
  assert.equal(await m.handlers.get("tool_call")!({ toolName: "bash", input: { command: "coz call linear.delete_issue LIN-1" } }, ok.ctx), undefined);
  const quiet = ui();
  assert.equal(await m.handlers.get("tool_call")!({ toolName: "bash", input: { command: "coz linear.list_issues | jq ." } }, quiet.ctx), undefined);
  assert.equal(quiet.seen.confirm.length, 0);
  assert.equal(m.calls.filter((a) => a[0] === "info" && a[1] === "linear.delete_issue").length, 1, "hint lookups are cached");
});

test("omp extension: context guard and image attachment on top-level coz bash results", async () => {
  const m = mockOmp(ompExec);
  await omp.default(m.api as never);
  const big = "y".repeat(40_000);
  const res = (command: string, text: string, extra: Record<string, unknown> = {}) =>
    m.handlers.get("tool_result")!({ toolName: "bash", input: { command }, content: [{ type: "text", text }], isError: false, ...extra }, ui().ctx) as Promise<
      { content: { type: string; text?: string; data?: string }[] } | undefined
    >;
  const g = await res("coz linear.list_issues", big);
  assert.ok(g && g.content[0].text!.length < 11_000);
  assert.match(g!.content[0].text!, /coz guard: .* full output: /);
  assert.equal(await res("cat big", big), undefined);
  assert.equal(await res("coz linear.list_issues", big, { parentToolCallId: "eval-1" }), undefined, "nested eval calls: the script filters");
  const img = join(ensurePrivateDir(OUT_DIR), "omp.png");
  writeFileSync(img, "png!");
  const withImg = await res("coz fx.image", `[image: ${img}]`);
  assert.equal(withImg?.content[1].type, "image");
  assert.equal(withImg?.content[1].data, Buffer.from("png!").toString("base64"));
});

test("omp extension: stripSkills and duplicateMcpServers are pure", () => {
  assert.deepEqual(omp.stripSkills(["a", "x\nMatching skill → MUST read skill://<name> first.\n<skills>\n- s: d\n</skills>\ny"]), ["a", "x\ny"]);
  assert.deepEqual(omp.duplicateMcpServers([{ name: "t", mcpServerName: "b" }, { name: "u", mcpServerName: "a" }, { name: "v", mcpServerName: "b" }], new Set(["a", "b"])), ["a", "b"]);
});

// ---------- setup: only servers coz serves with the same definition ----------

const plan = await import("../src/setup-plan.ts");
const claudeEnv = await import("../src/claude-env.ts");

/** An isolated pair of configs: coz's own (via PI_CODING_AGENT_DIR) and Claude Code's (via CLAUDE_CONFIG_DIR). */
const planFixture = (name: string, cozServers: unknown, claudeJson: unknown) => {
  const d = join(tmp, `plan-${name}`);
  write(join(d, "pi/mcp.json"), { mcpServers: cozServers });
  write(join(d, "cc/.claude.json"), claudeJson);
  mkdirSync(join(d, "work/.git"), { recursive: true });
  return { cwd: join(d, "work"), env: { ...process.env, PI_CODING_AGENT_DIR: join(d, "pi"), CLAUDE_CONFIG_DIR: join(d, "cc") } };
};

test("setup plan: a case-insensitive name match with a different definition is a conflict, not denied", () => {
  const f = planFixture(
    "conflict",
    { notion: { url: "https://mcp.notion.com/mcp" }, linear: { url: "https://mcp.linear.app/mcp/" }, gh: { command: "gh-mcp", args: ["--a"] } },
    {
      mcpServers: {
        Notion: { type: "sse", url: "https://mcp.notion.com/sse" }, // coz can't serve SSE: Claude keeps it
        Linear: { type: "http", url: "https://MCP.linear.app/mcp" }, // same server, other spelling: denied
        gh: { command: "gh-mcp", args: ["--b"] }, // same name, other command line: kept
        own: { command: "only-claude" }, // coz reads ~/.claude.json too, so it serves this exact definition
      },
    },
  );
  const p = plan.planDisable("claude", f.cwd, f.env);
  assert.deepEqual(p.names, ["Linear", "own"]);
  const notes = p.notes.join("\n");
  assert.match(notes, /left on in Claude Code: "Notion"\. .*\.claude\.json \(user scope\) has "Notion" as sse https:\/\/mcp\.notion\.com\/sse, which coz can't serve, coz serves http https:\/\/mcp\.notion\.com\/mcp/);
  assert.match(notes, /"gh"\. .* has "gh" as stdio gh-mcp --b, coz serves stdio gh-mcp --a/);
  assert.equal(p.notes.length, 2, "one line per name");
  assert.doesNotMatch(notes, /"own"/);
  assert.equal(plan.planDisable("claude", f.cwd, { ...f.env, CLAUDE_CONFIG_DIR: join(tmp, "plan-none") }).names.length, 0, "coz doesn't serve it → not denied");
});

test("setup plan: a name is denied only if every context's definition is one coz serves", () => {
  const f = planFixture(
    "contexts",
    { db: { command: "db-mcp" }, api: { url: "https://api.test/mcp" } },
    {
      mcpServers: { db: { command: "db-mcp" }, api: { url: "https://api.test/mcp" } },
      // another project's local scope: coz serves the same definition there, so it doesn't block db
      projects: { "/other-proj": { mcpServers: { db: { command: "db-mcp", args: ["--staging"] } } } },
    },
  );
  assert.deepEqual(plan.planDisable("claude", f.cwd, f.env).names, ["api", "db"]);
  // in this project coz serves its own (untrusted) .pi/mcp.json db, Claude loads the user one: db stays on everywhere
  write(join(f.cwd, ".pi/mcp.json"), { mcpServers: { db: { command: "db-mcp", args: ["--pi"] } } });
  const p = plan.planDisable("claude", f.cwd, f.env);
  assert.deepEqual(p.names, ["api"]);
  assert.match(p.notes.join("\n"), /"db"\. coz serves it in 2 of 3 places .* not in: .*work\. coz won't run "db" until you approve it/);
  // omp: the same rule against omp's files, identity rule identical
  write(join(f.env.PI_CODING_AGENT_DIR, "../omp-home/.omp/agent/mcp.json"), {});
  const o = plan.planDisable("omp", f.cwd, f.env).names;
  assert.ok(o.includes("api") && !o.includes("db"), o.join());
});

test("serverIdentity: transport + endpoint; URL case/trailing slash and headers don't matter", async () => {
  const { serverIdentity } = await import("../src/config.ts");
  const id = (kind: "http" | "stdio", url?: string, command?: string, args: string[] = []) => serverIdentity({ kind, url, command, args });
  assert.equal(id("http", "https://A.test/mcp/"), id("http", "https://a.test/mcp"));
  assert.notEqual(id("http", "https://a.test/mcp"), id("http", "https://a.test/sse"));
  assert.notEqual(id("http", "https://a.test/mcp?x=1"), id("http", "https://a.test/mcp?x=2"));
  assert.notEqual(id("stdio", undefined, "a", ["b c"]), id("stdio", undefined, "a", ["b", "c"]));
});

// ---------- setup: Claude Code's config dir ----------

const script = (dir: string, name: string, body: string): string => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, name), 0o755);
  return join(dir, name);
};

test("claude target: CLAUDE_CONFIG_DIR honored; wrappers that set it (directly or via exec) are detected", () => {
  const alt = join(tmp, "cc-alt");
  assert.equal(claudeEnv.claudeTarget({ ...process.env, CLAUDE_CONFIG_DIR: alt }).dir, alt);
  assert.equal(claudeEnv.claudeTarget({ ...process.env }).env.CLAUDE_CONFIG_DIR, undefined);
  assert.equal(claudeEnv.claudeTarget({ ...process.env, CLAUDE_CONFIG_DIR: alt }, join(home, ".claude")).env.CLAUDE_CONFIG_DIR, undefined, "--claude-config-dir ~/.claude = Claude's default layout");

  const w = join(tmp, "wrap1");
  script(join(w, "lib"), "account-exec", 'export CLAUDE_CONFIG_DIR="$HOME/.accounts/$1"\nexec /usr/bin/true');
  script(w, "claude", `exec ${join(w, "lib/account-exec")} claude "$@"`); // like omarchy's dispatcher
  const env = { ...process.env, PATH: `${w}:/usr/bin:/bin` };
  assert.deepEqual(claudeEnv.detectClaudeWrapper(env), { path: join(w, "claude"), setBy: join(w, "lib/account-exec") });
  const t = claudeEnv.claudeTarget(env);
  assert.match(t.refuse ?? "", /wrapper that sets CLAUDE_CONFIG_DIR[\s\S]*Nothing was changed[\s\S]*--claude-config-dir/);
  assert.equal(claudeEnv.claudeTarget(env, alt).refuse, undefined, "an explicit choice is accepted");
  assert.equal(claudeEnv.claudeTarget({ ...env, CLAUDE_CONFIG_DIR: alt }).refuse, undefined);

  const plain = join(tmp, "wrap-plain");
  script(plain, "claude", "exec node /opt/claude/cli.js \"$@\"");
  assert.equal(claudeEnv.detectClaudeWrapper({ PATH: plain }), undefined);
  assert.deepEqual(claudeEnv.execTargets('exec -a x "$bin" "$@"\nexec /a/b c\nfoo; exec ./rel'), ["/a/b", "./rel"]);
  script(plain, "claude", 'echo "${CLAUDE_CONFIG_DIR:-default}"; exec node cli.js');
  assert.equal(claudeEnv.detectClaudeWrapper({ PATH: plain }), undefined, "reading the variable isn't setting it");
  script(plain, "claude", 'v="CLAUDE_CONFIG_DIR"; export "$v=$HOME/x"; exec node cli.js');
  assert.ok(claudeEnv.detectClaudeWrapper({ PATH: plain }), "indirect export (named as a string)");
  assert.equal(claudeEnv.installedConfigDir([{ id: "context-zero@context-zero", installPath: "/x/acct/plugins/cache/context-zero/context-zero/abc" }], "context-zero@context-zero", {}), "/x/acct");
  assert.equal(claudeEnv.installedConfigDir([], "context-zero@context-zero", {}), undefined);
});

/** A fake claude that installs into $CLAUDE_CONFIG_DIR, or into `forced` (a wrapper we couldn't see through). */
const fakeClaude = (name: string, forced?: string): { bin: string; log: string } => {
  const dir = join(tmp, `bin-claude-${name}`);
  const log = join(tmp, `claude-${name}.log`);
  const state = join(tmp, `claude-${name}.installed`);
  const cfg = forced ? `'${forced}'` : '"${CLAUDE_CONFIG_DIR:-$HOME/.claude}"';
  script(
    dir,
    "claude",
    [
      `echo "CCD=\${CLAUDE_CONFIG_DIR:-unset} $*" >> '${log}'`,
      'case "$*" in',
      `  "plugin install"*) touch '${state}' ;;`,
      `  "plugin uninstall"*) rm -f '${state}' ;;`,
      `  "plugin list --json") if [ -f '${state}' ]; then echo "[{\\"id\\":\\"context-zero@context-zero\\",\\"installPath\\":\\"${"$"}{CFG}/plugins/cache/context-zero/context-zero/v\\"}]"; else echo '[]'; fi ;;`,
      '  *"list --json"*) echo "[]" ;;',
      "esac",
    ]
      .join("\n")
      .replace("${CFG}", cfg.replace(/^'|'$/g, "")),
  );
  return { bin: dir, log };
};

test("setup claude: acts on CLAUDE_CONFIG_DIR; undo uses the recorded dir; a mismatched install is rolled back", () => {
  const alt = join(tmp, "cc-acct");
  write(join(alt, ".claude.json"), { mcpServers: { "acct-srv": { command: "acct" } } });
  const fake = fakeClaude("alt");
  const env = { ...process.env, PATH: `${fake.bin}:${process.env.PATH}`, CLAUDE_CONFIG_DIR: alt };
  const homeSettings = join(home, ".claude/settings.json");
  const homeBefore = existsSync(homeSettings) ? readFileSync(homeSettings, "utf8") : undefined;
  const r = runSetup("claude", { env, install: true });
  assert.equal(r.ok, true, r.lines.join("\n"));
  assert.ok(readJ(join(alt, "settings.json")).deniedMcpServers.some((d: { serverName: string }) => d.serverName === "acct-srv"));
  assert.equal(existsSync(homeSettings) ? readFileSync(homeSettings, "utf8") : undefined, homeBefore, "~/.claude untouched");
  assert.match(readFileSync(fake.log, "utf8"), new RegExp(`CCD=${alt} plugin install`));
  // undo without the env var still acts on the directory setup used
  const { CLAUDE_CONFIG_DIR: _x, ...noCcd } = env;
  const u = runSetup("claude", { env: noCcd, undo: true });
  assert.equal(u.ok, true, u.lines.join("\n"));
  assert.equal(readJ(join(alt, "settings.json")).deniedMcpServers, undefined);
  assert.match(readFileSync(fake.log, "utf8"), new RegExp(`CCD=${alt} plugin uninstall`));

  // the claude on PATH installs somewhere else (a wrapper coz couldn't detect): roll back, write nothing
  const elsewhere = join(tmp, "cc-elsewhere");
  const sneaky = fakeClaude("sneaky", elsewhere);
  const env2 = { ...process.env, PATH: `${sneaky.bin}:${process.env.PATH}` };
  const before = existsSync(homeSettings) ? readFileSync(homeSettings, "utf8") : undefined;
  const m = runSetup("claude", { env: env2 });
  assert.equal(m.ok, false);
  assert.match(m.lines.join("\n"), /rolling back:\nrun: claude plugin uninstall [\s\S]*marketplace remove/);
  assert.match(m.lines.join("\n"), new RegExp(`installed the plugin under ${elsewhere}[\\s\\S]*--claude-config-dir ${elsewhere}`));
  assert.equal(existsSync(homeSettings) ? readFileSync(homeSettings, "utf8") : undefined, before);
  assert.equal(existsSync(setup.stateFile("claude")), false);
});

test("cli: coz setup claude refuses behind a CLAUDE_CONFIG_DIR wrapper, accepts --claude-config-dir", () => {
  const w = join(tmp, "wrap-cli");
  script(w, "claude", 'CLAUDE_CONFIG_DIR="$HOME/.acct" exec /usr/bin/true "$@"');
  if (!existsSync(join(w, "node"))) symlinkSync(process.execPath, join(w, "node"));
  const run = (args: string[]) =>
    spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...args], { cwd: project, env: { ...process.env, PATH: w }, encoding: "utf8" });
  const r = run(["setup", "claude", "--dry-run"]);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /is a wrapper that sets CLAUDE_CONFIG_DIR/);
  const ok = run(["setup", "claude", "--dry-run", "--no-install", "--claude-config-dir", join(tmp, "cc-chosen")]);
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  assert.match(ok.stdout, new RegExp(`${join(tmp, "cc-chosen")}/settings\\.json|nothing to turn off`));
});

// ---------- dropped <coz> section ----------

test("dropWatch: missing section in the prompt or the payload warns once per session", () => {
  const warned: string[] = [];
  const w = (m: string) => warned.push(m);
  const d = harness.dropWatch("use sections");
  d.prompt(["base", harness.wrapSection("coz text")], w);
  d.payload({ tools: [{ type: "function", function: { name: "bash" } }], messages: [{ role: "system", content: "<coz>\nx" }] }, w);
  assert.equal(warned.length, 0);
  d.prompt("You are a pirate.", w);
  d.prompt("You are a pirate.", w);
  assert.equal(warned.length, 1);
  assert.match(warned[0], /missing from this session's system prompt[\s\S]*use sections/);
  d.reset();
  d.prompt("<coz>ok</coz>", w);
  d.payload({ tools: [{ name: "Bash" }], system: [{ type: "text", text: "rewritten" }] }, w);
  assert.equal(warned.length, 2);
  assert.match(warned[1], /before_provider_request/);
  // a later extension editing the payload in place: seen when the response arrives
  d.reset();
  const later = { tools: [{ name: "bash" }], system: "<coz>\nx" };
  d.payload(later, w);
  later.system = "rewritten in place";
  d.responded(w);
  assert.equal(warned.length, 3);
  // not an agent turn, or no system prompt in this request: no verdict
  assert.equal(harness.payloadKeepsCoz({ messages: [{ role: "system", content: "title this" }] }), "unknown");
  assert.equal(harness.payloadKeepsCoz({ tools: [{ name: "bash" }], input: [{ role: "user", content: "hi" }] }), "unknown");
  assert.equal(harness.payloadKeepsCoz({ tools: [{ functionDeclarations: [{ name: "bash" }] }], systemInstruction: { parts: [{ text: "<coz>" }] } }), "yes");
  assert.equal(harness.payloadKeepsCoz({ tools: [{ type: "function", name: "bash" }], instructions: "nope" }), "no");
});

test("omp extension: warns when another extension's prompt override dropped <coz>", async () => {
  const m = mockOmp(ompExec);
  await omp.default(m.api as never);
  const { ctx, seen } = ui();
  await m.handlers.get("session_start")!({}, ctx);
  const r = (await m.handlers.get("before_agent_start")!({ systemPrompt: ["base"] }, ctx)) as { systemPrompt: string[] };
  await m.handlers.get("agent_start")!({}, { ...ctx, getSystemPrompt: () => r.systemPrompt });
  assert.equal(seen.notify.length, 0);
  await m.handlers.get("agent_start")!({}, { ...ctx, getSystemPrompt: () => ["Fresh prompt from a later extension"] });
  assert.equal(seen.notify.length, 1);
  assert.match(seen.notify[0], /<coz> section is missing/);
  assert.equal(await m.handlers.get("before_provider_request")!({ payload: { tools: [{ name: "bash" }], system: "x" } }, ctx), undefined, "never modifies the payload");
});

test("pi extension: warns when the final prompt or the request lacks <coz>", async () => {
  const pi = await import("../pi/index.ts");
  const handlers = new Map<string, Handler>();
  const api = {
    on: (event: string, h: Handler) => handlers.set(event, h),
    exec: async (_c: string, args: string[]) => ({ stderr: "", killed: false, ...ompExec(args) }),
    registerCommand: () => {},
  };
  pi.default(api as never);
  const notes: string[] = [];
  const ctx = { cwd: project, hasUI: true, ui: { notify: (m: string) => notes.push(m) } };
  await handlers.get("session_start")!({}, ctx);
  const o = { skills: [{ name: "s" }], sections: {} as Record<string, string> };
  await handlers.get("before_agent_start")!({ systemPromptOptions: o }, ctx);
  assert.match(o.sections.coz, /^coz is the gateway/);
  await handlers.get("agent_start")!({}, { ...ctx, getSystemPrompt: () => `x\n<coz>\n${o.sections.coz}\n</coz>` });
  assert.equal(notes.length, 0);
  await handlers.get("agent_start")!({}, { ...ctx, getSystemPrompt: () => "forced by another extension" });
  assert.equal(notes.length, 1);
  assert.match(notes[0], /forceSystemPrompt replaces everything/);
});
