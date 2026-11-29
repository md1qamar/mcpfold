import readline from 'node:readline';
import { compactToolOutput } from './compactor.js';
import { executePipeline } from './pipeline.js';
import { LazyServerPool } from './stdio-client.js';
import { Bm25ToolIndex, estimateTokens } from './tokenizer.js';
import type { FoldCatalog, IndexedTool, McpServerConfig, McpToolDef } from './types.js';

export interface ProxyRuntimeOptions {
  servers: McpServerConfig[];
  catalog: FoldCatalog;
  pinnedTools?: string[];
  defaultMaxOutputTokens?: number;
}

const META_TOOLS: McpToolDef[] = [
  {
    name: 'search_tools',
    description: 'Search across all folded MCP tools by keyword or intent. Always run before call_tool.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Action or domain keywords (e.g. "open pull request", "sql query")' },
        server: { type: 'string', description: 'Optional server name filter' },
        limit: { type: 'number', description: 'Max hits (default 8)' },
      },
      required: ['query'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'inspect_tool',
    description: 'Get the exact JSON parameter schema for a folded tool before calling it.',
    inputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string', description: 'Tool name or server.tool ID from search_tools' },
        server: { type: 'string', description: 'Optional server name if tool name is ambiguous' },
      },
      required: ['tool'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'call_tool',
    description: 'Invoke a folded MCP tool with optional field projection, output token cap, and secret redaction.',
    inputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string', description: 'Tool name or server.tool ID' },
        args: { type: 'object', description: 'Tool arguments object' },
        fields: { type: 'array', items: { type: 'string' }, description: 'Dot-path fields to keep from JSON output' },
        maxTokens: { type: 'number', description: 'Output token cap (default 1500)' },
      },
      required: ['tool'],
    },
  },
  {
    name: 'pipe_tools',
    description: 'Chain multiple MCP tool calls + filter/transform JSON locally in ONE turn inside a sandbox.',
    inputSchema: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          description: 'Declarative sequence: [{ id, tool, args, fields }] with {{step0.key}} templating',
          items: { type: 'object' },
        },
        script: { type: 'string', description: 'Optional async JS body using await call("server.tool", args)' },
        fields: { type: 'array', items: { type: 'string' }, description: 'Final fields projection' },
        maxTokens: { type: 'number', description: 'Max output tokens for final result' },
      },
    },
  },
];

/**
 * In-process MCP router/proxy engine powering `mcpfold serve` and deterministic unit tests.
 */
export class McpFoldProxyEngine {
  private readonly pool: LazyServerPool;
  private readonly index: Bm25ToolIndex;
  private readonly toolsById = new Map<string, IndexedTool>();
  private readonly toolsByShortName = new Map<string, IndexedTool[]>();
  private readonly pinnedSet: Set<string>;
  private readonly defaultMaxOutputTokens: number;

  constructor(private readonly options: ProxyRuntimeOptions) {
    this.pool = new LazyServerPool(options.servers);
    this.index = new Bm25ToolIndex(options.catalog.tools);
    this.pinnedSet = new Set((options.pinnedTools ?? []).map((t) => t.trim()).filter(Boolean));
    this.defaultMaxOutputTokens = options.defaultMaxOutputTokens ?? 1500;

    for (const tool of options.catalog.tools) {
      this.toolsById.set(tool.id, tool);
      const list = this.toolsByShortName.get(tool.name) ?? [];
      list.push(tool);
      this.toolsByShortName.set(tool.name, list);
    }
  }

  get activeServerProcesses(): number {
    return this.pool.activeProcessCount;
  }

  /** Returns the ultra-compact tool surface exposed to the AI coding agent. */
  getExposedTools(): McpToolDef[] {
    const exposed: McpToolDef[] = [...META_TOOLS];
    for (const tool of this.options.catalog.tools) {
      if (this.pinnedSet.has(tool.id) || this.pinnedSet.has(tool.name)) {
        exposed.push({
          name: `pin__${tool.server}__${tool.name}`,
          description: tool.description,
          inputSchema: tool.inputSchema,
          ...(tool.annotations ? { annotations: tool.annotations } : {}),
        });
      }
    }
    return exposed;
  }

  getExposedSchemaTokens(): number {
    return estimateTokens(this.getExposedTools());
  }

  /** Resolves "server.tool" or unambiguous "tool" to a concrete IndexedTool. */
  resolveTool(toolRef: string, serverHint?: string): IndexedTool {
    if (serverHint) {
      const qualified = `${serverHint}.${toolRef.replace(`${serverHint}.`, '')}`;
      const match = this.toolsById.get(qualified);
      if (match) return match;
    }
    if (this.toolsById.has(toolRef)) {
      return this.toolsById.get(toolRef)!;
    }
    const candidates = this.toolsByShortName.get(toolRef) ?? [];
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1) {
      throw new Error(
        `Ambiguous tool "${toolRef}" exists on servers: ${candidates.map((c) => c.id).join(', ')}. Use server.tool.`,
      );
    }
    throw new Error(`Unknown tool "${toolRef}". Run search_tools to discover valid tool IDs.`);
  }

  /** Handles an incoming MCP JSON-RPC request and returns a JSON-RPC response payload (or null for notifications). */
  async handleJsonRpcRequest(req: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    const method = typeof req.method === 'string' ? req.method : '';
    const hasId = req.id !== undefined && req.id !== null;
    const params = (req.params && typeof req.params === 'object' ? req.params : {}) as Record<string, unknown>;

    if (!hasId) {
      return null;
    }

    try {
      if (method === 'initialize') {
        return okResponse(req.id, {
          protocolVersion: '2025-03-26',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'mcpfold', version: '0.1.0' },
        });
      }
      if (method === 'ping') {
        return okResponse(req.id, {});
      }
      if (method === 'tools/list') {
        return okResponse(req.id, { tools: this.getExposedTools() });
      }
      if (method === 'tools/call') {
        const name = typeof params.name === 'string' ? params.name : '';
        const args = (params.arguments && typeof params.arguments === 'object'
          ? params.arguments
          : {}) as Record<string, unknown>;
        const result = await this.dispatchToolCall(name, args);
        return okResponse(req.id, result);
      }
      return errResponse(req.id, -32601, `Method not found: ${method}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return errResponse(req.id, -32603, msg);
    }
  }

  async dispatchToolCall(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
    if (name === 'search_tools') {
      const query = typeof args.query === 'string' ? args.query : '';
      const server = typeof args.server === 'string' ? args.server : undefined;
      const limit = typeof args.limit === 'number' ? args.limit : 8;
      const hits = this.index.search(query, { server, limit });
      return textResult({
        query,
        totalIndexedTools: this.options.catalog.tools.length,
        hits,
      });
    }

    if (name === 'inspect_tool') {
      const toolRef = typeof args.tool === 'string' ? args.tool : '';
      const server = typeof args.server === 'string' ? args.server : undefined;
      const found = this.resolveTool(toolRef, server);
      return textResult({
        id: found.id,
        description: found.description,
        inputSchema: found.inputSchema,
        annotations: found.annotations ?? {},
      });
    }

    if (name === 'call_tool') {
      const toolRef = typeof args.tool === 'string' ? args.tool : '';
      const resolved = this.resolveTool(toolRef);
      this.index.recordUsage(resolved.id);
      const innerArgs = (args.args && typeof args.args === 'object' ? args.args : {}) as Record<string, unknown>;
      const fields = Array.isArray(args.fields) ? args.fields.map(String) : undefined;
      const maxTokens = typeof args.maxTokens === 'number' ? args.maxTokens : this.defaultMaxOutputTokens;

      const raw = await this.pool.callTool(resolved.server, resolved.name, innerArgs);
      const compacted = compactToolOutput(raw, {
        fields,
        maxTokens,
        redactSecrets: true,
        guardInjections: true,
      });
      return textResult({
        tool: resolved.id,
        data: compacted.value,
        _mcpfold: compacted.meta,
      });
    }

    if (name === 'pipe_tools') {
      const execution = await executePipeline(
        {
          steps: Array.isArray(args.steps) ? (args.steps as never[]) : undefined,
          script: typeof args.script === 'string' ? args.script : undefined,
          fields: Array.isArray(args.fields) ? args.fields.map(String) : undefined,
          maxTokens: typeof args.maxTokens === 'number' ? args.maxTokens : this.defaultMaxOutputTokens,
        },
        async (toolId, stepArgs) => {
          const resolved = this.resolveTool(toolId);
          this.index.recordUsage(resolved.id);
          return this.pool.callTool(resolved.server, resolved.name, stepArgs);
        },
      );
      return textResult(execution);
    }

    if (name.startsWith('pin__')) {
      const rest = name.slice('pin__'.length);
      const sep = rest.indexOf('__');
      if (sep > 0) {
        const server = rest.slice(0, sep);
        const toolName = rest.slice(sep + 2);
        const raw = await this.pool.callTool(server, toolName, args);
        const compacted = compactToolOutput(raw, {
          maxTokens: this.defaultMaxOutputTokens,
          redactSecrets: true,
          guardInjections: true,
        });
        return textResult({ tool: `${server}.${toolName}`, data: compacted.value, _mcpfold: compacted.meta });
      }
    }

    throw new Error(`Unknown meta-tool "${name}". Exposed: search_tools, inspect_tool, call_tool, pipe_tools.`);
  }

  async close(): Promise<void> {
    await this.pool.closeAll();
  }
}

/** Runs the stdio JSON-RPC 2.0 loop for `mcpfold serve` without polluting stdout. */
export async function serveStdioProxy(options: ProxyRuntimeOptions): Promise<void> {
  const engine = new McpFoldProxyEngine(options);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      process.stdout.write(JSON.stringify(errResponse(null, -32700, 'Parse error')) + '\n');
      return;
    }
    const reply = await engine.handleJsonRpcRequest(parsed);
    if (reply) {
      process.stdout.write(JSON.stringify(reply) + '\n');
    }
  });

  await new Promise<void>((resolve) => {
    rl.on('close', () => resolve());
    process.on('SIGINT', () => resolve());
    process.on('SIGTERM', () => resolve());
  });
  await engine.close();
}

function okResponse(id: unknown, result: unknown): Record<string, unknown> {
  return { jsonrpc: '2.0', id, result };
}

function errResponse(id: unknown, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function textResult(payload: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
  };
}
