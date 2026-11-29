import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import type { McpServerConfig, McpToolDef } from './types.js';

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface InitializeInfo {
  protocolVersion?: string;
  serverInfo?: { name?: string; version?: string };
}

/**
 * Minimal zero-dependency stdio JSON-RPC 2.0 client for talking to local MCP servers.
 */
export class StdioMcpClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly stdoutViolations: string[] = [];
  private readonly stderrLines: string[] = [];
  private closed = false;
  private initialized = false;
  private readonly timeoutMs: number;

  constructor(
    private readonly config: McpServerConfig,
    options: { timeoutMs?: number } = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  /** Connects to the downstream child process and completes MCP initialize handshake. */
  async connect(): Promise<InitializeInfo> {
    if (this.initialized && this.child && !this.closed) {
      return {};
    }

    const childEnv: NodeJS.ProcessEnv = { ...process.env, ...(this.config.env ?? {}) };
    const child = spawn(this.config.command, this.config.args, {
      cwd: this.config.cwd || process.cwd(),
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    this.closed = false;

    const stderrRl = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
    stderrRl.on('line', (line) => {
      if (this.stderrLines.length < 40) this.stderrLines.push(line);
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl = rl;
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        this.stdoutViolations.push(trimmed.slice(0, 120));
        return;
      }
      if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error && typeof msg.error === 'object') {
          const errObj = msg.error as { message?: string; code?: number };
          entry.reject(new Error(errObj.message || `MCP error ${errObj.code ?? -32000}`));
        } else {
          entry.resolve(msg.result);
        }
      }
    });

    child.on('error', (err) => {
      this.rejectAll(new Error(`Failed to start "${this.config.name}": ${err.message}`));
    });
    child.on('exit', (code, signal) => {
      if (!this.closed) {
        this.closed = true;
        const tail = this.stderrLines.slice(-3).join(' | ');
        this.rejectAll(
          new Error(
            `Server "${this.config.name}" exited unexpectedly (code=${code}, signal=${signal})${tail ? `: ${tail}` : ''}`,
          ),
        );
      }
    });

    const initResult = (await this.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'mcpfold', version: '0.1.0' },
    })) as InitializeInfo;

    this.notify('notifications/initialized', {});
    this.initialized = true;
    return initResult ?? {};
  }

  /** Fetches all tools exposed by this downstream server (follows cursor pagination). */
  async listTools(): Promise<McpToolDef[]> {
    await this.connect();
    const tools: McpToolDef[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const res = (await this.request(
        'tools/list',
        cursor ? { cursor } : {},
      )) as { tools?: McpToolDef[]; nextCursor?: string } | undefined;
      if (res && Array.isArray(res.tools)) {
        tools.push(...res.tools);
      }
      if (!res?.nextCursor) break;
      cursor = res.nextCursor;
    }
    return tools;
  }

  /** Invokes a tool by name with JSON arguments on the connected server. */
  async callTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    await this.connect();
    return this.request('tools/call', { name, arguments: args });
  }

  getDiagnostics(): { stdoutViolations: string[]; stderrTail: string[] } {
    return {
      stdoutViolations: [...this.stdoutViolations],
      stderrTail: [...this.stderrLines.slice(-10)],
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.initialized = false;
    this.rejectAll(new Error(`Connection closed for "${this.config.name}"`));
    this.rl?.close();
    this.rl = null;
    if (this.child && !this.child.killed) {
      this.child.stdin.end();
      this.child.kill();
    }
    this.child = null;
  }

  private request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.child || this.closed) {
      return Promise.reject(new Error(`Server "${this.config.name}" is not connected`));
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request "${method}" timed out after ${this.timeoutMs}ms on "${this.config.name}"`));
      }, this.timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      this.child!.stdin.write(payload, 'utf8', (err) => {
        if (err && this.pending.has(id)) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.child || this.closed) return;
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n', 'utf8');
  }

  private rejectAll(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }
}

/**
 * Manages lazy downstream server connections so idle servers consume 0 RAM and 0 startup time.
 */
export class LazyServerPool {
  private readonly clients = new Map<string, StdioMcpClient>();
  private readonly configs = new Map<string, McpServerConfig>();

  constructor(configs: McpServerConfig[], private readonly timeoutMs = 15_000) {
    for (const cfg of configs) {
      if (!cfg.disabled) {
        this.configs.set(cfg.name, cfg);
      }
    }
  }

  /** Returns number of currently spawned child server processes. */
  get activeProcessCount(): number {
    return this.clients.size;
  }

  async getClient(serverName: string): Promise<StdioMcpClient> {
    const existing = this.clients.get(serverName);
    if (existing) return existing;

    const cfg = this.configs.get(serverName);
    if (!cfg) {
      throw new Error(`Unknown MCP server "${serverName}". Configured: ${Array.from(this.configs.keys()).join(', ') || 'none'}`);
    }
    const client = new StdioMcpClient(cfg, { timeoutMs: this.timeoutMs });
    this.clients.set(serverName, client);
    try {
      await client.connect();
      return client;
    } catch (err) {
      this.clients.delete(serverName);
      await client.close();
      throw err;
    }
  }

  async callTool(serverName: string, toolName: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const client = await this.getClient(serverName);
    return client.callTool(toolName, args);
  }

  async closeAll(): Promise<void> {
    const list = Array.from(this.clients.values());
    this.clients.clear();
    await Promise.allSettled(list.map((c) => c.close()));
  }
}
