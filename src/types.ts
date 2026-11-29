/**
 * Core types for mcpfold — two-way MCP schema/output folder, pipeline executor,
 * MCP-to-CLI compiler, config auditor, and benchmark runner.
 */

export type ClientKind = 'claude-code' | 'antigravity' | 'cursor' | 'generic';

export interface McpServerConfig {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
  disabled?: boolean;
}

export interface JsonSchemaProperty {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  default?: unknown;
  items?: JsonSchemaProperty;
  properties?: Record<string, JsonSchemaProperty>;
  required?: string[];
  [key: string]: unknown;
}

export interface McpToolSchema {
  type?: string;
  properties?: Record<string, JsonSchemaProperty>;
  required?: string[];
  additionalProperties?: boolean;
  [key: string]: unknown;
}

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDef {
  name: string;
  description?: string;
  inputSchema?: McpToolSchema;
  annotations?: McpToolAnnotations;
}

export interface IndexedTool {
  /** Canonical server-prefixed identifier, e.g. "github.list_issues". */
  id: string;
  server: string;
  name: string;
  description: string;
  inputSchema: McpToolSchema;
  annotations?: McpToolAnnotations;
  schemaBytes: number;
  estimatedTokens: number;
  requiredParams: string[];
  optionalParams: string[];
}

export interface ServerCatalogSummary {
  name: string;
  command: string;
  args: string[];
  toolCount: number;
  schemaBytes: number;
  estimatedTokens: number;
  probed: boolean;
  error?: string;
  serverInfo?: { name?: string; version?: string };
}

export interface FoldCatalog {
  version: 1;
  syncedAt: string;
  servers: ServerCatalogSummary[];
  tools: IndexedTool[];
  totalRawTokens: number;
  foldedMetaTokens: number;
}

export interface SearchHit {
  id: string;
  server: string;
  name: string;
  description: string;
  score: number;
  signature: string;
  estimatedTokens: number;
  readOnly: boolean;
}

export interface RedactionMatch {
  rule: string;
  count: number;
}

export interface InjectionWarning {
  rule: string;
  snippet: string;
}

export interface CompactionMeta {
  rawBytes: number;
  returnedBytes: number;
  rawTokens: number;
  returnedTokens: number;
  savedTokens: number;
  savedPct: number;
  truncated: boolean;
  itemsShown?: number;
  totalItems?: number;
  redactions: RedactionMatch[];
  injectionWarnings: InjectionWarning[];
}

export interface CompactionOptions {
  maxTokens?: number;
  fields?: string[];
  redactSecrets?: boolean;
  guardInjections?: boolean;
  raw?: boolean;
}

export interface PipelineStep {
  id?: string;
  tool: string;
  args?: Record<string, unknown>;
  fields?: string[];
  maxTokens?: number;
}

export interface PipelineRequest {
  steps?: PipelineStep[];
  script?: string;
  fields?: string[];
  maxTokens?: number;
  redactSecrets?: boolean;
}

export interface PipelineExecutionResult {
  result: unknown;
  trace: {
    stepsExecuted: number;
    turnsWithoutFold: number;
    turnsWithFold: 1;
    turnsSaved: number;
    rawOutputTokens: number;
    returnedTokens: number;
    savedPct: number;
    durationMs: number;
    redactions: RedactionMatch[];
    injectionWarnings: InjectionWarning[];
  };
}

export interface DiscoveredConfigFile {
  client: ClientKind;
  path: string;
  exists: boolean;
  serverCount: number;
  servers: McpServerConfig[];
  alreadyWrapped: boolean;
}

export interface ServerAuditEntry {
  name: string;
  client: ClientKind;
  configPath: string;
  toolCount: number;
  schemaTokens: number;
  schemaBytes: number;
  probedLive: boolean;
  source: 'live-probe' | 'catalog-cache' | 'heuristic';
  topTools: Array<{ name: string; estimatedTokens: number }>;
  error?: string;
}

export interface AuditReport {
  generatedAt: string;
  clientsScanned: ClientKind[];
  configs: DiscoveredConfigFile[];
  servers: ServerAuditEntry[];
  totalServers: number;
  totalTools: number;
  beforeTokensPerTurn: number;
  afterFoldedTokensPerTurn: number;
  tokensSavedPerTurn: number;
  savingsPct: number;
  projected10TurnRawTokens: number;
  projected10TurnFoldedTokens: number;
}

export interface BenchmarkMetrics {
  fixtureTools: number;
  rawSchemaTokens: number;
  foldedMetaTokens: number;
  schemaReductionPct: number;
  coldBootMs: number;
  turnsWithoutFold: number;
  turnsWithFold: number;
  turnsReductionPct: number;
  rawWorkflowPayloadTokens: number;
  foldedWorkflowPayloadTokens: number;
  payloadReductionPct: number;
  total1TurnSessionRawTokens: number;
  total1TurnSessionFoldedTokens: number;
  sessionTokenReductionPct: number;
  secretsRedacted: number;
  injectionsFlagged: number;
  compiledCliTokens: number;
  cliReductionPct: number;
}
