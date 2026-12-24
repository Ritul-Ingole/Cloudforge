import type { CompileInput } from '@cloudforge/compiler';
import type { AnalysisResult, ArchitectProposal, Issue, PolicyResult } from '@cloudforge/contracts';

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
