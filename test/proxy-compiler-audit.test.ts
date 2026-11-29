import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import readline from 'node:readline';
import { promisify } from 'node:util';
import {
  compileServersToCli,
  discoverMcpConfigs,
  McpFoldProxyEngine,
  renderAuditHtmlDashboard,
  renderAuditScorecardSvg,
  renderBenchmarkCardSvg,
  runAudit,
  runLiveBenchmark,
  syncCatalogFromServers,
  unwrapClientConfigFile,
  wrapClientConfigFile,
  writeBenchmarkFixtureServer,
} from '../src/index.js';

const execFileAsync = promisify(execFile);

test('syncCatalogFromServers + McpFoldProxyEngine performs lazy spawn, search, inspect, pin, and 1-turn pipe_tools', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpfold-proxy-test-'));
  try {
    const serverPath = path.join(tempDir, 'fixture-server.mjs');
    writeBenchmarkFixtureServer(serverPath);

    const cfg = { name: 'enterprise', command: process.execPath, args: [serverPath] };
    const catalog = await syncCatalogFromServers([cfg], { timeoutMs: 10_000 });
    assert.equal(catalog.tools.length, 48);
    assert.ok(catalog.totalRawTokens > 4000);

    const engine = new McpFoldProxyEngine({
      servers: [cfg],
      catalog,
      pinnedTools: ['enterprise.list_issues'],
      defaultMaxOutputTokens: 350,
    });

    // Zero child processes spawned at startup when catalog is cached.
    assert.equal(engine.activeServerProcesses, 0);

    const listRes = (await engine.handleJsonRpcRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    })) as { result: { tools: Array<{ name: string }> } };

    const exposedNames = listRes.result.tools.map((t) => t.name);
    assert.deepEqual(exposedNames.slice(0, 4), ['search_tools', 'inspect_tool', 'call_tool', 'pipe_tools']);
    assert.ok(exposedNames.includes('pin__enterprise__list_issues'));
    assert.ok(engine.getExposedSchemaTokens() < catalog.totalRawTokens * 0.25);

    const searchRes = (await engine.handleJsonRpcRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'search_tools', arguments: { query: 'get_issue' } },
    })) as { result: { content: Array<{ text: string }> } };
    const searchJson = JSON.parse(searchRes.result.content[0].text) as { hits: Array<{ id: string }> };
    assert.equal(searchJson.hits[0].id, 'enterprise.get_issue');
    assert.equal(engine.activeServerProcesses, 0, 'search_tools must not spawn child server');

    // Declarative multi-step 1-turn pipeline with {{step0.items[0].number}} template resolution.
    const pipeRes = (await engine.handleJsonRpcRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'pipe_tools',
        arguments: {
          maxTokens: 300,
          steps: [
            { id: 'list', tool: 'enterprise.list_issues', args: { repo: 'core' }, fields: ['number', 'title'] },
            { id: 'detail', tool: 'enterprise.get_issue', args: { issueNumber: '{{list.items[0].number}}' }, fields: ['number', 'title', 'debugToken'] },
          ],
        },
      },
    })) as { result: { content: Array<{ text: string }> } };

    assert.equal(engine.activeServerProcesses, 1, 'server should lazy-spawn only once invoked');
    const pipePayload = JSON.parse(pipeRes.result.content[0].text) as {
      result: { number: number; title: string; debugToken: string };
      trace: { turnsWithoutFold: number; turnsWithFold: number; turnsSaved: number; redactions: unknown[] };
    };
    assert.equal(pipePayload.result.number, 100);
    assert.ok(pipePayload.result.debugToken.includes('[REDACTED:'));
    assert.equal(pipePayload.trace.turnsWithoutFold, 2);
    assert.equal(pipePayload.trace.turnsWithFold, 1);
    assert.equal(pipePayload.trace.turnsSaved, 1);

    await engine.close();
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('compileServersToCli emits runnable standalone zero-dep CLI + compact SKILL.md', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpfold-eject-test-'));
  try {
    const serverPath = path.join(tempDir, 'fixture-server.mjs');
    writeBenchmarkFixtureServer(serverPath);

    const cfg = { name: 'enterprise', command: process.execPath, args: [serverPath] };
    const catalog = await syncCatalogFromServers([cfg], { timeoutMs: 10_000 });
    const outDir = path.join(tempDir, 'ejected');
    const bundles = compileServersToCli([cfg], catalog, outDir);

    assert.equal(bundles.length, 1);
    assert.ok(fs.existsSync(bundles[0].cliPath));
    assert.ok(fs.existsSync(bundles[0].skillPath));
    assert.ok(bundles[0].reductionPct > 75, `Expected >75% schema reduction, got ${bundles[0].reductionPct}%`);

    const listExec = await execFileAsync(process.execPath, [bundles[0].cliPath, '--list']);
    assert.ok(listExec.stdout.includes('list_issues'));

    const callExec = await execFileAsync(process.execPath, [bundles[0].cliPath, 'summarize_sprint_notes', '--issueNumber', '42']);
    assert.ok(callExec.stdout.includes('Sprint notes compiled cleanly'));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('discoverMcpConfigs, wrap/unwrap, runAudit, visuals, and runLiveBenchmark work across Claude Code, Antigravity, and Cursor layouts', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpfold-audit-test-'));
  try {
    const cwd = path.join(tempDir, 'project');
    const home = path.join(tempDir, 'home');
    fs.mkdirSync(path.join(cwd, '.cursor'), { recursive: true });
    fs.mkdirSync(path.join(home, '.gemini', 'antigravity'), { recursive: true });

    const sampleServers = {
      mcpServers: {
        github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] },
        playwright: { command: 'npx', args: ['@playwright/mcp@latest'] },
      },
    };
    const claudeFile = path.join(cwd, '.mcp.json');
    const antigravityFile = path.join(home, '.gemini', 'antigravity', 'mcp_config.json');
    const cursorFile = path.join(cwd, '.cursor', 'mcp.json');
    fs.writeFileSync(claudeFile, JSON.stringify(sampleServers, null, 2), 'utf8');
    fs.writeFileSync(antigravityFile, JSON.stringify(sampleServers, null, 2), 'utf8');
    fs.writeFileSync(cursorFile, JSON.stringify(sampleServers, null, 2), 'utf8');

    const discovered = discoverMcpConfigs({ cwd, home });
    assert.equal(discovered.length, 3);
    assert.deepEqual(
      discovered.map((d) => d.client),
      ['claude-code', 'antigravity', 'cursor'],
    );

    const auditReport = await runAudit({ cwd, home, live: false });
    assert.equal(auditReport.totalServers, 6);
    assert.ok(auditReport.savingsPct > 90);

    const svg = renderAuditScorecardSvg(auditReport);
    assert.ok(svg.startsWith('<svg') && svg.includes('mcpfold Context Audit'));

    const html = renderAuditHtmlDashboard(auditReport);
    assert.ok(html.includes('mcpfold Context X-Ray') && html.includes('antigravity'));

    // Test safe wrap + exact unwrap rollback.
    const wrapped = wrapClientConfigFile(antigravityFile);
    assert.equal(wrapped.wrapped, true);
    assert.equal(wrapped.serverCount, 2);
    const wrappedJson = JSON.parse(fs.readFileSync(antigravityFile, 'utf8')) as { mcpServers: Record<string, unknown> };
    assert.deepEqual(Object.keys(wrappedJson.mcpServers), ['mcpfold']);

    unwrapClientConfigFile(antigravityFile);
    const restoredJson = JSON.parse(fs.readFileSync(antigravityFile, 'utf8')) as { mcpServers: Record<string, unknown> };
    assert.deepEqual(Object.keys(restoredJson.mcpServers), ['github', 'playwright']);

    const bench = await runLiveBenchmark();
    assert.equal(bench.fixtureTools, 48);
    assert.equal(bench.turnsWithoutFold, 4);
    assert.equal(bench.turnsWithFold, 1);
    assert.ok(bench.schemaReductionPct > 85);
    assert.ok(bench.sessionTokenReductionPct > 85);
    assert.ok(bench.secretsRedacted >= 2);
    assert.ok(bench.injectionsFlagged >= 1);

    const benchSvg = renderBenchmarkCardSvg(bench);
    assert.ok(benchSvg.startsWith('<svg') && benchSvg.includes('Verified Local Benchmark'));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('spawned CLI serve handles real stdio JSON-RPC framing and sandboxed pipe_tools', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpfold-stdio-cli-test-'));
  try {
    const serverPath = path.join(tempDir, 'fixture-server.mjs');
    writeBenchmarkFixtureServer(serverPath);
    const cfgPath = path.join(tempDir, 'mcp.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [serverPath] } } }),
      'utf8',
    );

    const cliPath = path.resolve('dist/cli.js');
    await execFileAsync(process.execPath, [cliPath, 'sync', '--config', cfgPath]);

    const child = spawn(process.execPath, [cliPath, 'serve', '--config', cfgPath, '--pin', 'demo.list_issues'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const responses: Array<Record<string, unknown>> = [];
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      responses.push(JSON.parse(line) as Record<string, unknown>);
    });

    const send = (obj: Record<string, unknown>) => child.stdin.write(JSON.stringify(obj) + '\n');
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    });
    send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'pipe_tools', arguments: { script: 'return { isolated: typeof process === "undefined", ok: true };' } },
    });

    const deadline = Date.now() + 8000;
    while (responses.length < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    child.stdin.end();
    rl.close();
    await new Promise<void>((resolve) => child.on('exit', () => resolve()));

    assert.equal(responses.length, 3);
    const toolsList = (responses.find((r) => r.id === 2)?.result as { tools: Array<{ name: string }> }).tools;
    assert.equal(toolsList.length, 5);
    const pipeContent = (responses.find((r) => r.id === 3)?.result as { content: Array<{ text: string }> }).content[0].text;
    const parsed = JSON.parse(pipeContent) as { result: { isolated: boolean; ok: boolean } };
    assert.deepEqual(parsed.result, { isolated: true, ok: true });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('spawned CLI without subcommand over piped stdio defaults to serve (Glama mcp-proxy compatible)', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpfold-zeroarg-stdio-'));
  try {
    const cliPath = path.resolve('dist/cli.js');
    const child = spawn(process.execPath, [cliPath], {
      cwd: tempDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const responses: Array<Record<string, unknown>> = [];
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      responses.push(JSON.parse(line) as Record<string, unknown>);
    });

    const send = (obj: Record<string, unknown>) => child.stdin.write(JSON.stringify(obj) + '\n');
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'glama-check', version: '1' } },
    });
    send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });

    const deadline = Date.now() + 8000;
    while (responses.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    child.stdin.end();
    rl.close();
    await new Promise<void>((resolve) => child.on('exit', () => resolve()));

    assert.equal(responses.length, 2);
    const toolsList = (responses.find((r) => r.id === 2)?.result as { tools: Array<{ name: string }> }).tools;
    assert.deepEqual(
      toolsList.map((t) => t.name),
      ['search_tools', 'inspect_tool', 'call_tool', 'pipe_tools'],
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
