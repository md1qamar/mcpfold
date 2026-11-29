# mcpfold

**Native Tool Search only hides MCP schemas. `mcpfold` folds BOTH bloated schemas AND 30k-token JSON responses, chains multi-tool workflows into 1 turn, redacts leaked secrets, and compiles any MCP server into a standalone zero-dep CLI + `SKILL.md`.**

Zero runtime dependencies · 100% local execution · Works across **Claude Code**, **Google Antigravity**, and **Cursor** · MIT License

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-22C55E.svg)](https://nodejs.org/)
[![Runtime Deps: 0](https://img.shields.io/badge/runtime_deps-0-38BDF8.svg)](#architecture)
[![Agent Skills Standard](https://img.shields.io/badge/Agent_Skills-SKILL.md-black.svg)](./SKILL.md)

---

![mcpfold Verified Benchmark Card](./docs/images/benchmark-card.svg)

## Verified Local Benchmark (Reproducible with `npx mcpfold bench`)

Measured against a real 48-tool downstream stdio MCP server fixture executing a 4-step workflow (`list_issues` -> `get_issue` -> `list_issue_comments` -> `summarize_sprint_notes`) with noisy payloads, an embedded token leak, and a prompt-injection payload:

| Metric | Raw MCP | With `mcpfold` | Delta |
| --- | ---: | ---: | ---: |
| Upfront schema tokens (48 tools) | 13,889 | 609 | **-95.6%** |
| Compiled CLI + `SKILL.md` tokens | 13,889 | 2,419 | **-82.6%** |
| 4-step workflow LLM turns | 4 | 1 | **-75%** |
| Tool output payload tokens | 5,986 | 91 | **-98.5%** |
| Total session tokens (schemas + payloads) | 61,542 | 700 | **-98.9%** |
| Cold proxy boot (cached catalog) | — | 5.41 ms | **0 child spawns** |
| Leaked secrets redacted / injections flagged | 0 caught | 3 secrets / 1 flags | **Protected** |

Run the exact benchmark yourself on your own machine:

```bash
npx mcpfold bench
```

---

## Why `mcpfold`?

Even after Claude Code and Cursor added deferred tool loading, three daily MCP pain points remain unsolved:

1. **Tool output bloat:** One call to `list_issues`, `query_rows`, or `browser_snapshot` still dumps 10k–30k tokens of noisy JSON into your context window.
2. **Slow multi-turn round-trips:** Chaining 4 tool calls burns 4 slow LLM turns, re-sending prompt context every round-trip.
3. **Cross-client drift & untrusted output risk:** Antigravity, Cursor, and Claude Code each have separate config paths, slow cold startups when spawning multiple `npx` MCP servers, and zero secret redaction or prompt-injection sanitization on tool responses.

![mcpfold Architecture](./docs/images/architecture.svg)

---

## Quick Start

### 1. Audit your installed MCP setup in 3 seconds (Claude Code, Google Antigravity, Cursor)

```bash
npx mcpfold audit --svg mcpfold-scorecard.svg --html mcpfold-report.html
```

- Automatically inspects `.mcp.json`, `~/.claude.json`, `~/.gemini/antigravity/mcp_config.json`, `~/.gemini/settings.json`, `.cursor/mcp.json`, and `~/.cursor/mcp.json` (read-only).
- Pass `--live` to probe live `tools/list` schemas directly from configured servers.
- Exports a dark-mode **SVG Before/After Scorecard** and interactive zero-dep **HTML Context X-Ray Dashboard**.

### 2. Mode A — Compile ANY MCP Server into a Tiny CLI + `SKILL.md` (`eject`)

Prefer zero-MCP shell invocation (`CLI + SKILL.md`)? Generate an executable standalone `.mjs` CLI shim plus an ultra-compact skill sheet:

```bash
npx mcpfold sync --config ~/.gemini/antigravity/mcp_config.json
npx mcpfold eject --config ~/.gemini/antigravity/mcp_config.json --out ./ejected-tools
```

Then any coding agent can call tools directly without loading raw JSON schemas:

```bash
node ./ejected-tools/github-cli.mjs --list
node ./ejected-tools/github-cli.mjs list_issues --repo core --state open
```

### 3. Mode B — Two-Way Folded MCP Proxy (`serve` & safe `wrap` / `unwrap`)

Fold all downstream servers behind 4 compact meta-tools (`search_tools`, `inspect_tool`, `call_tool`, `pipe_tools`) with optional `--pin` fast-path tools:

```bash
# Sync cached catalog once (<20ms cold boot afterwards, 0 child spawns at startup)
npx mcpfold sync --config .mcp.json

# Safely wrap Claude Code, Google Antigravity, or Cursor (creates timestamped backup)
npx mcpfold wrap --client all

# Restore exact original config anytime
npx mcpfold unwrap --file ~/.gemini/antigravity/mcp_config.json
```

#### One-Turn Chaining Example (`pipe_tools`)

```json
{
  "maxTokens": 300,
  "steps": [
    { "id": "list", "tool": "github.list_issues", "args": { "repo": "core" }, "fields": ["number", "title"] },
    { "id": "detail", "tool": "github.get_issue", "args": { "issueNumber": "{{list.items[0].number}}" }, "fields": ["number", "title", "user.login"] }
  ]
}
```

Or pass an isolated `node:vm` `script` snippet with `await call("server.tool", args)` — zero filesystem, `process`, or network globals exposed inside the sandbox.

---

## Development

```bash
git clone https://github.com/md1qamar/mcpfold.git
cd mcpfold
npm install
npm run typecheck
npm test
```

## Architecture

- [`src/tokenizer.ts`](./src/tokenizer.ts) — Deterministic BPE-style JSON/text token estimator, identifier splitter (`camelCase`, `snake_case`, dots), offline developer synonym map, and BM25 tool search index.
- [`src/compactor.ts`](./src/compactor.ts) — Dot-path field projection, token-budget array slicing, base64 noise stripping, credential redactor (`ghp_`, `sk-`, AWS, Google, Bearer, PEM, sensitive keys), and prompt-injection/zero-width Unicode sanitizer.
- [`src/pipeline.ts`](./src/pipeline.ts) — Single-turn declarative (`{{step.path}}`) and isolated `node:vm` sandboxed pipeline runner (`pipe_tools`).
- [`src/stdio-client.ts`](./src/stdio-client.ts) — Zero-dependency newline-delimited JSON-RPC 2.0 client + lazy downstream process pool.
- [`src/compiler.ts`](./src/compiler.ts) — Standalone zero-dependency MCP-to-CLI compiler + compact `SKILL.md` emitter (`mcpfold eject`).
- [`src/proxy.ts`](./src/proxy.ts) — `mcpfold serve` stdio MCP proxy exposing the 4 folded meta-tools + `--pin` direct tools.
- [`src/config.ts`](./src/config.ts) & [`src/audit.ts`](./src/audit.ts) & [`src/visuals.ts`](./src/visuals.ts) — Multi-client discovery (Claude Code, Google Antigravity, Cursor), safe `wrap`/`unwrap` backups, terminal X-Ray audit, SVG scorecards, and interactive HTML dashboard.

## License

[MIT](./LICENSE) © 2026 md1qamar
