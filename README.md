<p align="center"><img src="assets/mascot.png" width="220" alt="Context Zero mascot: a cute ghost shaped like a zero"></p>

<h1 align="center">Context Zero</h1>

<p align="center">Every MCP server and agent skill behind one Unix CLI, <code>coz</code>, at near-zero context cost.</p>

Agents drive `coz` through `bash`, so no MCP tool declarations or skill lists sit in the model's
context. The agent finds what it needs by searching, a page at a time. The prompt cost is about
250 tokens, and it stays the same however many servers you add.

```
coz search 'create issue'                 # ranked tools + skills (fuzzy, synonyms, filters), paginated
coz linear.save_issue --help              # compact signature and usage line
coz linear.list_issues --assignee me --limit 5 | jq -c '.issues[] | {title, url}'
coz linear.get_issue LIN-123              # required params by position
coz notion.create_page --title Report --content @report.md   # file contents, no escaping
git diff | coz linear.save_comment LIN-123 --body @-         # stdin into one field
coz skill show pdf-tools                  # load a skill's instructions
```

## Install

Requires Node.js 24 or newer, which runs the TypeScript sources directly, with no build step.

**As a Pi package** (includes the extension and bundled `coz` CLI):

```sh
pi install npm:@sepehr500/context-zero
```

Or install directly from GitHub:

```sh
pi install git:github.com/sepehr500/context-zero
```

Disable Pi's built-in MCP extension (via `pi config` or `"-builtin:mcp"` in `extensions` in `~/.pi/agent/settings.json`) so MCP servers aren't loaded twice.

**For oh-my-pi (omp)** (see [omp](#oh-my-pi-omp) below):

```sh
npm install -g @sepehr500/context-zero
coz setup omp            # links the extension into omp and turns off omp's own loading of those servers
```

**For Claude Code** (see [Claude Code](#claude-code) below):

```sh
npm install -g @sepehr500/context-zero
coz setup claude         # installs the plugin and turns off Claude Code's own loading of those servers
```

Both accept `--dry-run` (print what would change) and `--undo`.

**Standalone CLI** (for use outside Pi):

```sh
npm install -g @sepehr500/context-zero
coz ls                                   # reads your existing mcpServers configs
```

**From source:**

```sh
git clone https://github.com/sepehr500/context-zero && cd context-zero
npm ci --omit=dev
ln -s "$PWD/bin/coz" ~/.local/bin/coz    # any directory on your PATH
coz ls                                   # reads your existing mcpServers configs
```

## Tool arguments

`call` is optional, since only tool ids contain a dot. Arguments are read against the tool's schema:

| Form | Meaning |
|---|---|
| `<value>` | fills the next required parameter not given by name |
| `--name value`, `--name=value`, `name=value` | converted to the parameter's declared type |
| `--flag` / `--no-flag` | booleans |
| `--tag a --tag b`, `--tag a,b`, `tag+=c` | arrays |
| `name:=<json>` | raw JSON |
| `a.b=v`, `--a.b v` | nested objects |
| `name=@path`, `name:=@file.json`, `name=@-` | a file's contents, a file parsed as JSON, stdin |
| `name=@@x` | a literal value starting with `@` |
| `--args '<json>'` or `-` | a whole JSON object, from the flag or from stdin |
| `-- …` | everything after this is positional values |

- **Repairing arguments.** Names match regardless of case and separators, so `--order-by` and
  `order_by` both become `orderBy`. Values that arrive as JSON are converted too: `"5"` → `5`,
  `"a,b"` → `["a","b"]`, `"true"` → `true`. For union types such as `string | string[]` (common in
  Python servers), structured input wins: `--metrics Cost` sends `["Cost"]`, and JSON text is sent
  parsed. These are applied only when the mapping is unambiguous.
- **Unknown names are rejected** with a "did you mean" suggestion instead of being sent to a server
  that would ignore them. `--loose` sends them anyway.
- **Flag names shared with coz.** When a tool parameter has the same name as an coz flag
  (`--timeout`, `--args`, …), the flag goes to the tool if it has a value, or if the parameter is a
  boolean.

## Design

- **Daemon + thin client.** The client parses arguments, ranks, and formats, and it starts in about 90 ms.
  A per-user daemon (started on first use, exits after 30 min idle) holds the MCP connections. That
  keeps stdio servers warm and their sessions alive, and it makes loops and `xargs -P` cheap. It
  restarts automatically when the source changes.
- **Pure Unix output.** stdout carries only data. Footers, hints, and progress go to stderr.
  - Structured results print as JSON. JSON text from servers is compacted, which saves tokens.
  - Images and blobs are written to files, and their paths are printed.
  - Exit codes: `0` ok · `1` tool error · `2` usage/not found · `3` sign-in or trust needed · `4` connection/timeout.
- **Bounded discovery.** `search`, `ls`, `res ls`, and `skill ls/show` are paginated by count *and* bytes.
  Cursors are tied to the query and the index version. `--all` turns paging off for pipes.
- **`call` never truncates**, because an intermediate pipeline stage needs all of its input. The Pi
  extension trims oversized output only where it would reach the model.

## Search

BM25 ranking across fields, with name matches weighted highest, then title, server, description,
parameters, and skill headings. On top of that:

- Identifiers are split, so `listIssues`, `list_issues`, and `list-issues` all match "list issues".
- Light stemming, prefix and typo expansion, and a small thesaurus (ticket→issue, remove→delete,
  create→save, …).
- A read-intent prior for queries without an action verb, and per-server diversity within the
  relevant band of results.

Query syntax: `server:linear,notion` `kind:tool|skill` `ro:true` `destructive:false` `param:cursor`
`"exact phrase"` `-exclude` `linear.*issue*` (glob on ids). `--regex` matches ids and descriptions.

## Configuration

coz reads existing MCP configs in the standard `mcpServers` format. Later entries win:

| scope | files |
|---|---|
| global | `~/.config/mcp/mcp.json`, `~/.claude.json` (Claude Code user scope), `~/.omp/agent/.mcp.json`, `~/.omp/agent/mcp.json`, `~/.pi/agent/mcp-adapter.json`, `~/.pi/agent/mcp.json`, `~/.config/coz/servers.json` |
| project (git root → cwd) | `.mcp.json`, `.pi/mcp.json`, `.omp/.mcp.json`, `.omp/mcp.json` |
| local (per project, user-owned) | `~/.claude.json` → `projects["<dir>"].mcpServers` (Claude Code local scope) |

- coz only reads these files. Their own enable lists (omp's `disabledServers`, Claude Code's
  `deniedMcpServers` and `/mcp` toggles) are left to those tools: use `coz enable|disable` for coz.
- `timeout` in omp and Claude Code files is in milliseconds (coz's own files use seconds). `CLAUDE_CONFIG_DIR`
  moves `~/.claude.json` and `~/.claude/skills` the way it does for Claude Code; `OMP_PROFILE` selects
  `~/.omp/profiles/<name>/agent`.
- Local-scope servers live in your home directory, so they are trusted like global ones.

- **Enable and disable** with `coz enable|disable <server> [--project]`. These choices are saved in
  `~/.config/coz/overrides.json`, never in the server's own config, which other MCP clients may share.
  A project choice beats a global one.
- **Project servers need trust.** Run `coz trust` at a terminal, or `/coz trust` in Pi. Trust is bound
  to a hash of the definition, so editing a definition revokes it.
- **HTTP servers use OAuth.** Run `coz auth login <server>`. Tokens are stored in
  `~/.config/coz/auth/` (mode 600) and refreshed automatically.
- **Values** support `${VAR}` and `${VAR:-default}` interpolation, plus `~/` expansion.

`~/.config/coz/config.json`:

```json
{ "skills": { "exclude": ["impeccable"], "roots": ["/extra/skills/dir"] } }
```

Skill roots are searched in this order, and the first skill with a given name wins:

1. Project, Pi-native: `.agents/skills`, `.pi/skills`
2. Project: `.claude/skills`, `.codex/skills`, `.omp/skills`
3. Global, Pi-native: `~/.pi/agent/skills`, `~/.agents/skills`
4. Global: `~/.claude/skills`, `~/.codex/skills`, `~/.omp/agent/skills`, then the extra `roots`

Skills with `disable-model-invocation: true` don't appear in search.

## Pi extension (`pi/`)

Install with `pi install npm:@sepehr500/context-zero` (or add a local checkout's `pi` directory to `extensions` in `~/.pi/agent/settings.json`), and disable Pi's built-in MCP extension:

```json
{ "extensions": ["-builtin:mcp"] }
```

The extension automatically puts its bundled `coz` binary on `PATH` inside Pi (override with `COZ_BIN`).

- **System prompt.** It replaces `<available_skills>` with a short `<coz>` section. It edits
  `systemPromptOptions` directly, so the prompt cache survives.
- **Skills.** It registers the skills Pi doesn't discover itself, so `/skill:name` keeps working.
- **Context guard.** When a top-level bash command runs `coz` and prints more than 10 KB, the model gets
  the head and tail plus the path to the full output (`COZ_GUARD_BYTES` sets the threshold). Codemode's
  nested calls get the whole output.
- **Images.** `[image: …]` results from coz become image attachments, so the model sees them. Only
  files in coz's private output directory are attached, at most 4 per result.
- **Confirmation.** It asks before `coz call` (or the implicit `coz server.tool`) runs a tool that declares
  `destructiveHint`, or one whose hints aren't cached yet (`COZ_CONFIRM=off` turns this off).
- **Dropped-section warning.** Another extension can drop the `<coz>` section by replacing the whole system
  prompt (returning a fresh `systemPrompt` from `before_agent_start`) or by rewriting the provider payload.
  Then the model doesn't know coz exists. The extension checks the prompt the run actually uses
  (`ctx.getSystemPrompt()` at `agent_start`) and the request payload (`before_provider_request`, checked
  again at `after_provider_response` for in-place edits by extensions loaded later), and warns once per
  session, naming the likely cause. It never changes either. Not detectable: a later extension returning a
  brand-new payload object.
- **`/coz` panel:** a popup server manager like Pi's `/mcp`, floating over the transcript. Servers that need attention come first. For each server you can:
  - sign in (opens the browser; esc cancels) or sign out
  - trust a project server
  - reconnect
  - browse its tools and their details
  - enable or disable it everywhere or only in this project

  Outside the TUI, `/coz status|login|logout|trust|restart` do the same jobs as plain commands.

## oh-my-pi (omp)

omp loads Pi packages, but the Pi extension can't run there as-is: omp refuses modules that import
`@earendil-works/pi-tui` (the `/coz` panel), and its `before_agent_start` event has a different shape.
The package therefore declares a second entry point for omp, `omp/index.ts` (`"omp": { "extensions": … }`
in `package.json`; omp prefers it over `pi.extensions`). It shares its logic with the Pi extension.

```sh
coz setup omp              # or by hand: omp plugin link "$(npm root -g)/@sepehr500/context-zero"
coz setup omp --dry-run    # show what would change
coz setup omp --undo       # reverse it
```

`coz setup omp`:

1. Runs `omp plugin link <package>`, so omp loads the extension from the installed package. (Once this
   version is published, `omp install npm:@sepehr500/context-zero` works too.)
2. Adds servers to `disabledServers` in `~/.omp/agent/mcp.json`, omp's own denylist, which applies to
   every config omp reads (its own, `~/.claude.json`, Cursor, …). omp has no switch that turns off all MCP
   loading, so new servers need another `coz setup omp`; the extension warns when omp is loading a server
   coz also serves. Which servers: see [What setup turns off](#what-setup-turns-off).

What the extension does inside omp:

- **System prompt.** Appends the `<coz>` section and turns off omp's skills list (its `skillful` setting,
  overridden for the session only; an explicit `skillful` in your config wins). `/skill:name` and
  `skill://` keep working.
- **Context guard, images, confirmation, dropped-section warning.** The same as in Pi (see below).
- **`/coz`.** A menu built from omp's dialogs: pick a server, then sign in or out, trust, reconnect, show
  tools, or enable/disable it everywhere or in this project. `/coz status|login|logout|trust|restart` work
  as in Pi.

## Claude Code

The `claude/` directory is a Claude Code plugin, and the package root is a plugin marketplace
(`.claude-plugin/marketplace.json`).

```sh
coz setup claude           # or by hand:
                           #   claude plugin marketplace add "$(npm root -g)/@sepehr500/context-zero"
                           #   claude plugin install context-zero@context-zero --scope user
coz setup claude --undo
coz setup claude --claude-config-dir ~/.claude-work   # act on another Claude Code config directory
```

`coz setup claude`:

1. Adds the installed package as a local marketplace and installs the plugin from it. A plugin from a local
   marketplace loads in place, so it always matches the installed `coz`.
2. Adds a `{ "serverName": … }` entry to `deniedMcpServers` in Claude Code's `settings.json` for the servers
   coz serves (see [What setup turns off](#what-setup-turns-off)), from the user and local scopes in
   `.claude.json` and this project's `.mcp.json`. Claude Code then doesn't load them; their definitions
   stay where they are. Run it again in another repository to cover that repository's `.mcp.json`.

Which config directory: `--claude-config-dir`, else `$CLAUDE_CONFIG_DIR`, else `~/.claude` (with
`~/.claude.json`), the same rule Claude Code uses. The plugin install and the denylist always go to the same
directory:

- If the `claude` on PATH is a wrapper script that sets `CLAUDE_CONFIG_DIR` itself (account switchers do),
  setup reads it (it never runs it to find out) and refuses unless you name the directory with
  `--claude-config-dir` or `CLAUDE_CONFIG_DIR`. Refusing is the safe choice: a wrapper may pick a different
  directory per account, and a denylist in a directory Claude doesn't read does nothing, while one in the
  wrong account's directory silently takes that account's servers away.
- After installing, setup asks Claude Code where it put the plugin (`claude plugin list --json`). If that is
  a different directory, it uninstalls again and changes nothing.
- `--undo` and later runs use the directory recorded by the first run.

### What setup turns off

Both setups turn off a server only where coz serves the *same* server the harness would load. setup works
out which definition the harness uses for each name in each place (outside any project, this project, and
each project with a Claude Code local scope), by the harness's own precedence, and compares it with what coz
serves there. Names are compared case-insensitively. Two definitions are the same server when the transport
and endpoint match: the URL (ignoring host case and a trailing slash), or the command and arguments.
Headers, env and descriptions don't count.

- Same server: turned off in the harness.
- Different server under the same name (another URL or command, or a transport coz can't serve such as
  SSE): left on, with a warning naming both definitions. Example: coz serves `notion` over HTTP, Claude
  Code has `Notion` over SSE: Claude keeps `Notion`.
- A project server coz hasn't been allowed to run yet (`coz trust`): left on, with a warning.
- Both denylists match by name everywhere, so a name is turned off only if every definition the harness
  loads under it is one coz serves.

What the plugin does:

- **`coz` on PATH.** The plugin's `bin/coz` is on the Bash tool's PATH. It runs the package's own `coz`,
  or the first other `coz` on PATH when the plugin was installed from GitHub
  (`claude plugin marketplace add sepehr500/context-zero`), which needs `npm install -g` as well.
- **Instructions.** A `SessionStart` hook adds the `<coz>` section to the conversation.
- **Confirmation.** A `PreToolUse` hook answers `ask` when a Bash command calls a coz tool that declares
  `destructiveHint` (or whose hints aren't cached yet), so Claude Code prompts even if you allowed
  `Bash(coz *)`. In `claude -p` that means the call is refused.
- **Context guard.** A `PostToolUse` hook replaces coz output over 10 KB with its head and tail and the path
  to the full text. When Claude Code has already moved a very large output to a file and shows a preview
  (it does this on its own above its Bash output limit), the hook leaves it alone.
- **Images.** Claude Code can't attach images from Bash output. The hook tells Claude the paths of images
  coz saved, and Claude can open them with the Read tool.
- **Skills.** Claude Code lists `~/.claude/skills` and `.claude/skills` itself. coz search also finds skills
  from the other roots (`.agents`, `.pi`, `.codex`, `.omp`); nothing is registered twice.

There is no `/coz` panel in Claude Code: run `coz ls`, `coz auth login <server>` and `coz trust` in a terminal.

## Development

```
npm test            # unit + integration (isolated HOME/COZ_HOME, fixture MCP server)
npm run typecheck   # CLI, Pi extension, and omp extension
```

`COZ_HOME=/tmp/x` isolates all of coz's state.

## License

MIT
