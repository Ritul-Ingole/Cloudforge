import type { Clock } from '@cloudforge/core';
import { AiConfigError } from './errors.js';
import { createBedrockProvider } from './bedrock/provider.js';
import { createMockProvider } from './mock/provider.js';

/**
 * The model provider port (AI.md section 2, ADR-0012). The AI package never reads the database or the
 * environment: callers pass an `AiConfig` and the budget and request records live in `@cloudforge/application`.
 */

export type AiFeature = 'architect' | 'diagnostics';

export interface ModelProvider {
  readonly id: 'mock' | 'bedrock' | 'ollama';
  readonly modelId: string | null;
  generateStructured(req: StructuredRequest): Promise<StructuredResponse>;
}

export type StructuredRequest = {
  /** Trusted instructions (the prompt template). */
  system: string;
  messages: { role: 'user' | 'assistant'; content: string }[];
  toolName: 'submit_environment_proposal' | 'submit_diagnosis';
  /** `z.toJSONSchema(outputSchema)`. */
  jsonSchema: Record<string, unknown>;
  maxOutputTokens: number;
  temperature: 0;
  timeoutMs: number;
  signal?: AbortSignal;
  metadata: { feature: AiFeature; templateVersion: string; organizationId: string; caseKey: string };
};

export type StructuredResponse = {
  /** Raw tool input. Untrusted, and invalid on purpose in some canned mock responses. */
  output: unknown;
  usage: { inputTokens: number; outputTokens: number };
  latencyMs: number;
  stopReason: 'tool_use' | 'max_tokens' | 'end_turn' | 'other';
};

/** The provider settings the AI package needs. `apps/api` maps its configuration to this type. */
export type AiConfig = {
  provider: 'disabled' | 'mock' | 'bedrock';
  liveCallsEnabled: boolean;
  bedrock: { region: string; modelId: string } | null;
};

/** Canned outputs by case key (`evals/*.mock-responses.json`). A value may be invalid on purpose. */
export type MockResponseTable = Record<string, unknown>;

/**
 * Builds the provider for a configuration. Returns `null` when AI is disabled. `bedrock` needs the live-calls flag, a
 * region and a model id, else it throws a configuration error. It makes no client and no network call until first use.
 */
export function createModelProvider(
  cfg: AiConfig,
  deps: { clock: Clock; mockResponses?: MockResponseTable },
): ModelProvider | null {
  switch (cfg.provider) {
    case 'disabled':
      return null;
    case 'mock':
      return createMockProvider(deps.mockResponses ?? {});
    case 'bedrock': {
      // `loadConfig` already refuses these cases at start; the checks here keep the factory safe on its own.
      if (!cfg.liveCallsEnabled) {
        throw new AiConfigError('AI_LIVE_CALLS_ENABLED must be true for the bedrock provider');
      }
      if (cfg.bedrock === null || cfg.bedrock.region === '' || cfg.bedrock.modelId === '') {
        throw new AiConfigError('The bedrock provider needs BEDROCK_REGION and BEDROCK_MODEL_ID');
      }
      return createBedrockProvider({ region: cfg.bedrock.region, modelId: cfg.bedrock.modelId });
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Architect data types (AI.md sections 4.2 and 4.4). Plain types: the schemas that validate them belong to CF-069.
// ---------------------------------------------------------------------------------------------------------------------

/** One analysis component as the Architect context carries it. The fields after `type` are optional extras. */
export type ArchitectAnalysisComponent = {
  name: string;
  type: 'container-service' | 'postgres';
  port?: number | null;
  expose?: 'public' | 'internal';
  build?: { context: string; dockerfile?: string } | null;
  healthPath?: string | null;
  postgres?: { database: string; user: string } | null;
  envNames: string[];
  /** Evidence IDs such as "E3". */
  evidence: string[];
};

export type ArchitectContext = {
  targets: { name: string; kind: 'local_docker' | 'simulated' | 'aws'; regions: string[] }[];
  limits: {
    maxComponents: number;
    ttlHours: { min: number; max: number };
    sizes: string[];
    componentTypes: string[];
    outputs: Record<string, string[]>;
  };
  analysis: {
    layout: string;
    components: ArchitectAnalysisComponent[];
    edges: { from: string; to: string; kind: string; evidence: string[] }[];
    findingCodes: string[];
  } | null;
  baseSpecYaml: string | null;
  secretNames: string[];
};

/** The tool input of `submit_environment_proposal`, before validation. */
export type ArchitectProposalRaw = {
  summary: string;
  /** An `EnvironmentSpecV1` document, or `null` when nothing could be drafted. */
  spec: unknown;
  assumptions: { text: string; evidence: string[] }[];
  questions: string[];
  unsupportedRequests: { request: string; reason: string }[];
  confidence: 'high' | 'medium' | 'low';
};

/** The tool input of `submit_diagnosis`, before validation (AI.md section 5.3). */
export type DiagnosisReportRaw = {
  summary: string;
  knownFacts: { text: string; evidence: string[] }[];
  hypotheses: {
    title: string;
    explanation: string;
    likelihood: 'high' | 'medium' | 'low';
    evidence: string[];
    suggestedChecks: string[];
  }[];
  suggestedActions: {
    kind: 'edit_spec' | 'check_logs' | 'create_new_plan' | 'retry' | 'contact_admin' | 'other';
    description: string;
  }[];
};
