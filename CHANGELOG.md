# Changelog

## [Unreleased]

- oh-my-pi (omp) support: an omp entry point (`omp/index.ts`, declared under `omp.extensions`) with the `<coz>` prompt section, skills list turned off, context guard, image attachments, destructive-call confirmation, and a `/coz` menu. The Pi extension can't load in omp as-is (it imports `@earendil-works/pi-tui`).
- Claude Code support: a plugin (`claude/`, with the package root as a local marketplace) that puts `coz` on the Bash PATH and adds `SessionStart`, `PreToolUse` (ask before destructive calls), and `PostToolUse` (context guard, image paths) hooks, run as `coz hook claude <event>`.
- `coz setup omp|claude [--dry-run] [--undo] [--no-install]`: installs through the harness's own plugin command and turns off its loading of the servers coz serves (omp `disabledServers`, Claude Code `deniedMcpServers`). Backs up every file it changes, never touches server definitions, and undoes exactly what it added.
- New read-only MCP sources: `~/.claude.json` (user scope, and local scope for the current project as the new `local` scope), `~/.omp/agent/mcp.json` and `.mcp.json`, project `.omp/mcp.json` and `.omp/.mcp.json`. omp and Claude Code `timeout` values are read as milliseconds. `CLAUDE_CONFIG_DIR` and `OMP_PROFILE` are honored.
- New skill roots: `.omp/skills` and `~/.omp/agent/skills` (`~/.claude/skills` follows `CLAUDE_CONFIG_DIR`).
- Pi extension: destructive-call confirmation now also covers the implicit `coz server.tool` form, not only `coz call`.

## [0.1.0] - 2026-11-26

- Initial release of Context Zero (`coz`) CLI and Pi package.
- Unified BM25 search, paginated discovery, pooled per-user daemon, OAuth sign-in, project trust, and coz-owned enable/disable overrides for MCP servers and agent skills.
- Pi extension with `<coz>` system prompt injection, bash output context guard, image attachments, destructive-call confirmation, and `/coz` popup manager panel.
