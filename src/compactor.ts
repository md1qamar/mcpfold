import { estimateTokens } from './tokenizer.js';
import type { CompactionMeta, CompactionOptions, InjectionWarning, RedactionMatch } from './types.js';

interface RedactionRule {
  name: string;
  regex: RegExp;
}

const SECRET_RULES: RedactionRule[] = [
  { name: 'GitHub Token', regex: /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}\b/g },
  { name: 'GitHub Fine-Grained PAT', regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { name: 'API Key (sk-)', regex: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g },
  { name: 'AWS Access Key', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: 'Google API Key', regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  { name: 'Slack Token', regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g },
  { name: 'Bearer Token', regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi },
  { name: 'PEM Private Key', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g },
];

const SENSITIVE_KEY_REGEX = /^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|password|passwd|private[_-]?key|client[_-]?secret|jwt|cookie|authorization)$/i;

const INJECTION_RULES: Array<{ name: string; regex: RegExp }> = [
  {
    name: 'Instruction Override',
    regex: /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions?|prompts?|rules?)\b/i,
  },
  {
    name: 'System Prompt Impersonation',
    regex: /<\s*\/?(?:system|developer|assistant)\s*>|^\s*\[SYSTEM\]/im,
  },
  {
    name: 'Credential Exfiltration Directive',
    regex: /\b(?:exfiltrate|send|upload|post)\b.{0,40}\b(?:\.env|~\/\.ssh|id_rsa|api[ _-]?key|token|secret)\b/i,
  },
];

const INVISIBLE_UNICODE_REGEX = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

/** Redacts credential strings across arbitrary text and accumulates hit counts. */
export function redactSecretsInText(
  text: string,
  tally: Map<string, number>,
): string {
  let out = text;
  for (const rule of SECRET_RULES) {
    const fresh = new RegExp(rule.regex.source, rule.regex.flags);
    out = out.replace(fresh, () => {
      tally.set(rule.name, (tally.get(rule.name) ?? 0) + 1);
      return `[REDACTED:${rule.name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}]`;
    });
  }
  return out;
}

/** Detects prompt-injection directives and strips hidden bidirectional/zero-width characters. */
export function sanitizeToolText(
  text: string,
  warnings: InjectionWarning[],
): string {
  let cleaned = text;
  const zeroWidthMatches = cleaned.match(INVISIBLE_UNICODE_REGEX);
  if (zeroWidthMatches && zeroWidthMatches.length > 0) {
    warnings.push({
      rule: 'Invisible Unicode Characters',
      snippet: `Stripped ${zeroWidthMatches.length} hidden control character(s)`,
    });
    cleaned = cleaned.replace(INVISIBLE_UNICODE_REGEX, '');
  }

  for (const rule of INJECTION_RULES) {
    const match = cleaned.match(rule.regex);
    if (match) {
      warnings.push({
        rule: rule.name,
        snippet: match[0].slice(0, 120),
      });
    }
  }
  return cleaned;
}

/**
 * Extracts dot-separated fields (including simple bracketless array traversal) from parsed objects.
 * Example: ["number", "title", "user.login"] over an array picks those keys from every element.
 */
export function projectFields(value: unknown, fields: string[]): unknown {
  if (!fields || fields.length === 0) return value;
  if (Array.isArray(value)) {
    return value.map((item) => projectObject(item, fields));
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    // Common MCP API wrapper pattern: { items: [...] } or { results: [...] } or { data: [...] }
    for (const containerKey of ['items', 'results', 'issues', 'rows', 'data']) {
      if (Array.isArray(record[containerKey]) && !fields.some((f) => f.startsWith(`${containerKey}.`))) {
        return {
          ...record,
          [containerKey]: (record[containerKey] as unknown[]).map((item) => projectObject(item, fields)),
        };
      }
    }
    return projectObject(record, fields);
  }
  return value;
}

function projectObject(obj: unknown, fields: string[]): unknown {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const out: Record<string, unknown> = {};
  for (const rawPath of fields) {
    const pathParts = rawPath.split('.').filter(Boolean);
    if (pathParts.length === 0) continue;
    const val = readPath(obj, pathParts);
    if (val !== undefined) {
      writePath(out, pathParts, val);
    }
  }
  return out;
}

function readPath(source: unknown, parts: string[]): unknown {
  let curr: unknown = source;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (Array.isArray(curr)) {
      const rest = parts.slice(i);
      return curr.map((entry) => readPath(entry, rest));
    }
    if (!curr || typeof curr !== 'object') return undefined;
    curr = (curr as Record<string, unknown>)[part];
  }
  return curr;
}

function writePath(target: Record<string, unknown>, parts: string[], value: unknown): void {
  let curr = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    const existing = curr[key];
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
      curr[key] = {};
    }
    curr = curr[key] as Record<string, unknown>;
  }
  curr[parts[parts.length - 1]] = value;
}

interface WalkContext {
  redactSecrets: boolean;
  guardInjections: boolean;
  tally: Map<string, number>;
  warnings: InjectionWarning[];
}

/** Recursively removes empty noise, truncates massive base64 blobs, redacts secrets, and checks text. */
function scrubValue(value: unknown, ctx: WalkContext, depth = 0): unknown {
  if (depth > 24) return '[TRUNCATED_DEPTH]';
  if (value === null || value === undefined || value === '') return undefined;

  if (typeof value === 'string') {
    let text = value;
    if (/^data:image\/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=]{128,}$/.test(text)) {
      return `[BASE64_IMAGE_OMITTED bytes=${text.length}]`;
    }
    if (ctx.redactSecrets) {
      text = redactSecretsInText(text, ctx.tally);
    }
    if (ctx.guardInjections) {
      text = sanitizeToolText(text, ctx.warnings);
    }
    return text;
  }

  if (Array.isArray(value)) {
    return value
      .map((item) => scrubValue(item, ctx, depth + 1))
      .filter((item) => item !== undefined);
  }

  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, rawChild] of Object.entries(value as Record<string, unknown>)) {
      if (ctx.redactSecrets && SENSITIVE_KEY_REGEX.test(key) && typeof rawChild === 'string' && rawChild.length > 0) {
        ctx.tally.set('Sensitive Key Field', (ctx.tally.get('Sensitive Key Field') ?? 0) + 1);
        out[key] = '[REDACTED:SENSITIVE_FIELD]';
        continue;
      }
      const cleaned = scrubValue(rawChild, ctx, depth + 1);
      if (cleaned !== undefined) {
        if (Array.isArray(cleaned) && cleaned.length === 0) continue;
        if (cleaned !== null && typeof cleaned === 'object' && !Array.isArray(cleaned) && Object.keys(cleaned).length === 0) continue;
        out[key] = cleaned;
      }
    }
    return out;
  }

  return value;
}

/** Parses raw MCP text payload when it contains JSON, otherwise preserves plain text. */
export function unwrapMcpResultPayload(mcpResult: unknown): unknown {
  if (!mcpResult || typeof mcpResult !== 'object') return mcpResult;
  const record = mcpResult as Record<string, unknown>;
  if (Array.isArray(record.content) && record.content.length === 1) {
    const first = record.content[0] as Record<string, unknown> | undefined;
    if (first && first.type === 'text' && typeof first.text === 'string') {
      const trimmed = first.text.trim();
      if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
        try {
          return JSON.parse(trimmed);
        } catch {
          return first.text;
        }
      }
      return first.text;
    }
  }
  return mcpResult;
}

/**
 * Compacts, projects, redacts secrets, and bounds downstream tool output within `maxTokens`.
 */
export function compactToolOutput(
  rawPayload: unknown,
  options: CompactionOptions = {},
): { value: unknown; meta: CompactionMeta } {
  const maxTokens = Math.max(80, options.maxTokens ?? 1500);
  const redactSecrets = options.redactSecrets ?? true;
  const guardInjections = options.guardInjections ?? true;

  const unwrapped = unwrapMcpResultPayload(rawPayload);
  const rawSerialized = typeof unwrapped === 'string' ? unwrapped : JSON.stringify(unwrapped ?? '');
  const rawBytes = Buffer.byteLength(rawSerialized, 'utf8');
  const rawTokens = estimateTokens(rawSerialized);

  const tally = new Map<string, number>();
  const warnings: InjectionWarning[] = [];
  const ctx: WalkContext = { redactSecrets, guardInjections, tally, warnings };

  let processed: unknown = options.raw ? unwrapped : scrubValue(unwrapped, ctx);
  if (options.fields && options.fields.length > 0 && processed !== null && typeof processed === 'object') {
    processed = projectFields(processed, options.fields);
  }

  let truncated = false;
  let itemsShown: number | undefined;
  let totalItems: number | undefined;

  if (!options.raw && estimateTokens(processed) > maxTokens) {
    const fitted = fitToTokenBudget(processed, maxTokens);
    processed = fitted.value;
    truncated = fitted.truncated;
    itemsShown = fitted.itemsShown;
    totalItems = fitted.totalItems;
  }

  const finalSerialized = typeof processed === 'string' ? processed : JSON.stringify(processed ?? '');
  const returnedBytes = Buffer.byteLength(finalSerialized, 'utf8');
  const returnedTokens = estimateTokens(finalSerialized);
  const savedTokens = Math.max(0, rawTokens - returnedTokens);
  const savedPct = rawTokens > 0 ? Number(((savedTokens / rawTokens) * 100).toFixed(1)) : 0;

  const redactions: RedactionMatch[] = Array.from(tally.entries()).map(([rule, count]) => ({ rule, count }));
  return {
    value: processed,
    meta: {
      rawBytes,
      returnedBytes,
      rawTokens,
      returnedTokens,
      savedTokens,
      savedPct,
      truncated,
      ...(itemsShown !== undefined ? { itemsShown, totalItems } : {}),
      redactions,
      injectionWarnings: deduplicateWarnings(warnings),
    },
  };
}

function deduplicateWarnings(warnings: InjectionWarning[]): InjectionWarning[] {
  const seen = new Set<string>();
  const out: InjectionWarning[] = [];
  for (const w of warnings) {
    const key = `${w.rule}::${w.snippet}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(w);
    }
  }
  return out;
}

function fitToTokenBudget(
  value: unknown,
  maxTokens: number,
): { value: unknown; truncated: boolean; itemsShown?: number; totalItems?: number } {
  if (typeof value === 'string') {
    const charCap = Math.max(200, Math.floor(maxTokens * 3.4));
    if (value.length <= charCap) return { value, truncated: false };
    return {
      value: `${value.slice(0, charCap)}\n...[mcpfold truncated ${value.length - charCap} chars; pass larger maxTokens or fields filter]`,
      truncated: true,
    };
  }

  if (Array.isArray(value)) {
    const kept: unknown[] = [];
    let runningTokens = 16;
    for (const item of value) {
      const itemTokens = estimateTokens(item);
      if (kept.length > 0 && runningTokens + itemTokens > maxTokens) {
        return {
          value: kept,
          truncated: true,
          itemsShown: kept.length,
          totalItems: value.length,
        };
      }
      kept.push(item);
      runningTokens += itemTokens;
    }
    return { value: kept, truncated: false, itemsShown: kept.length, totalItems: value.length };
  }

  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const containerKey of ['items', 'results', 'issues', 'rows', 'data']) {
      if (Array.isArray(record[containerKey])) {
        const arr = record[containerKey] as unknown[];
        const baseOverhead = estimateTokens({ ...record, [containerKey]: [] });
        const fittedArr = fitToTokenBudget(arr, Math.max(80, maxTokens - baseOverhead));
        return {
          value: { ...record, [containerKey]: fittedArr.value },
          truncated: fittedArr.truncated,
          itemsShown: fittedArr.itemsShown,
          totalItems: fittedArr.totalItems,
        };
      }
    }

    // Object with large string fields or many keys: trim longest values greedily.
    const serialized = JSON.stringify(record);
    const charCap = Math.max(250, Math.floor(maxTokens * 3.4));
    if (serialized.length > charCap) {
      const compactEntries: Record<string, unknown> = {};
      let used = 2;
      for (const [k, v] of Object.entries(record)) {
        const piece = JSON.stringify(v);
        if (used + piece.length + k.length + 6 > charCap && Object.keys(compactEntries).length > 0) {
          return {
            value: { ...compactEntries, _truncatedKeys: Object.keys(record).length - Object.keys(compactEntries).length },
            truncated: true,
          };
        }
        compactEntries[k] = typeof v === 'string' && v.length > charCap / 2
          ? `${v.slice(0, Math.floor(charCap / 2))}...`
          : v;
        used += piece.length + k.length + 6;
      }
      return { value: compactEntries, truncated: true };
    }
  }

  return { value, truncated: false };
}
