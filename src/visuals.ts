import type { AuditReport, BenchmarkMetrics } from './types.js';

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Generates a share-ready dark-mode SVG Before/After Scorecard from an AuditReport.
 */
export function renderAuditScorecardSvg(report: AuditReport): string {
  const width = 820;
  const rows = report.servers.slice(0, 5);
  const height = 270 + Math.max(1, rows.length) * 34;
  const maxServerTokens = Math.max(1, ...rows.map((s) => s.schemaTokens));
  const afterBarWidth =
    report.beforeTokensPerTurn > 0
      ? Math.max(10, Math.round((report.afterFoldedTokensPerTurn / report.beforeTokensPerTurn) * 520))
      : 10;

  const clientBadgeText =
    report.clientsScanned.length > 0
      ? report.clientsScanned.join(' · ')
      : 'Claude Code · Antigravity · Cursor';

  const serverBars = rows
    .map((srv, idx) => {
      const y = 225 + idx * 34;
      const barW = Math.max(16, Math.round((srv.schemaTokens / maxServerTokens) * 400));
      return [
        `<text x="36" y="${y + 16}" fill="#E2E8F0" font-size="13" font-family="ui-monospace,SFMono-Regular,Menlo,monospace">${escapeXml(srv.name.slice(0, 18))}</text>`,
        `<text x="195" y="${y + 16}" fill="#94A3B8" font-size="11" font-family="ui-sans-serif,system-ui,sans-serif">${escapeXml(srv.client)}</text>`,
        `<rect x="290" y="${y + 3}" width="${barW}" height="16" rx="4" fill="#38BDF8" opacity="0.85"/>`,
        `<text x="706" y="${y + 16}" text-anchor="end" fill="#F8FAFC" font-size="12" font-family="ui-monospace,SFMono-Regular,Menlo,monospace">${srv.schemaTokens.toLocaleString('en-US')} tok (${srv.toolCount}t)</text>`,
      ].join('\n    ');
    })
    .join('\n    ');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="mcpfold Audit Scorecard">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0B1120"/>
      <stop offset="100%" stop-color="#111827"/>
    </linearGradient>
    <linearGradient id="accent" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#22C55E"/>
      <stop offset="100%" stop-color="#38BDF8"/>
    </linearGradient>
  </defs>
  <rect width="${width}" height="${height}" rx="16" fill="url(#bg)" stroke="#1E293B" stroke-width="1.5"/>
  <text x="36" y="42" fill="#F8FAFC" font-size="22" font-weight="700" font-family="ui-sans-serif,system-ui,sans-serif">mcpfold Context Audit</text>
  <text x="36" y="64" fill="#94A3B8" font-size="13" font-family="ui-sans-serif,system-ui,sans-serif">Targets: ${escapeXml(clientBadgeText)} · ${report.totalServers} server(s) · ${report.totalTools} tools</text>
  <rect x="615" y="24" width="170" height="36" rx="18" fill="#052E16" stroke="#22C55E" stroke-width="1"/>
  <text x="700" y="47" text-anchor="middle" fill="#4ADE80" font-size="15" font-weight="700" font-family="ui-sans-serif,system-ui,sans-serif">-${report.savingsPct}% Schema Tax</text>

  <text x="36" y="106" fill="#94A3B8" font-size="12" font-family="ui-sans-serif,system-ui,sans-serif">BEFORE (Raw MCP schemas / turn)</text>
  <rect x="36" y="116" width="520" height="22" rx="6" fill="#EF4444" opacity="0.88"/>
  <text x="572" y="132" fill="#FCA5A5" font-size="14" font-weight="700" font-family="ui-monospace,SFMono-Regular,Menlo,monospace">${report.beforeTokensPerTurn.toLocaleString('en-US')} tokens / turn</text>

  <text x="36" y="160" fill="#94A3B8" font-size="12" font-family="ui-sans-serif,system-ui,sans-serif">AFTER mcpfold (4 folded meta-tools / turn)</text>
  <rect x="36" y="170" width="${afterBarWidth}" height="22" rx="6" fill="url(#accent)"/>
  <text x="${36 + afterBarWidth + 14}" y="186" fill="#4ADE80" font-size="14" font-weight="700" font-family="ui-monospace,SFMono-Regular,Menlo,monospace">${report.afterFoldedTokensPerTurn.toLocaleString('en-US')} tokens / turn (saves ${report.tokensSavedPerTurn.toLocaleString('en-US')} / turn)</text>

  <line x1="36" y1="208" x2="784" y2="208" stroke="#1E293B" stroke-width="1"/>
  ${serverBars || '<text x="36" y="242" fill="#64748B" font-size="13" font-family="ui-sans-serif,system-ui,sans-serif">No MCP servers found in scan.</text>'}
  <text x="36" y="${height - 16}" fill="#64748B" font-size="11" font-family="ui-monospace,SFMono-Regular,Menlo,monospace">Generated offline by mcpfold · 0 runtime deps · 100% local</text>
</svg>
`;
}

/**
 * Generates an interactive standalone HTML Audit Dashboard (zero external assets).
 */
export function renderAuditHtmlDashboard(report: AuditReport): string {
  const payloadJson = JSON.stringify(report).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>mcpfold — MCP Context &amp; Token X-Ray</title>
<style>
  :root { color-scheme: dark; --bg: #070b14; --card: #0f172a; --border: #1e293b; --text: #f8fafc; --muted: #94a3b8; --green: #22c55e; --red: #ef4444; --cyan: #38bdf8; }
  body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); padding: 28px; }
  .wrap { max-width: 1020px; margin: 0 auto; }
  .header { display: flex; justify-content: space-between; align-items: center; gap: 16px; flex-wrap: wrap; margin-bottom: 24px; }
  .badge { background: rgba(34, 197, 94, 0.14); border: 1px solid rgba(34, 197, 94, 0.45); color: #4ade80; padding: 8px 14px; border-radius: 999px; font-weight: 700; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 14px; margin-bottom: 24px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 16px; }
  .label { color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: 0.05em; }
  .val { font-size: 26px; font-weight: 700; margin-top: 6px; font-variant-numeric: tabular-nums; }
  .controls { display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 16px; }
  input, button { background: var(--card); border: 1px solid var(--border); color: var(--text); padding: 8px 12px; border-radius: 8px; font-size: 13px; }
  button.active { border-color: var(--cyan); color: var(--cyan); }
  table { width: 100%; border-collapse: collapse; background: var(--card); border: 1px solid var(--border); border-radius: 12px; overflow: hidden; }
  th, td { text-align: left; padding: 12px 14px; border-bottom: 1px solid var(--border); font-size: 13px; }
  th { color: var(--muted); font-weight: 600; }
  .bar-bg { width: 140px; height: 8px; background: #1e293b; border-radius: 999px; overflow: hidden; }
  .bar-fill { height: 100%; background: linear-gradient(90deg, var(--cyan), var(--green)); }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: #cbd5e1; }
</style>
</head>
<body>
<div class="wrap">
  <div class="header">
    <div>
      <h1 style="margin:0;font-size:26px;">mcpfold Context X-Ray</h1>
      <div style="color:var(--muted);margin-top:4px;">Zero-dependency local MCP schema &amp; token audit</div>
    </div>
    <div class="badge">-${report.savingsPct}% tokens per turn</div>
  </div>
  <div class="grid">
    <div class="card"><div class="label">Before (per turn)</div><div class="val" style="color:var(--red)">${report.beforeTokensPerTurn.toLocaleString('en-US')} tok</div></div>
    <div class="card"><div class="label">After mcpfold</div><div class="val" style="color:var(--green)">${report.afterFoldedTokensPerTurn.toLocaleString('en-US')} tok</div></div>
    <div class="card"><div class="label">10-Turn Savings</div><div class="val" style="color:var(--cyan)">${(report.projected10TurnRawTokens - report.projected10TurnFoldedTokens).toLocaleString('en-US')} tok</div></div>
    <div class="card"><div class="label">Servers / Tools</div><div class="val">${report.totalServers} / ${report.totalTools}</div></div>
  </div>
  <div class="controls">
    <input id="q" placeholder="Filter server or tool..." />
    <button class="active" data-client="all">All Clients</button>
    <button data-client="claude-code">Claude Code</button>
    <button data-client="antigravity">Antigravity</button>
    <button data-client="cursor">Cursor</button>
  </div>
  <table>
    <thead><tr><th>Server</th><th>Client</th><th>Tools</th><th>Schema Weight</th><th>Tokens / Turn</th><th>Heaviest Tools</th></tr></thead>
    <tbody id="rows"></tbody>
  </table>
</div>
<script>
const REPORT = ${payloadJson};
const tbody = document.getElementById('rows');
const q = document.getElementById('q');
let clientFilter = 'all';
const maxTok = Math.max(1, ...REPORT.servers.map(s => s.schemaTokens));
function render() {
  const term = q.value.trim().toLowerCase();
  const filtered = REPORT.servers.filter(s => {
    if (clientFilter !== 'all' && s.client !== clientFilter) return false;
    if (!term) return true;
    return s.name.toLowerCase().includes(term) || s.topTools.some(t => t.name.toLowerCase().includes(term));
  });
  tbody.innerHTML = filtered.map(s => {
    const pct = Math.max(4, Math.round((s.schemaTokens / maxTok) * 100));
    const top = s.topTools.slice(0, 3).map(t => t.name + ' (' + t.estimatedTokens + ')').join(', ') || s.source;
    return '<tr><td><strong>' + s.name + '</strong></td><td><code>' + s.client + '</code></td><td>' + s.toolCount + '</td><td><div class="bar-bg"><div class="bar-fill" style="width:' + pct + '%"></div></div></td><td>' + s.schemaTokens.toLocaleString('en-US') + '</td><td><code>' + top + '</code></td></tr>';
  }).join('') || '<tr><td colspan="6" style="color:var(--muted)">No matching servers</td></tr>';
}
q.addEventListener('input', render);
document.querySelectorAll('button[data-client]').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('button[data-client]').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    clientFilter = btn.dataset.client;
    render();
  });
});
render();
</script>
</body>
</html>`;
}

/**
 * Renders a benchmark comparison SVG directly from measured `mcpfold bench` metrics.
 */
export function renderBenchmarkCardSvg(metrics: BenchmarkMetrics): string {
  const width = 820;
  const height = 285;
  const schemaAfterW = Math.max(12, Math.round((metrics.foldedMetaTokens / Math.max(1, metrics.rawSchemaTokens)) * 460));
  const payloadAfterW = Math.max(12, Math.round((metrics.foldedWorkflowPayloadTokens / Math.max(1, metrics.rawWorkflowPayloadTokens)) * 460));
  const turnAfterW = Math.round((metrics.turnsWithFold / Math.max(1, metrics.turnsWithoutFold)) * 460);

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="mcpfold Verified Benchmark">
  <rect width="${width}" height="${height}" rx="16" fill="#0B1120" stroke="#1E293B" stroke-width="1.5"/>
  <text x="34" y="40" fill="#F8FAFC" font-size="21" font-weight="700" font-family="ui-sans-serif,system-ui,sans-serif">mcpfold Verified Local Benchmark (${metrics.fixtureTools}-Tool Enterprise MCP Fixture)</text>
  <text x="34" y="62" fill="#94A3B8" font-size="13" font-family="ui-sans-serif,system-ui,sans-serif">Cold boot: ${metrics.coldBootMs} ms · ${metrics.secretsRedacted} secrets redacted · ${metrics.injectionsFlagged} prompt injection blocked · CLI mode: -${metrics.cliReductionPct}% schema tokens</text>

  <text x="34" y="102" fill="#CBD5E1" font-size="13" font-family="ui-sans-serif,system-ui,sans-serif">Upfront Schema Tax</text>
  <rect x="200" y="88" width="460" height="10" rx="4" fill="#EF4444" opacity="0.85"/>
  <rect x="200" y="102" width="${schemaAfterW}" height="10" rx="4" fill="#22C55E"/>
  <text x="676" y="106" fill="#4ADE80" font-size="13" font-weight="700" font-family="ui-monospace,SFMono-Regular,Menlo,monospace">-${metrics.schemaReductionPct}% (${metrics.rawSchemaTokens} -&gt; ${metrics.foldedMetaTokens})</text>

  <text x="34" y="156" fill="#CBD5E1" font-size="13" font-family="ui-sans-serif,system-ui,sans-serif">Workflow Output Bloat</text>
  <rect x="200" y="142" width="460" height="10" rx="4" fill="#EF4444" opacity="0.85"/>
  <rect x="200" y="156" width="${payloadAfterW}" height="10" rx="4" fill="#38BDF8"/>
  <text x="676" y="160" fill="#38BDF8" font-size="13" font-weight="700" font-family="ui-monospace,SFMono-Regular,Menlo,monospace">-${metrics.payloadReductionPct}% (${metrics.rawWorkflowPayloadTokens} -&gt; ${metrics.foldedWorkflowPayloadTokens})</text>

  <text x="34" y="210" fill="#CBD5E1" font-size="13" font-family="ui-sans-serif,system-ui,sans-serif">LLM Round-Trips</text>
  <rect x="200" y="196" width="460" height="10" rx="4" fill="#EF4444" opacity="0.85"/>
  <rect x="200" y="210" width="${turnAfterW}" height="10" rx="4" fill="#A855F7"/>
  <text x="676" y="214" fill="#C084FC" font-size="13" font-weight="700" font-family="ui-monospace,SFMono-Regular,Menlo,monospace">-${metrics.turnsReductionPct}% (${metrics.turnsWithoutFold} turns -&gt; ${metrics.turnsWithFold} turn)</text>

  <line x1="34" y1="242" x2="786" y2="242" stroke="#1E293B"/>
  <text x="34" y="264" fill="#F8FAFC" font-size="13" font-weight="600" font-family="ui-monospace,SFMono-Regular,Menlo,monospace">End-to-End 4-Step Session Total: ${metrics.total1TurnSessionRawTokens.toLocaleString('en-US')} -&gt; ${metrics.total1TurnSessionFoldedTokens.toLocaleString('en-US')} tokens (-${metrics.sessionTokenReductionPct}%) · Reproduce: npx mcpfold bench</text>
</svg>
`;
}
