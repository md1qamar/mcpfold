import vm from 'node:vm';
import { compactToolOutput, unwrapMcpResultPayload } from './compactor.js';
import { estimateTokens } from './tokenizer.js';
import type {
  InjectionWarning,
  PipelineExecutionResult,
  PipelineRequest,
  RedactionMatch,
} from './types.js';

export type ToolCaller = (toolId: string, args: Record<string, unknown>) => Promise<unknown>;

const MAX_PIPELINE_STEPS = 12;
const SANDBOX_TIMEOUT_MS = 3000;

/**
 * Executes a multi-step tool pipeline or sandboxed JS script in a single LLM turn.
 * Cuts round-trip latency and intermediate token bloat without giving scripts filesystem or network access.
 */
export async function executePipeline(
  request: PipelineRequest,
  callTool: ToolCaller,
): Promise<PipelineExecutionResult> {
  const startedAt = Date.now();
  const maxTokens = Math.max(100, request.maxTokens ?? 1800);
  const redactSecrets = request.redactSecrets ?? true;

  let rawOutputTokens = 0;
  let stepsExecuted = 0;
  let rawFinalResult: unknown = null;

  const redactionsMap = new Map<string, number>();
  const allWarnings: InjectionWarning[] = [];

  const invokedCall = async (toolId: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    if (stepsExecuted >= MAX_PIPELINE_STEPS) {
      throw new Error(`Pipeline step limit exceeded (max ${MAX_PIPELINE_STEPS} tool calls per turn)`);
    }
    stepsExecuted++;
    const rawMcp = await callTool(toolId, args);
    const unwrapped = unwrapMcpResultPayload(rawMcp);
    rawOutputTokens += estimateTokens(unwrapped);

    // Scrub secrets and prompt injections per intermediate call before script logic can return them.
    const scrubbed = compactToolOutput(unwrapped, {
      maxTokens: 100_000,
      redactSecrets,
      guardInjections: true,
    });
    for (const r of scrubbed.meta.redactions) {
      redactionsMap.set(r.rule, (redactionsMap.get(r.rule) ?? 0) + r.count);
    }
    allWarnings.push(...scrubbed.meta.injectionWarnings);
    return scrubbed.value;
  };

  if (request.script && request.script.trim()) {
    rawFinalResult = await runSandboxedScript(request.script, invokedCall);
  } else if (Array.isArray(request.steps) && request.steps.length > 0) {
    if (request.steps.length > MAX_PIPELINE_STEPS) {
      throw new Error(`Too many declarative steps (${request.steps.length} > ${MAX_PIPELINE_STEPS})`);
    }
    const stepResults = new Map<string, unknown>();
    let prev: unknown = null;

    for (let i = 0; i < request.steps.length; i++) {
      const step = request.steps[i];
      const resolvedArgs = resolveTemplates(step.args ?? {}, stepResults, prev) as Record<string, unknown>;
      let stepOut = await invokedCall(step.tool, resolvedArgs);

      if (step.fields && step.fields.length > 0) {
        stepOut = compactToolOutput(stepOut, {
          fields: step.fields,
          maxTokens: step.maxTokens ?? 4000,
          redactSecrets,
          guardInjections: true,
        }).value;
      }

      const key = step.id ?? `step${i}`;
      stepResults.set(key, stepOut);
      prev = stepOut;
    }
    rawFinalResult = prev;
  } else {
    throw new Error('pipe_tools requires either non-empty "steps" array or a "script" string');
  }

  const finalCompacted = compactToolOutput(rawFinalResult, {
    fields: request.fields,
    maxTokens,
    redactSecrets,
    guardInjections: true,
  });
  for (const r of finalCompacted.meta.redactions) {
    redactionsMap.set(r.rule, (redactionsMap.get(r.rule) ?? 0) + r.count);
  }
  allWarnings.push(...finalCompacted.meta.injectionWarnings);

  const returnedTokens = finalCompacted.meta.returnedTokens;
  const baselineRaw = Math.max(rawOutputTokens, finalCompacted.meta.rawTokens);
  const savedPct = baselineRaw > 0
    ? Number((((Math.max(0, baselineRaw - returnedTokens)) / baselineRaw) * 100).toFixed(1))
    : 0;

  const redactions: RedactionMatch[] = Array.from(redactionsMap.entries()).map(([rule, count]) => ({ rule, count }));
  return {
    result: finalCompacted.value,
    trace: {
      stepsExecuted,
      turnsWithoutFold: Math.max(1, stepsExecuted),
      turnsWithFold: 1,
      turnsSaved: Math.max(0, stepsExecuted - 1),
      rawOutputTokens: baselineRaw,
      returnedTokens,
      savedPct,
      durationMs: Math.max(1, Date.now() - startedAt),
      redactions,
      injectionWarnings: deduplicate(allWarnings),
    },
  };
}

/**
 * Resolves `{{stepId.path[0].field}}` or `{{prev.field}}` placeholders in step arguments.
 */
function resolveTemplates(
  value: unknown,
  stepResults: Map<string, unknown>,
  prev: unknown,
): unknown {
  if (typeof value === 'string') {
    const exactMatch = value.match(/^\{\{\s*([A-Za-z0-9_.\[\]]+)\s*\}\}$/);
    if (exactMatch) {
      const resolved = lookupTemplatePath(exactMatch[1], stepResults, prev);
      return resolved !== undefined ? resolved : value;
    }
    return value.replace(/\{\{\s*([A-Za-z0-9_.\[\]]+)\s*\}\}/g, (full, expr: string) => {
      const resolved = lookupTemplatePath(expr, stepResults, prev);
      return resolved === undefined ? full : String(resolved);
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveTemplates(item, stepResults, prev));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = resolveTemplates(v, stepResults, prev);
    }
    return out;
  }
  return value;
}

function lookupTemplatePath(
  expr: string,
  stepResults: Map<string, unknown>,
  prev: unknown,
): unknown {
  const parts = expr.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  if (parts.length === 0) return undefined;

  const rootKey = parts[0];
  let curr: unknown = rootKey === 'prev' ? prev : stepResults.get(rootKey);
  for (let i = 1; i < parts.length; i++) {
    if (curr === null || curr === undefined) return undefined;
    if (Array.isArray(curr)) {
      const idx = Number(parts[i]);
      curr = Number.isInteger(idx) ? curr[idx] : undefined;
    } else if (typeof curr === 'object') {
      curr = (curr as Record<string, unknown>)[parts[i]];
    } else {
      return undefined;
    }
  }
  return curr;
}

/**
 * Executes an async pipeline body inside an isolated Node VM context with zero Node/OS globals.
 */
async function runSandboxedScript(
  scriptBody: string,
  callTool: (toolId: string, args?: Record<string, unknown>) => Promise<unknown>,
): Promise<unknown> {
  const sandboxGlobals = Object.freeze({
    call: callTool,
    Math,
    JSON,
    Array,
    Object,
    String,
    Number,
    Boolean,
  });
  const context = vm.createContext(
    {
      ...sandboxGlobals,
      __invoke: callTool,
    },
    {
      codeGeneration: { strings: false, wasm: false },
    },
  );

  const wrapped = `(async (call) => {\n"use strict";\n${scriptBody}\n})(__invoke)`;
  const script = new vm.Script(wrapped, { filename: 'mcpfold-pipeline.vm.js' });
  const promise = script.runInContext(context, { timeout: SANDBOX_TIMEOUT_MS }) as Promise<unknown>;

  return await Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`Pipeline script timed out after ${SANDBOX_TIMEOUT_MS}ms`)), SANDBOX_TIMEOUT_MS),
    ),
  ]);
}

function deduplicate(warnings: InjectionWarning[]): InjectionWarning[] {
  const seen = new Set<string>();
  return warnings.filter((w) => {
    const key = `${w.rule}::${w.snippet}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
