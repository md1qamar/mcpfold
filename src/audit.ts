import fs from 'node:fs';
import path from 'node:path';
import {
  discoverMcpConfigs,
  estimateHeuristicForServer,
  FOLDED_META_TOOL_ESTIMATE_TOKENS,
  readCatalogFile,
  syncCatalogFromServers,
} from './config.js';
import type { AuditReport, ClientKind, ServerAuditEntry } from './types.js';

export interface AuditOptions {
  configPath?: string;
  cwd?: string;
  home?: string;
  live?: boolean;
  timeoutMs?: number;
}

/**
 * Scans Claude Code, Google Antigravity, Cursor (or an explicit config) to compute exact
 * per-turn MCP schema token waste and projected savings with mcpfold.
 */
export async function runAudit(options: AuditOptions = {}): Promise<AuditReport> {
  const discovered = discoverMcpConfigs({
    configPath: options.configPath,
    cwd: options.cwd,
    home: options.home,
  });

  const serverEntries: ServerAuditEntry[] = [];
  const clientsSeen = new Set<ClientKind>();

  for (const cfg of discovered) {
    clientsSeen.add(cfg.client);
    const catalogGuessPath = path.join(path.dirname(cfg.path), '.mcpfold', 'catalog.json');
    const cachedCatalog = readCatalogFile(catalogGuessPath);

    let liveCatalog = null;
    if (options.live) {
      liveCatalog = await syncCatalogFromServers(cfg.servers, { timeoutMs: options.timeoutMs ?? 8000 });
    }

    for (const srv of cfg.servers) {
      if (srv.disabled || srv.name === 'mcpfold') continue;

      if (liveCatalog) {
        const summary = liveCatalog.servers.find((s) => s.name === srv.name);
        const tools = liveCatalog.tools
          .filter((t) => t.server === srv.name)
          .sort((a, b) => b.estimatedTokens - a.estimatedTokens);
        if (summary?.probed) {
          serverEntries.push({
            name: srv.name,
            client: cfg.client,
            configPath: cfg.path,
            toolCount: summary.toolCount,
            schemaTokens: summary.estimatedTokens,
            schemaBytes: summary.schemaBytes,
            probedLive: true,
            source: 'live-probe',
            topTools: tools.slice(0, 5).map((t) => ({ name: t.name, estimatedTokens: t.estimatedTokens })),
          });
          continue;
        }
      }

      if (cachedCatalog) {
        const cachedSrv = cachedCatalog.servers.find((s) => s.name === srv.name);
        const cachedTools = cachedCatalog.tools
          .filter((t) => t.server === srv.name)
          .sort((a, b) => b.estimatedTokens - a.estimatedTokens);
        if (cachedSrv) {
          serverEntries.push({
            name: srv.name,
            client: cfg.client,
            configPath: cfg.path,
            toolCount: cachedSrv.toolCount,
            schemaTokens: cachedSrv.estimatedTokens,
            schemaBytes: cachedSrv.schemaBytes,
            probedLive: false,
            source: 'catalog-cache',
            topTools: cachedTools.slice(0, 5).map((t) => ({ name: t.name, estimatedTokens: t.estimatedTokens })),
          });
          continue;
        }
      }

      const heuristic = estimateHeuristicForServer(srv.name);
      serverEntries.push({
        name: srv.name,
        client: cfg.client,
        configPath: cfg.path,
        toolCount: heuristic.toolCount,
        schemaTokens: heuristic.tokens,
        schemaBytes: heuristic.tokens * 4,
        probedLive: false,
        source: 'heuristic',
        topTools: [],
        ...(liveCatalog ? { error: liveCatalog.servers.find((s) => s.name === srv.name)?.error } : {}),
      });
    }
  }

  serverEntries.sort((a, b) => b.schemaTokens - a.schemaTokens);
  const totalTools = serverEntries.reduce((s, e) => s + e.toolCount, 0);
  const beforeTokensPerTurn = serverEntries.reduce((s, e) => s + e.schemaTokens, 0);
  const afterFoldedTokensPerTurn = serverEntries.length > 0 ? FOLDED_META_TOOL_ESTIMATE_TOKENS : 0;
  const tokensSavedPerTurn = Math.max(0, beforeTokensPerTurn - afterFoldedTokensPerTurn);
  const savingsPct =
    beforeTokensPerTurn > 0 ? Number(((tokensSavedPerTurn / beforeTokensPerTurn) * 100).toFixed(1)) : 0;

  return {
    generatedAt: new Date().toISOString(),
    clientsScanned: Array.from(clientsSeen),
    configs: discovered,
    servers: serverEntries,
    totalServers: serverEntries.length,
    totalTools,
    beforeTokensPerTurn,
    afterFoldedTokensPerTurn,
    tokensSavedPerTurn,
    savingsPct,
    projected10TurnRawTokens: beforeTokensPerTurn * 10,
    projected10TurnFoldedTokens: afterFoldedTokensPerTurn * 10,
  };
}

/** Formats a crisp terminal table + bar chart for `mcpfold audit`. */
export function formatAuditTerminal(report: AuditReport): string {
  const lines: string[] = [];
  lines.push('mcpfold audit — MCP Context & Schema Weight X-Ray');
  lines.push('='.repeat(68));

  if (report.totalServers === 0) {
    lines.push('No unwrapped MCP servers discovered in local Claude Code, Antigravity, or Cursor configs.');
    lines.push('Pass --config <path/to/mcp.json> or run `mcpfold bench` to see live benchmark numbers.');
    return lines.join('\n');
  }

  lines.push(
    `Clients: ${report.clientsScanned.join(', ')} | Servers: ${report.totalServers} | Indexed tools: ${report.totalTools}`,
  );
  lines.push('');

  const maxTokens = Math.max(1, ...report.servers.map((s) => s.schemaTokens));
  for (const srv of report.servers) {
    const barWidth = Math.max(2, Math.round((srv.schemaTokens / maxTokens) * 24));
    const bar = '#'.repeat(barWidth).padEnd(24, ' ');
    const srcTag = srv.source === 'live-probe' ? 'live' : srv.source === 'catalog-cache' ? 'sync' : 'est ';
    lines.push(
      `  ${srv.name.padEnd(18)} [${srv.client.padEnd(11)}] ${bar} ${String(srv.schemaTokens).padStart(6)} tok (${String(srv.toolCount).padStart(2)} tools, ${srcTag})`,
    );
  }

  lines.push('');
  lines.push('-'.repeat(68));
  lines.push(`Before mcpfold (schema tax / turn):  ${report.beforeTokensPerTurn.toLocaleString('en-US')} tokens`);
  lines.push(`After mcpfold  (4 meta-tools / turn): ${report.afterFoldedTokensPerTurn.toLocaleString('en-US')} tokens`);
  lines.push(
    `Saved per turn:                       ${report.tokensSavedPerTurn.toLocaleString('en-US')} tokens (${report.savingsPct}%)`,
  );
  lines.push(
    `10-turn session savings:              ${(report.projected10TurnRawTokens - report.projected10TurnFoldedTokens).toLocaleString('en-US')} tokens avoided`,
  );

  const topHeaviest = report.servers
    .flatMap((s) => s.topTools.map((t) => ({ server: s.name, ...t })))
    .sort((a, b) => b.estimatedTokens - a.estimatedTokens)
    .slice(0, 5);
  if (topHeaviest.length > 0) {
    lines.push('');
    lines.push('Heaviest individual tool schemas:');
    for (const tool of topHeaviest) {
      lines.push(`  - ${tool.server}.${tool.name}: ~${tool.estimatedTokens} tokens`);
    }
  }

  lines.push('');
  lines.push('Next steps:');
  lines.push('  1) Generate standalone CLI + SKILL.md:   npx mcpfold eject --config <path> --out ./tools');
  lines.push('  2) Or wrap config safely (with backup): npx mcpfold wrap --file <path>');
  return lines.join('\n');
}

export function writeTextOutput(targetPath: string, content: string): string {
  const resolved = path.resolve(targetPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, content, 'utf8');
  return resolved;
}
