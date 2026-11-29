#!/usr/bin/env node
import path from 'node:path';
import { formatAuditTerminal, runAudit, writeTextOutput } from './audit.js';
import { formatBenchmarkMarkdown, runLiveBenchmark } from './bench.js';
import { compileServersToCli } from './compiler.js';
import {
  discoverMcpConfigs,
  loadMcpConfigFile,
  readCatalogFile,
  syncCatalogFromServers,
  unwrapClientConfigFile,
  wrapClientConfigFile,
  writeCatalogFile,
} from './config.js';
import { executePipeline } from './pipeline.js';
import { serveStdioProxy } from './proxy.js';
import { LazyServerPool } from './stdio-client.js';
import type { FoldCatalog, McpServerConfig, PipelineStep } from './types.js';
import {
  renderAuditHtmlDashboard,
  renderAuditScorecardSvg,
  renderBenchmarkCardSvg,
} from './visuals.js';

const VERSION = '0.1.0';

interface ParsedFlags {
  positional: string[];
  flags: Map<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedFlags {
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith('--')) {
      const eqIdx = tok.indexOf('=');
      if (eqIdx > 2) {
        flags.set(tok.slice(2, eqIdx), tok.slice(eqIdx + 1));
      } else {
        const key = tok.slice(2);
        const next = argv[i + 1];
        if (!next || next.startsWith('-')) {
          flags.set(key, true);
        } else {
          flags.set(key, next);
          i++;
        }
      }
    } else if (tok === '-h') {
      flags.set('help', true);
    } else if (tok === '-v') {
      flags.set('version', true);
    } else {
      positional.push(tok);
    }
  }
  return { positional, flags };
}

function strFlag(flags: Map<string, string | boolean>, key: string): string | undefined {
  const v = flags.get(key);
  return typeof v === 'string' ? v : undefined;
}

function boolFlag(flags: Map<string, string | boolean>, key: string): boolean {
  return flags.get(key) === true;
}

function printHelp(): void {
  console.log(`mcpfold v${VERSION} — Two-way MCP token/turn folder & MCP-to-CLI compiler

Usage:
  mcpfold audit [--config <file>] [--live] [--svg <out.svg>] [--html <out.html>] [--json]
  mcpfold sync  --config <mcp.json> [--out <catalog.json>]
  mcpfold serve --config <mcp.json> [--catalog <catalog.json>] [--pin a,b] [--max-output-tokens 1500]
  mcpfold eject --config <mcp.json> [--server <name>] [--out <dir>]
  mcpfold pipe  --config <mcp.json> --steps '<json>' | --script '<js>'
  mcpfold wrap  (--file <client-mcp.json> | --client <claude|antigravity|cursor|all>)
  mcpfold unwrap --file <client-mcp.json>
  mcpfold bench [--markdown] [--json] [--svg <out.svg>]

Zero runtime dependencies · 100% local · Works with Claude Code, Google Antigravity, and Cursor.`);
}

async function resolveServersAndCatalog(
  configPath: string,
  catalogPath?: string,
  autoSync = true,
): Promise<{ servers: McpServerConfig[]; catalog: FoldCatalog; catalogFile: string }> {
  const servers = loadMcpConfigFile(configPath);
  const resolvedCatalog = path.resolve(
    catalogPath ?? path.join(path.dirname(path.resolve(configPath)), '.mcpfold', 'catalog.json'),
  );
  let catalog = readCatalogFile(resolvedCatalog);
  if (!catalog && autoSync) {
    catalog = await syncCatalogFromServers(servers);
    writeCatalogFile(resolvedCatalog, catalog);
  }
  if (!catalog) {
    catalog = {
      version: 1,
      syncedAt: new Date().toISOString(),
      servers: [],
      tools: [],
      totalRawTokens: 0,
      foldedMetaTokens: 420,
    };
  }
  return { servers, catalog, catalogFile: resolvedCatalog };
}

async function main(): Promise<void> {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  if (boolFlag(flags, 'version')) {
    console.log(VERSION);
    return;
  }

  if (boolFlag(flags, 'help')) {
    printHelp();
    return;
  }

  // When spawned over stdio without arguments (e.g. `mcp-proxy -- node ./dist/cli.js`), default to `serve`.
  const cmd = positional[0] ?? (!process.stdin.isTTY ? 'serve' : undefined);
  if (!cmd) {
    printHelp();
    return;
  }

  if (cmd === 'audit') {
    const report = await runAudit({
      configPath: strFlag(flags, 'config'),
      live: boolFlag(flags, 'live'),
    });
    const svgOut = strFlag(flags, 'svg');
    const htmlOut = strFlag(flags, 'html');
    if (svgOut) writeTextOutput(svgOut, renderAuditScorecardSvg(report));
    if (htmlOut) writeTextOutput(htmlOut, renderAuditHtmlDashboard(report));

    if (boolFlag(flags, 'json')) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatAuditTerminal(report));
      if (svgOut) console.log(`SVG scorecard written: ${path.resolve(svgOut)}`);
      if (htmlOut) console.log(`HTML dashboard written: ${path.resolve(htmlOut)}`);
    }
    return;
  }

  if (cmd === 'sync') {
    const cfgPath = strFlag(flags, 'config');
    if (!cfgPath) throw new Error('sync requires --config <path/to/mcp.json>');
    const servers = loadMcpConfigFile(cfgPath);
    const catalog = await syncCatalogFromServers(servers);
    const outPath = strFlag(flags, 'out') ?? path.join(path.dirname(path.resolve(cfgPath)), '.mcpfold', 'catalog.json');
    writeCatalogFile(outPath, catalog);
    console.log(
      `Synced ${catalog.tools.length} tool(s) across ${catalog.servers.length} server(s) (${catalog.totalRawTokens} raw schema tokens) -> ${path.resolve(outPath)}`,
    );
    return;
  }

  if (cmd === 'serve') {
    const cfgPath = strFlag(flags, 'config');
    let servers: McpServerConfig[] = [];
    let catalog: FoldCatalog = {
      version: 1,
      syncedAt: new Date().toISOString(),
      servers: [],
      tools: [],
      totalRawTokens: 0,
      foldedMetaTokens: 420,
    };
    if (cfgPath) {
      ({ servers, catalog } = await resolveServersAndCatalog(cfgPath, strFlag(flags, 'catalog'), true));
    } else {
      const discovered = discoverMcpConfigs();
      const firstUnwrapped = discovered.find((d) => !d.alreadyWrapped && d.servers.length > 0);
      if (firstUnwrapped) {
        ({ servers, catalog } = await resolveServersAndCatalog(
          firstUnwrapped.path,
          strFlag(flags, 'catalog'),
          false,
        ));
      }
    }
    const pinRaw = strFlag(flags, 'pin');
    const pinnedTools = pinRaw ? pinRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
    const maxOutRaw = strFlag(flags, 'max-output-tokens');
    const maxOutputTokens = maxOutRaw ? Number(maxOutRaw) : 1500;
    await serveStdioProxy({
      servers,
      catalog,
      pinnedTools,
      defaultMaxOutputTokens: Number.isFinite(maxOutputTokens) ? maxOutputTokens : 1500,
    });
    return;
  }

  if (cmd === 'eject') {
    const cfgPath = strFlag(flags, 'config');
    if (!cfgPath) throw new Error('eject requires --config <path/to/mcp.json>');
    const { servers, catalog } = await resolveServersAndCatalog(cfgPath, strFlag(flags, 'catalog'), true);
    const outDir = strFlag(flags, 'out') ?? path.join(process.cwd(), 'mcpfold-cli');
    const bundles = compileServersToCli(servers, catalog, outDir, {
      serverFilter: strFlag(flags, 'server'),
    });
    if (boolFlag(flags, 'json')) {
      console.log(JSON.stringify(bundles, null, 2));
    } else {
      for (const b of bundles) {
        console.log(
          `[ejected] ${b.server}: ${b.toolCount} tools | ${b.rawSchemaTokens} -> ${b.skillTokens} tokens (-${b.reductionPct}%)\n  CLI:   ${b.cliPath}\n  Skill: ${b.skillPath}`,
        );
      }
    }
    return;
  }

  if (cmd === 'pipe') {
    const cfgPath = strFlag(flags, 'config');
    if (!cfgPath) throw new Error('pipe requires --config <path/to/mcp.json>');
    const { servers } = await resolveServersAndCatalog(cfgPath, strFlag(flags, 'catalog'), false);
    const stepsRaw = strFlag(flags, 'steps');
    const scriptRaw = strFlag(flags, 'script');
    const steps = stepsRaw ? (JSON.parse(stepsRaw) as PipelineStep[]) : undefined;
    const pool = new LazyServerPool(servers);
    try {
      const execRes = await executePipeline({ steps, script: scriptRaw }, async (toolId, toolArgs) => {
        const dot = toolId.indexOf('.');
        if (dot <= 0) throw new Error(`Tool "${toolId}" must use server.tool syntax`);
        return pool.callTool(toolId.slice(0, dot), toolId.slice(dot + 1), toolArgs);
      });
      console.log(JSON.stringify(execRes, null, 2));
    } finally {
      await pool.closeAll();
    }
    return;
  }

  if (cmd === 'wrap') {
    const fileFlag = strFlag(flags, 'file');
    const clientFlag = strFlag(flags, 'client');
    const targets: string[] = [];
    if (fileFlag) {
      targets.push(path.resolve(fileFlag));
    } else if (clientFlag) {
      const discovered = discoverMcpConfigs();
      for (const d of discovered) {
        if (clientFlag === 'all' || d.client.startsWith(clientFlag)) {
          targets.push(d.path);
        }
      }
    } else {
      throw new Error('wrap requires --file <path> or --client <claude|antigravity|cursor|all>');
    }
    for (const target of targets) {
      const res = wrapClientConfigFile(target);
      console.log(
        res.wrapped
          ? `Wrapped ${res.serverCount} server(s) in ${res.clientFile} (backup: ${res.backupFile})`
          : `Already wrapped: ${res.clientFile}`,
      );
    }
    return;
  }

  if (cmd === 'unwrap') {
    const fileFlag = strFlag(flags, 'file');
    if (!fileFlag) throw new Error('unwrap requires --file <path>');
    const res = unwrapClientConfigFile(fileFlag);
    console.log(`Restored ${res.target} from ${res.restoredFrom}`);
    return;
  }

  if (cmd === 'bench') {
    const metrics = await runLiveBenchmark();
    const svgOut = strFlag(flags, 'svg');
    if (svgOut) writeTextOutput(svgOut, renderBenchmarkCardSvg(metrics));

    if (boolFlag(flags, 'json')) {
      console.log(JSON.stringify(metrics, null, 2));
    } else {
      console.log(formatBenchmarkMarkdown(metrics));
      if (svgOut) console.log(`\nSVG benchmark card written: ${path.resolve(svgOut)}`);
    }
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run \`mcpfold --help\`.`);
}

main().catch((err) => {
  console.error(`mcpfold error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
