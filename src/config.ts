import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StdioMcpClient } from './stdio-client.js';
import { estimateTokens, indexMcpTool } from './tokenizer.js';
import type {
  ClientKind,
  DiscoveredConfigFile,
  FoldCatalog,
  IndexedTool,
  McpServerConfig,
  ServerCatalogSummary,
} from './types.js';

export const FOLDED_META_TOOL_ESTIMATE_TOKENS = 420;

export interface ConfigCandidate {
  client: ClientKind;
  path: string;
}

/**
 * Returns standard local MCP config locations across Claude Code, Google Antigravity, and Cursor.
 */
export function getStandardConfigCandidates(cwd = process.cwd(), home = os.homedir()): ConfigCandidate[] {
  return [
    { client: 'claude-code', path: path.join(cwd, '.mcp.json') },
    { client: 'claude-code', path: path.join(home, '.claude.json') },
    { client: 'antigravity', path: path.join(home, '.gemini', 'antigravity', 'mcp_config.json') },
    { client: 'antigravity', path: path.join(home, '.gemini', 'settings.json') },
    { client: 'cursor', path: path.join(cwd, '.cursor', 'mcp.json') },
    { client: 'cursor', path: path.join(home, '.cursor', 'mcp.json') },
  ];
}

/** Parses `mcpServers` (or flat `{ servers }` / `[...]` config) into normalized `McpServerConfig[]`. */
export function parseMcpServersConfig(rawJson: unknown): {
  servers: McpServerConfig[];
  alreadyWrapped: boolean;
} {
  if (!rawJson || typeof rawJson !== 'object') {
    return { servers: [], alreadyWrapped: false };
  }
  const root = rawJson as Record<string, unknown>;
  const mapSource =
    (root.mcpServers && typeof root.mcpServers === 'object' ? root.mcpServers : null) ??
    (root.servers && typeof root.servers === 'object' ? root.servers : null) ??
    (!Array.isArray(root) ? root : null);

  if (!mapSource || typeof mapSource !== 'object') {
    return { servers: [], alreadyWrapped: false };
  }

  const servers: McpServerConfig[] = [];
  let alreadyWrapped = false;

  for (const [name, entry] of Object.entries(mapSource as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    if (name === 'mcpfold') {
      alreadyWrapped = true;
    }
    if (typeof obj.command !== 'string' || !obj.command.trim()) continue;

    const args = Array.isArray(obj.args) ? obj.args.map((a) => String(a)) : [];
    const env: Record<string, string> | undefined =
      obj.env && typeof obj.env === 'object'
        ? Object.fromEntries(
            Object.entries(obj.env as Record<string, unknown>).map(([k, v]) => [k, String(v ?? '')]),
          )
        : undefined;

    servers.push({
      name,
      command: obj.command,
      args,
      ...(env ? { env } : {}),
      ...(typeof obj.cwd === 'string' ? { cwd: obj.cwd } : {}),
      ...(obj.disabled === true ? { disabled: true } : {}),
    });
  }

  return { servers, alreadyWrapped };
}

/** Loads an explicit MCP config JSON file. */
export function loadMcpConfigFile(filePath: string): McpServerConfig[] {
  const abs = path.resolve(filePath);
  const parsed = JSON.parse(fs.readFileSync(abs, 'utf8')) as unknown;
  return parseMcpServersConfig(parsed).servers;
}

/**
 * Discovers existing MCP configurations across Claude Code, Google Antigravity, Cursor, or an explicit path.
 */
export function discoverMcpConfigs(options: {
  configPath?: string;
  cwd?: string;
  home?: string;
} = {}): DiscoveredConfigFile[] {
  const candidates: ConfigCandidate[] = options.configPath
    ? [{ client: inferClientKind(options.configPath), path: path.resolve(options.configPath) }]
    : getStandardConfigCandidates(options.cwd, options.home);

  const seenPaths = new Set<string>();
  const discovered: DiscoveredConfigFile[] = [];

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate.path);
    if (seenPaths.has(resolved)) continue;
    seenPaths.add(resolved);

    if (!fs.existsSync(resolved)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8')) as unknown;
      const { servers, alreadyWrapped } = parseMcpServersConfig(parsed);
      if (servers.length > 0 || options.configPath) {
        discovered.push({
          client: candidate.client,
          path: resolved,
          exists: true,
          serverCount: servers.length,
          servers,
          alreadyWrapped,
        });
      }
    } catch {
      // Ignore unreadable or non-JSON user files gracefully.
    }
  }

  return discovered;
}

export function inferClientKind(filePath: string): ClientKind {
  const normalized = filePath.replace(/\\/g, '/').toLowerCase();
  if (normalized.includes('.claude') || normalized.endsWith('/.mcp.json')) return 'claude-code';
  if (normalized.includes('.gemini') || normalized.includes('antigravity')) return 'antigravity';
  if (normalized.includes('.cursor')) return 'cursor';
  return 'generic';
}

/**
 * Probes downstream stdio MCP servers in parallel and builds a cached FoldCatalog.
 */
export async function syncCatalogFromServers(
  servers: McpServerConfig[],
  options: { timeoutMs?: number } = {},
): Promise<FoldCatalog> {
  const enabled = servers.filter((s) => !s.disabled && s.name !== 'mcpfold');
  const results = await Promise.all(
    enabled.map(async (server): Promise<{ summary: ServerCatalogSummary; tools: IndexedTool[] }> => {
      const client = new StdioMcpClient(server, { timeoutMs: options.timeoutMs ?? 12_000 });
      try {
        const initInfo = await client.connect();
        const rawTools = await client.listTools();
        const indexed = rawTools.map((t) => indexMcpTool(server.name, t));
        const schemaBytes = indexed.reduce((sum, item) => sum + item.schemaBytes, 0);
        const estimatedTokens = indexed.reduce((sum, item) => sum + item.estimatedTokens, 0);
        return {
          summary: {
            name: server.name,
            command: server.command,
            args: server.args,
            toolCount: indexed.length,
            schemaBytes,
            estimatedTokens,
            probed: true,
            ...(initInfo.serverInfo ? { serverInfo: initInfo.serverInfo } : {}),
          },
          tools: indexed,
        };
      } catch (err) {
        return {
          summary: {
            name: server.name,
            command: server.command,
            args: server.args,
            toolCount: 0,
            schemaBytes: 0,
            estimatedTokens: 0,
            probed: false,
            error: err instanceof Error ? err.message : String(err),
          },
          tools: [],
        };
      } finally {
        await client.close();
      }
    }),
  );

  const tools = results.flatMap((r) => r.tools);
  const totalRawTokens = tools.reduce((sum, t) => sum + t.estimatedTokens, 0);
  return {
    version: 1,
    syncedAt: new Date().toISOString(),
    servers: results.map((r) => r.summary),
    tools,
    totalRawTokens,
    foldedMetaTokens: FOLDED_META_TOOL_ESTIMATE_TOKENS,
  };
}

export function writeCatalogFile(catalogPath: string, catalog: FoldCatalog): void {
  fs.mkdirSync(path.dirname(catalogPath), { recursive: true });
  fs.writeFileSync(catalogPath, JSON.stringify(catalog, null, 2), 'utf8');
}

export function readCatalogFile(catalogPath: string): FoldCatalog | null {
  if (!fs.existsSync(catalogPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(catalogPath, 'utf8')) as FoldCatalog;
    if (parsed && parsed.version === 1 && Array.isArray(parsed.tools)) {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

/** Heuristic token estimate when a server is not probed live and no catalog exists. */
export function estimateHeuristicForServer(serverName: string): { toolCount: number; tokens: number } {
  const lower = serverName.toLowerCase();
  if (lower.includes('github')) return { toolCount: 26, tokens: 9400 };
  if (lower.includes('playwright') || lower.includes('puppeteer') || lower.includes('browser')) {
    return { toolCount: 22, tokens: 8200 };
  }
  if (lower.includes('postgres') || lower.includes('supabase') || lower.includes('mysql') || lower.includes('sqlite')) {
    return { toolCount: 14, tokens: 5100 };
  }
  if (lower.includes('slack') || lower.includes('notion') || lower.includes('linear') || lower.includes('jira')) {
    return { toolCount: 18, tokens: 6600 };
  }
  if (lower.includes('filesystem') || lower.includes('fs')) return { toolCount: 11, tokens: 3400 };
  return { toolCount: 10, tokens: Math.max(2400, estimateTokens(serverName) * 900) };
}

export interface WrapResult {
  clientFile: string;
  backupFile: string;
  serversExtractedPath: string;
  serverCount: number;
  wrapped: boolean;
}

/**
 * Safely backs up a client MCP config, exports its downstream servers to `.mcpfold/servers.json`,
 * and replaces `mcpServers` with a single `mcpfold serve` entry.
 */
export function wrapClientConfigFile(
  clientFilePath: string,
  options: { stateDir?: string; command?: string } = {},
): WrapResult {
  const absClient = path.resolve(clientFilePath);
  const rawContent = fs.readFileSync(absClient, 'utf8');
  const parsed = JSON.parse(rawContent) as Record<string, unknown>;
  const { servers, alreadyWrapped } = parseMcpServersConfig(parsed);

  const stateDir = path.resolve(options.stateDir ?? path.join(path.dirname(absClient), '.mcpfold'));
  fs.mkdirSync(stateDir, { recursive: true });
  const serversPath = path.join(stateDir, 'servers.json');
  const catalogPath = path.join(stateDir, 'catalog.json');
  const backupPath = `${absClient}.mcpfold-backup.json`;

  if (alreadyWrapped && servers.length === 1 && servers[0].name === 'mcpfold') {
    return {
      clientFile: absClient,
      backupFile: backupPath,
      serversExtractedPath: serversPath,
      serverCount: 0,
      wrapped: false,
    };
  }

  fs.writeFileSync(backupPath, rawContent, 'utf8');
  const mcpServersMap: Record<string, unknown> = {};
  for (const s of servers) {
    if (s.name === 'mcpfold') continue;
    mcpServersMap[s.name] = {
      command: s.command,
      args: s.args,
      ...(s.env ? { env: s.env } : {}),
      ...(s.cwd ? { cwd: s.cwd } : {}),
      ...(s.disabled ? { disabled: true } : {}),
    };
  }
  fs.writeFileSync(serversPath, JSON.stringify({ mcpServers: mcpServersMap }, null, 2), 'utf8');

  const runnerCmd = options.command ?? 'npx';
  const runnerArgs =
    runnerCmd === 'npx'
      ? ['-y', 'mcpfold', 'serve', '--config', serversPath, '--catalog', catalogPath]
      : ['serve', '--config', serversPath, '--catalog', catalogPath];

  const updatedRoot: Record<string, unknown> = {
    ...parsed,
    mcpServers: {
      mcpfold: {
        command: runnerCmd,
        args: runnerArgs,
      },
    },
  };
  fs.writeFileSync(absClient, JSON.stringify(updatedRoot, null, 2), 'utf8');

  return {
    clientFile: absClient,
    backupFile: backupPath,
    serversExtractedPath: serversPath,
    serverCount: Object.keys(mcpServersMap).length,
    wrapped: true,
  };
}

/** Restores an original MCP client config from its `.mcpfold-backup.json` file. */
export function unwrapClientConfigFile(clientFilePath: string): { restoredFrom: string; target: string } {
  const absClient = path.resolve(clientFilePath);
  const backupPath = `${absClient}.mcpfold-backup.json`;
  if (!fs.existsSync(backupPath)) {
    throw new Error(`No mcpfold backup found at ${backupPath}`);
  }
  const backupRaw = fs.readFileSync(backupPath, 'utf8');
  fs.writeFileSync(absClient, backupRaw, 'utf8');
  return { restoredFrom: backupPath, target: absClient };
}
