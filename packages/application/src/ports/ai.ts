import type { CompileInput } from '@cloudforge/compiler';
import type {
  AnalysisResult,
  ArchitectProposal,
  DiagnosisReport,
  Issue,
  PolicyResult,
} from '@cloudforge/contracts';

/**
 * The Architect port (AI.md section 4). The AI package does the work; this service only passes plain data in and
 * reads plain data out. `@cloudforge/application` may not import `@cloudforge/ai` (MODULES.md section 2).
 *
 * `prepare` builds the context and estimates its input tokens, or reports that it does not fit (`null`). The budget
 * check comes between `prepare` and `run`. `run` calls the model and the deterministic checks.
 *
 * @see docs/architecture/MODULES.md#52-dependency-injection
 */

export type ArchitectRequest = {
  organizationId: string;
  projectId: string;
  /** The trimmed prompt text. */
  prompt: string;
  analysis: AnalysisResult | null;
  baseSpecYaml: string | null;
  /** Enabled targets of the organization, in the shape the compiler takes. */
  targets: CompileInput['target'][];
  /** Organization secret names. Values are never loaded. */
  secretNames: string[];
  orgPolicy: CompileInput['orgPolicy'];
  repositoryTrustedForBuild: boolean;
  /** The analysis commit when it is a 40-character hex SHA, else 40 zeros. */
  commitSha: string;
};

export type ArchitectPrepared = {
  estimatedInputTokens: number;
  templateVersion: string;
  provider: string;
  modelId: string | null;
};

export type ArchitectUsage = { inputTokens: number; outputTokens: number };

export type ArchitectProviderCode = 'timeout' | 'throttled' | 'unavailable' | 'auth';

export type ArchitectOutcome =
  | {
      kind: 'proposal';
      status: 'valid' | 'partial' | 'invalid';
      proposal: ArchitectProposal;
      specYaml: string | null;
      validation: { issues: Issue[]; compileIssues: Issue[]; policy: PolicyResult[] };
      usage: ArchitectUsage;
      latencyMs: number;
      repairs: 0 | 1;
      provider: string;
      modelId: string | null;
    }
  | { kind: 'invalid_output'; usage: ArchitectUsage; latencyMs: number; repairs: 1 }
  | { kind: 'provider_error'; code: ArchitectProviderCode; usage: ArchitectUsage; latencyMs: number };

export type ArchitectPort = {
  /** The context and its estimated input tokens, or null when the request is too large for the input budget. */
  prepare(req: ArchitectRequest): ArchitectPrepared | null;
  /** One provider call, at most one repair, then the deterministic checks. */
  run(req: ArchitectRequest): Promise<ArchitectOutcome>;
};

// ---------------------------------------------------------------------------------------------------------------------
// Diagnostics (AI.md section 5)
// ---------------------------------------------------------------------------------------------------------------------

/** What the service loads for one diagnosis. Plain data only: no secrets, no files, no environment values. */
export type DiagnosticsRequest = {
  organizationId: string;
  operation: { type: string; phase: string | null; failureCode: string | null; failureClass: string | null };
  attempt: number;
  /** The kind of the target of the plan or environment, or null when the operation has none. */
  targetKind: string | null;
  plan: {
    components: { name: string; type: string; port: number; expose: string; size: string }[];
    changeCounts: Record<string, number>;
  } | null;
  /** The last lines of the failed attempt, oldest first. The port filters and sanitizes them. */
  logLines: {
    seq: number;
    level: 'debug' | 'info' | 'warn' | 'error';
    phase: string | null;
    message: string;
  }[];
};

export type DiagnosticsPrepared = {
  estimatedInputTokens: number;
  templateVersion: string;
  provider: string;
  modelId: string | null;
};

export type DiagnosticsOutcome =
  | {
      kind: 'diagnosis';
      report: DiagnosisReport;
      droppedEvidence: number;
      droppedHypotheses: number;
      droppedFacts: number;
      usage: ArchitectUsage;
      latencyMs: number;
      repairs: 0 | 1;
      provider: string;
      modelId: string | null;
    }
  | { kind: 'invalid_output'; usage: ArchitectUsage; latencyMs: number; repairs: 1 }
  | { kind: 'provider_error'; code: ArchitectProviderCode; usage: ArchitectUsage; latencyMs: number };

export type DiagnosticsPort = {
  /** The estimated input tokens, or null when the input does not fit the 8,000-token budget (`AI_INPUT_TOO_LARGE`). */
  prepare(req: DiagnosticsRequest): DiagnosticsPrepared | null;
  /** One provider call, at most one repair, then the evidence check. */
  run(req: DiagnosticsRequest): Promise<DiagnosticsOutcome>;
};
