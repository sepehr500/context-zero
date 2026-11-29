# Changelog

## [0.2.0] - 2026-11-29

### Added

- oh-my-pi (omp) support: an omp entry point (`omp/index.ts`, declared under `omp.extensions`) with the `<coz>` prompt section, skills list turned off, context guard, image attachments, destructive-call confirmation, and a `/coz` menu. The Pi extension can't load in omp as-is (it imports `@earendil-works/pi-tui`).
- Claude Code support: a plugin (`claude/`, with the package root as a local marketplace) that puts `coz` on the Bash PATH and adds `SessionStart`, `PreToolUse` (ask before destructive calls), and `PostToolUse` (context guard, image paths) hooks, run as `coz hook claude <event>`.
- `coz setup omp|claude [--dry-run] [--undo] [--no-install] [--claude-config-dir <dir>]`: installs through the harness's own plugin command and turns off its loading of the servers coz serves (omp `disabledServers`, Claude Code `deniedMcpServers`). Backs up every file it changes, never touches server definitions, and undoes exactly what it did, including the install.
  - Only servers where coz serves the same definition the harness would load are turned off: names compared case-insensitively, definitions by transport and endpoint, in every place the harness loads them. Conflicts (for example Claude Code's `Notion` over SSE vs coz's `notion` over HTTP) and untrusted project servers are left on with a warning.
  - Claude Code: acts on `--claude-config-dir`, `$CLAUDE_CONFIG_DIR` or `~/.claude`. Refuses when the `claude` on PATH is a wrapper that sets `CLAUDE_CONFIG_DIR` and no directory was named. After installing, checks where Claude put the plugin and rolls back on a mismatch. `--undo` uses the recorded directory.
- Pi and omp extensions warn once per session when another extension dropped the `<coz>` section, either by replacing the system prompt or by rewriting the provider payload.
- New read-only MCP sources: `~/.claude.json` (user scope, and local scope for the current project as the new `local` scope), `~/.omp/agent/mcp.json` and `.mcp.json`, project `.omp/mcp.json` and `.omp/.mcp.json`. omp and Claude Code `timeout` values are read as milliseconds. `CLAUDE_CONFIG_DIR` and `OMP_PROFILE` are honored.
- New skill roots: `.omp/skills` and `~/.omp/agent/skills` (`~/.claude/skills` follows `CLAUDE_CONFIG_DIR`).

### Changed

- Pi extension: destructive-call confirmation now also covers the implicit `coz server.tool` form, not only `coz call`.
- Shared harness logic (prompt section, context guard, image markers, destructive checks) moved to `src/harness.ts`.

## [0.1.0] - 2026-11-26

- Initial release of Context Zero (`coz`) CLI and Pi package.
- Unified BM25 search, paginated discovery, pooled per-user daemon, OAuth sign-in, project trust, and coz-owned enable/disable overrides for MCP servers and agent skills.
- Pi extension with `<coz>` system prompt injection, bash output context guard, image attachments, destructive-call confirmation, and `/coz` popup manager panel.
