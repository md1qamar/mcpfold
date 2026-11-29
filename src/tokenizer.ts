import type { IndexedTool, McpToolDef, SearchHit } from './types.js';

const SYNONYM_GROUPS: string[][] = [
  ['pr', 'pull', 'pullrequest', 'merge'],
  ['repo', 'repository', 'git', 'project'],
  ['issue', 'ticket', 'bug', 'task'],
  ['find', 'search', 'query', 'list', 'lookup', 'grep', 'fetch', 'get'],
  ['create', 'new', 'add', 'open', 'make', 'insert', 'write', 'post'],
  ['update', 'edit', 'patch', 'modify', 'change', 'set'],
  ['delete', 'remove', 'rm', 'drop', 'close', 'purge'],
  ['db', 'database', 'sql', 'postgres', 'sqlite', 'mysql', 'table', 'row'],
  ['file', 'fs', 'path', 'dir', 'directory', 'folder', 'read', 'cat'],
  ['web', 'browser', 'page', 'dom', 'screenshot', 'navigate', 'click', 'snapshot'],
  ['auth', 'token', 'login', 'oauth', 'session', 'key', 'secret'],
  ['msg', 'message', 'comment', 'reply', 'thread', 'slack', 'email', 'send'],
  ['run', 'exec', 'execute', 'command', 'shell', 'bash', 'cli', 'test'],
];

const SYNONYM_MAP = new Map<string, string[]>();
for (const group of SYNONYM_GROUPS) {
  for (const term of group) {
    const others = group.filter((other) => other !== term);
    const existing = SYNONYM_MAP.get(term) ?? [];
    SYNONYM_MAP.set(term, Array.from(new Set([...existing, ...others])));
  }
}

/**
 * Estimates LLM token count deterministically from text or JSON values.
 * Uses UTF-8 character/punctuation weighting aligned with standard BPE ranges (~3.6 chars/token for code/JSON).
 */
export function estimateTokens(value: unknown): number {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  if (!text) return 0;
  let structuralChars = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{' || ch === '}' || ch === '[' || ch === ']' || ch === '"' || ch === ':' || ch === ',') {
      structuralChars++;
    }
  }
  const naturalChars = text.length - structuralChars;
  return Math.max(1, Math.ceil(naturalChars / 3.8 + structuralChars / 2.2));
}

/**
 * Splits camelCase, PascalCase, snake_case, kebab-case, dot.case into normalized lowercase tokens.
 */
export function tokenizeIdentifier(input: string): string[] {
  if (!input) return [];
  const spaced = input
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[^A-Za-z0-9]+/g, ' ');
  return spaced
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

/** Expands query tokens with offline developer synonyms while assigning lower weight to expansions. */
function expandQueryTerms(query: string): Array<{ term: string; weight: number }> {
  const baseTerms = Array.from(new Set(tokenizeIdentifier(query)));
  const weighted = new Map<string, number>();
  for (const term of baseTerms) {
    weighted.set(term, 1.0);
    const synonyms = SYNONYM_MAP.get(term);
    if (synonyms) {
      for (const syn of synonyms) {
        if (!weighted.has(syn)) {
          weighted.set(syn, 0.55);
        }
      }
    }
  }
  return Array.from(weighted.entries()).map(([term, weight]) => ({ term, weight }));
}

/** Converts a raw MCP tool definition into an indexed entry with compact signature metadata. */
export function indexMcpTool(server: string, tool: McpToolDef): IndexedTool {
  const schema = tool.inputSchema ?? { type: 'object', properties: {} };
  const props = schema.properties ?? {};
  const requiredSet = new Set(schema.required ?? []);
  const allParams = Object.keys(props);
  const requiredParams = allParams.filter((key) => requiredSet.has(key));
  const optionalParams = allParams.filter((key) => !requiredSet.has(key));
  const payload = {
    name: tool.name,
    description: tool.description ?? '',
    inputSchema: schema,
    ...(tool.annotations ? { annotations: tool.annotations } : {}),
  };
  const serialized = JSON.stringify(payload);
  return {
    id: `${server}.${tool.name}`,
    server,
    name: tool.name,
    description: (tool.description ?? '').trim(),
    inputSchema: schema,
    annotations: tool.annotations,
    schemaBytes: Buffer.byteLength(serialized, 'utf8'),
    estimatedTokens: estimateTokens(serialized),
    requiredParams,
    optionalParams,
  };
}

/** Formats a tiny single-line signature so agents know required parameters without reading full JSON schema. */
export function formatToolSignature(tool: IndexedTool): string {
  const req = tool.requiredParams.map((name) => `${name}*`);
  const opt = tool.optionalParams.slice(0, 4).map((name) => `${name}?`);
  const extraCount = Math.max(0, tool.optionalParams.length - 4);
  const params = [...req, ...opt, ...(extraCount > 0 ? [`+${extraCount}`] : [])];
  return `${tool.id}(${params.join(', ')})`;
}

interface IndexedDoc {
  tool: IndexedTool;
  termFreq: Map<string, number>;
  length: number;
  lowerId: string;
  lowerName: string;
}

/**
 * Deterministic BM25 + developer-synonym tool search index with usage-frequency boost.
 */
export class Bm25ToolIndex {
  private readonly docs: IndexedDoc[] = [];
  private readonly docFreq = new Map<string, number>();
  private readonly avgDocLen: number;
  private readonly callCounts = new Map<string, number>();

  constructor(tools: IndexedTool[]) {
    let totalLen = 0;
    for (const tool of tools) {
      const paramNames = Object.keys(tool.inputSchema.properties ?? {}).join(' ');
      const paramDescs = Object.values(tool.inputSchema.properties ?? {})
        .map((p) => p?.description ?? '')
        .join(' ');
      const docTerms = [
        ...repeatTerms(tokenizeIdentifier(tool.name), 3),
        ...repeatTerms(tokenizeIdentifier(tool.server), 2),
        ...tokenizeIdentifier(tool.description),
        ...tokenizeIdentifier(paramNames),
        ...tokenizeIdentifier(paramDescs),
      ];
      const termFreq = new Map<string, number>();
      for (const term of docTerms) {
        termFreq.set(term, (termFreq.get(term) ?? 0) + 1);
      }
      for (const uniqueTerm of termFreq.keys()) {
        this.docFreq.set(uniqueTerm, (this.docFreq.get(uniqueTerm) ?? 0) + 1);
      }
      totalLen += docTerms.length;
      this.docs.push({
        tool,
        termFreq,
        length: Math.max(1, docTerms.length),
        lowerId: tool.id.toLowerCase(),
        lowerName: tool.name.toLowerCase(),
      });
    }
    this.avgDocLen = this.docs.length > 0 ? Math.max(1, totalLen / this.docs.length) : 1;
  }

  /** Records a tool invocation to gently surface frequently used tools on ambiguous queries. */
  recordUsage(toolId: string): void {
    this.callCounts.set(toolId, (this.callCounts.get(toolId) ?? 0) + 1);
  }

  /** Searches indexed tools by natural-language query or tool keyword, optionally filtered by server. */
  search(query: string, options: { server?: string; limit?: number } = {}): SearchHit[] {
    const limit = Math.max(1, Math.min(25, options.limit ?? 8));
    const serverFilter = options.server?.trim().toLowerCase();
    const trimmed = query.trim().toLowerCase();

    if (!trimmed) {
      return this.docs
        .filter((d) => !serverFilter || d.tool.server.toLowerCase() === serverFilter)
        .slice(0, limit)
        .map((d) => toSearchHit(d.tool, 1));
    }

    const expanded = expandQueryTerms(trimmed);
    const n = Math.max(1, this.docs.length);
    const k1 = 1.4;
    const b = 0.65;
    const scored: Array<{ doc: IndexedDoc; score: number }> = [];

    for (const doc of this.docs) {
      if (serverFilter && doc.tool.server.toLowerCase() !== serverFilter) continue;

      let score = 0;
      for (const { term, weight } of expanded) {
        const tf = doc.termFreq.get(term) ?? 0;
        if (tf > 0) {
          const df = this.docFreq.get(term) ?? 0;
          const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
          const tfNorm = (tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * doc.length) / this.avgDocLen));
          score += weight * idf * tfNorm;
        } else if (term.length >= 3) {
          // Lightweight prefix match fallback for partial identifiers.
          for (const candidate of doc.termFreq.keys()) {
            if (candidate.startsWith(term)) {
              score += weight * 0.45;
              break;
            }
          }
        }
      }

      if (doc.lowerName === trimmed || doc.lowerId === trimmed) {
        score += 8;
      } else if (doc.lowerName.includes(trimmed.replace(/\s+/g, '_'))) {
        score += 3.5;
      }

      const usage = this.callCounts.get(doc.tool.id) ?? 0;
      if (usage > 0 && score > 0) {
        score += Math.min(1.5, Math.log1p(usage) * 0.35);
      }

      if (score > 0) {
        scored.push({ doc, score: Number(score.toFixed(3)) });
      }
    }

    scored.sort((a, bDoc) => bDoc.score - a.score || a.doc.lowerId.localeCompare(bDoc.doc.lowerId));
    return scored.slice(0, limit).map(({ doc, score }) => toSearchHit(doc.tool, score));
  }
}

function repeatTerms(terms: string[], count: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    out.push(...terms);
  }
  return out;
}

function toSearchHit(tool: IndexedTool, score: number): SearchHit {
  return {
    id: tool.id,
    server: tool.server,
    name: tool.name,
    description: tool.description.slice(0, 140),
    score,
    signature: formatToolSignature(tool),
    estimatedTokens: tool.estimatedTokens,
    readOnly: Boolean(tool.annotations?.readOnlyHint),
  };
}
