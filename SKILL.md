---
name: mcpfold
description: Cut MCP schema, round-trip, and output token bloat across Claude Code, Google Antigravity, and Cursor. Audit installed configs, fold downstream MCP servers behind 4 meta-tools with 1-turn pipeline chaining and secret redaction, or compile any MCP server into a standalone zero-dep CLI + SKILL.md.
---

# mcpfold Agent Skill

Use `mcpfold` whenever an environment connects to multiple or verbose MCP servers that waste context tokens or require multi-turn tool chaining.

## Core Commands

1. **Audit current setup (Claude Code, Google Antigravity, Cursor):**
   ```bash
   npx mcpfold audit --svg mcpfold-scorecard.svg --html mcpfold-report.html
   ```
2. **Compile a bloated MCP server into a zero-schema CLI + `SKILL.md`:**
   ```bash
   npx mcpfold eject --config <path/to/mcp.json> --out ./tools
   ```
3. **Sync cached catalog & run the folded stdio MCP router (`search_tools`, `inspect_tool`, `call_tool`, `pipe_tools`):**
   ```bash
   npx mcpfold sync --config <path/to/mcp.json>
   npx mcpfold serve --config <path/to/mcp.json> --pin read_file
   ```
4. **Safely wrap / unwrap a client config (creates timestamped backup):**
   ```bash
   npx mcpfold wrap --client all
   npx mcpfold unwrap --file <path/to/mcp.json>
   ```
5. **Reproduce local end-to-end benchmarks:**
   ```bash
   npx mcpfold bench
   ```
