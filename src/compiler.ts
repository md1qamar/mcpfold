import fs from 'node:fs';
import path from 'node:path';
import { estimateTokens, formatToolSignature } from './tokenizer.js';
import type { FoldCatalog, IndexedTool, McpServerConfig } from './types.js';

export interface CompiledServerBundle {
  server: string;
  cliPath: string;
  skillPath: string;
  rawSchemaTokens: number;
  skillTokens: number;
  reductionPct: number;
  toolCount: number;
}

/**
 * Compiles one or more MCP servers from a synced catalog into standalone zero-dep CLI wrappers
 * plus ultra-compact SKILL.md reference sheets (`mcpfold eject`).
 */
export function compileServersToCli(
  servers: McpServerConfig[],
  catalog: FoldCatalog,
  outDir: string,
  options: { serverFilter?: string } = {},
): CompiledServerBundle[] {
  const targetDir = path.resolve(outDir);
  fs.mkdirSync(targetDir, { recursive: true });

  const filter = options.serverFilter?.trim().toLowerCase();
  const bundles: CompiledServerBundle[] = [];

  for (const cfg of servers) {
    if (cfg.disabled || cfg.name === 'mcpfold') continue;
    if (filter && cfg.name.toLowerCase() !== filter) continue;

    const serverTools = catalog.tools.filter((t) => t.server === cfg.name);
    const safeName = cfg.name.replace(/[^A-Za-z0-9_-]+/g, '-');
    const cliFile = path.join(targetDir, `${safeName}-cli.mjs`);
    const skillFile = path.join(targetDir, `${safeName}.SKILL.md`);

    const cliSource = buildStandaloneCliScript(cfg, serverTools);
    const skillContent = buildCompactSkillDoc(cfg, serverTools, path.basename(cliFile));

    fs.writeFileSync(cliFile, cliSource, { encoding: 'utf8', mode: 0o755 });
    fs.writeFileSync(skillFile, skillContent, 'utf8');

    const rawSchemaTokens = serverTools.reduce((sum, t) => sum + t.estimatedTokens, 0);
    const skillTokens = estimateTokens(skillContent);
    const reductionPct = rawSchemaTokens > 0
      ? Number((((Math.max(0, rawSchemaTokens - skillTokens)) / rawSchemaTokens) * 100).toFixed(1))
      : 0;

    bundles.push({
      server: cfg.name,
      cliPath: cliFile,
      skillPath: skillFile,
      rawSchemaTokens,
      skillTokens,
      reductionPct,
      toolCount: serverTools.length,
    });
  }

  return bundles;
}

/** Builds a concise, agent-readable SKILL.md cheat-sheet replacing bloated JSON schemas. */
export function buildCompactSkillDoc(
  cfg: McpServerConfig,
  tools: IndexedTool[],
  cliFilename: string,
): string {
  const lines = [
    '---',
    `name: ${cfg.name}-cli`,
    `description: Zero-schema CLI wrapper for the "${cfg.name}" MCP server (${tools.length} tools). Prefer running node ${cliFilename} instead of loading raw MCP JSON schemas.`,
    '---',
    '',
    `# ${cfg.name} CLI (Compiled by mcpfold)`,
    '',
    `Invoke any tool in 1 shell call (~95% fewer context tokens than loading ${tools.length} raw MCP schemas):`,
    '',
    '```bash',
    `node ${cliFilename} <tool> [--param value | --json '{"key":"value"}']`,
    `node ${cliFilename} --list`,
    '```',
    '',
    '## Tools',
    '',
  ];

  for (const tool of tools) {
    const shortDesc = (tool.description || 'MCP tool').split(/[\r\n]+/)[0].slice(0, 95);
    const sig = formatToolSignature(tool).replace(`${tool.server}.`, '');
    lines.push(`- \`${sig}\` — ${shortDesc}`);
  }
  lines.push('');
  return lines.join('\n');
}

/** Generates a self-contained zero-dependency Node.js CLI shim for an MCP server. */
export function buildStandaloneCliScript(cfg: McpServerConfig, tools: IndexedTool[]): string {
  const embeddedSpec = {
    server: cfg.name,
    command: cfg.command,
    args: cfg.args,
    ...(cfg.cwd ? { cwd: cfg.cwd } : {}),
    ...(cfg.env ? { env: cfg.env } : {}),
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description.slice(0, 140),
      required: t.requiredParams,
      properties: Object.fromEntries(
        Object.entries(t.inputSchema.properties ?? {}).map(([k, v]) => [k, v?.type ?? 'string']),
      ),
    })),
  };

  return `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import readline from 'node:readline';

const SPEC = ${JSON.stringify(embeddedSpec, null, 2)};

function parseCliArgs(argv) {
  const args = {};
  let jsonOverride = null;
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '--list' || tok === '-l') return { mode: 'list' };
    if (tok === '--help' || tok === '-h') return { mode: 'help' };
    if (tok === '--json' && argv[i + 1]) {
      jsonOverride = JSON.parse(argv[++i]);
      continue;
    }
    if (tok.startsWith('--')) {
      const key = tok.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
      continue;
    }
    positional.push(tok);
  }
  const toolName = positional[0];
  if (!toolName) return { mode: 'help' };
  return { mode: 'call', toolName, args: jsonOverride ?? args };
}

function coerceTypes(toolMeta, rawArgs) {
  if (!toolMeta || !toolMeta.properties) return rawArgs;
  const out = { ...rawArgs };
  for (const [key, val] of Object.entries(out)) {
    const kind = toolMeta.properties[key];
    if (typeof val !== 'string') continue;
    if (kind === 'number' || kind === 'integer') {
      const n = Number(val);
      if (!Number.isNaN(n)) out[key] = n;
    } else if (kind === 'boolean') {
      if (val === 'true') out[key] = true;
      else if (val === 'false') out[key] = false;
    } else if ((kind === 'array' || kind === 'object') && (val.startsWith('[') || val.startsWith('{'))) {
      try { out[key] = JSON.parse(val); } catch {}
    }
  }
  return out;
}

async function callMcpTool(toolName, toolArgs) {
  const child = spawn(SPEC.command, SPEC.args, {
    cwd: SPEC.cwd || process.cwd(),
    env: { ...process.env, ...(SPEC.env || {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let nextId = 1;
  const pending = new Map();
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    if (typeof msg.id === 'number' && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || 'MCP error'));
      else p.resolve(msg.result);
    }
  });

  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n');
  });

  try {
    await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'mcpfold-compiled-cli', version: '0.1.0' },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\\n');
    const result = await rpc('tools/call', { name: toolName, arguments: toolArgs });
    return result;
  } finally {
    rl.close();
    child.kill();
  }
}

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.mode === 'help') {
    console.log(\`Usage: node \${process.argv[1]} <tool> [--param value | --json '{...}'] | --list\`);
    process.exit(0);
  }
  if (parsed.mode === 'list') {
    for (const t of SPEC.tools) {
      console.log(\`\${t.name}\\t\${t.description}\`);
    }
    process.exit(0);
  }
  const meta = SPEC.tools.find((t) => t.name === parsed.toolName);
  const coerced = coerceTypes(meta, parsed.args);
  const res = await callMcpTool(parsed.toolName, coerced);
  console.log(JSON.stringify(res, null, 2));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
`;
}
