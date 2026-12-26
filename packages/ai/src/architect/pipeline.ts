import type { CompileInput, CompileResult } from '@cloudforge/compiler';
import type { ArchitectProposal, Issue, PolicyResult } from '@cloudforge/contracts';
import { normalizeSpec, specToYaml } from '@cloudforge/spec';
import type { NormalizedSpec } from '@cloudforge/spec';
import { z } from 'zod';
import { computeCaseKey } from '../case-key.js';
import { AiProviderError } from '../errors.js';
import type { AiProviderErrorCode } from '../errors.js';
import type { ArchitectContext, ModelProvider, StructuredRequest } from '../provider.js';
import { ArchitectProposalSchema } from './schema.js';
import { redactBaseSpec, restoreHiddenValues } from './redact.js';
import { repairMessage, previousOutputText } from './repair.js';
import { evaluateOutput } from './validate.js';
import type { SpecCheck } from './validate.js';
import { SYSTEM_PROMPT, TEMPLATE_VERSION, buildUserMessage } from './template.js';

/**
 * The Architect pipeline (AI.md sections 4.1, 4.4 and 4.5): one provider call, at most one repair round, then the
 * deterministic checks. The model only drafts. Nothing here saves or plans anything.
 */

const MAX_OUTPUT_TOKENS = 2000;
const TIMEOUT_MS = 30_000;

export type ArchitectInput = {
  organizationId: string;
  prompt: string;
  /** The fitted context (`fitToTokenBudget`). */
  context: ArchitectContext;
  /** The base spec as stored, never sent. Used to restore the env values that the context hides. */
  baseSpecYaml?: string | null;
  /** Evidence IDs of the analysis, for example "E1". Unknown references are dropped from assumptions. */
  evidenceIds: string[];
  /** The compile input for a spec, with the environment, commit and target filled in. Null when no target matches. */
  compileInputFor(spec: NormalizedSpec): CompileInput | null;
};

export type ArchitectUsage = { inputTokens: number; outputTokens: number };

export type ArchitectPipelineResult =
  | {
      kind: 'proposal';
      status: 'valid' | 'partial' | 'invalid';
      proposal: ArchitectProposal;
      /** `specToYaml` of the validated spec; null when no spec passed step 2 and step 3. */
      specYaml: string | null;
      validation: { issues: Issue[]; compileIssues: Issue[]; policy: PolicyResult[] };
      usage: ArchitectUsage;
      latencyMs: number;
      repairs: 0 | 1;
      provider: string;
      modelId: string | null;
    }
  | { kind: 'invalid_output'; usage: ArchitectUsage; latencyMs: number; repairs: 1 }
  | {
      kind: 'provider_error';
      code: AiProviderErrorCode;
      usage: ArchitectUsage;
      latencyMs: number;
      repairs: 0 | 1;
    };

type Call = { ok: true; output: unknown } | { ok: false; code: AiProviderErrorCode };

/**
 * Runs the pipeline. `compile` is the compiler's `compile` function, passed in so tests can replace it. Provider errors
 * other than `invalid_response` come back as a `provider_error` result; `invalid_response` takes the repair path.
 */
export async function runArchitectPipeline(
  deps: { provider: ModelProvider; compile: (input: CompileInput) => CompileResult },
  input: ArchitectInput,
): Promise<ArchitectPipelineResult> {
  const usage: ArchitectUsage = { inputTokens: 0, outputTokens: 0 };
  let latencyMs = 0;
  const messages: StructuredRequest['messages'] = [
    { role: 'user', content: buildUserMessage(input.context, input.context.baseSpecYaml, input.prompt) },
  ];
  const caseKey = computeCaseKey('architect', input.prompt);
  const jsonSchema = z.toJSONSchema(ArchitectProposalSchema) as Record<string, unknown>;

  async function call(): Promise<Call> {
    const req: StructuredRequest = {
      system: SYSTEM_PROMPT,
      messages: [...messages],
      toolName: 'submit_environment_proposal',
      jsonSchema,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      temperature: 0,
      timeoutMs: TIMEOUT_MS,
      metadata: {
        feature: 'architect',
        templateVersion: TEMPLATE_VERSION,
        organizationId: input.organizationId,
        caseKey,
      },
    };
    try {
      const res = await deps.provider.generateStructured(req);
      usage.inputTokens += res.usage.inputTokens;
      usage.outputTokens += res.usage.outputTokens;
      latencyMs += res.latencyMs;
      return { ok: true, output: res.output };
    } catch (err) {
      if (!(err instanceof AiProviderError)) throw err;
      if (err.code === 'invalid_response') return { ok: true, output: undefined };
      return { ok: false, code: err.code };
    }
  }

  let repairs: 0 | 1 = 0;
  const first = await call();
  if (!first.ok) return { kind: 'provider_error', code: first.code, usage, latencyMs, repairs };

  let evaluated = evaluateOutput(first.output);
  if (!evaluated.ok || evaluated.spec.kind === 'invalid') {
    // One repair round, for a schema error in step 1 or step 2 (AI.md section 4.5).
    const issues = evaluated.ok
      ? evaluated.spec.kind === 'invalid'
        ? evaluated.spec.issues
        : []
      : evaluated.issues;
    repairs = 1;
    messages.push(
      { role: 'assistant', content: previousOutputText(first.output) },
      { role: 'user', content: repairMessage(issues) },
    );
    const second = await call();
    if (!second.ok) return { kind: 'provider_error', code: second.code, usage, latencyMs, repairs };
    evaluated = evaluateOutput(second.output);
  }
  if (!evaluated.ok) return { kind: 'invalid_output', usage, latencyMs, repairs: 1 };

  return finish(deps, input, evaluated.proposal, evaluated.spec, {
    usage,
    latencyMs,
    repairs,
    provider: deps.provider,
  });
}

/** Steps 3 to 7 once the output has a structure: target allowlist, evidence, compile dry-run, policy, and YAML. */
function finish(
  deps: { compile: (input: CompileInput) => CompileResult },
  input: ArchitectInput,
  proposal: ArchitectProposal,
  specCheck: SpecCheck,
  run: { usage: ArchitectUsage; latencyMs: number; repairs: 0 | 1; provider: ModelProvider },
): ArchitectPipelineResult {
  const issues: Issue[] = [];
  const compileIssues: Issue[] = [];
  let policy: PolicyResult[] = [];

  // Step 4: unknown evidence IDs are dropped with a warning. "user" is always allowed.
  const known = new Set(input.evidenceIds);
  const isKnown = (e: string): boolean => e === 'user' || known.has(e);
  const dropped = proposal.assumptions.some((a) => a.evidence.some((e) => !isKnown(e)));
  const assumptions = proposal.assumptions.map((a) => ({ ...a, evidence: a.evidence.filter(isKnown) }));
  if (dropped) {
    issues.push({
      path: '/assumptions',
      code: 'ai.evidence_unknown',
      message: 'Evidence IDs that are not in the analysis were dropped.',
      severity: 'warning',
    });
  }
  const checked: ArchitectProposal = { ...proposal, assumptions };

  const base = input.baseSpecYaml == null ? null : redactBaseSpec(input.baseSpecYaml);
  if (base !== null && base.yaml === null) {
    issues.push({
      path: '/spec',
      code: 'ai.base_spec_omitted',
      message: 'The base spec could not be read, so it was not sent to the model.',
      severity: 'warning',
    });
  }

  const result = (
    status: 'valid' | 'partial' | 'invalid',
    specYaml: string | null,
  ): ArchitectPipelineResult => ({
    kind: 'proposal',
    status,
    proposal: checked,
    specYaml,
    validation: { issues, compileIssues, policy },
    usage: run.usage,
    latencyMs: run.latencyMs,
    repairs: run.repairs,
    provider: run.provider.id,
    modelId: run.provider.modelId,
  });

  if (specCheck.kind === 'missing') {
    issues.push({
      path: '/spec',
      code: 'ai.spec_missing',
      message: 'The proposal has no spec.',
      severity: 'error',
    });
    return result('invalid', null);
  }
  if (specCheck.kind === 'invalid') {
    issues.push(...specCheck.issues);
    return result('invalid', null);
  }

  // Hidden env values come back before the deterministic checks. The proposal keeps the placeholders.
  const restored = restoreHiddenValues(specCheck.spec, base?.originals ?? new Map<string, string>());
  if (restored.issues.length > 0) {
    issues.push(...restored.issues);
    return result('invalid', null);
  }

  // Step 3: the target must be one of the targets in the context.
  const spec = restored.spec;
  if (!input.context.targets.some((t) => t.name === spec.spec.target)) {
    issues.push({
      path: '/spec/spec/target',
      code: 'ai.target_not_allowed',
      message: 'The target is not one of the targets in the context.',
      severity: 'error',
    });
    return result('invalid', null);
  }

  // Steps 5 and 6: normalize, compile as a dry run, read the policy results.
  const normalized = normalizeSpec(spec);
  const compileInput = input.compileInputFor(normalized);
  let infeasible = false;
  if (compileInput === null) {
    compileIssues.push({
      path: '/spec/spec/target',
      code: 'compile.target_not_found',
      message: 'The target has no compile input.',
      severity: 'error',
    });
  } else {
    const outcome = deps.compile(compileInput);
    if (!outcome.ok) {
      compileIssues.push(...outcome.issues);
    } else {
      compileIssues.push(...outcome.document.issues);
      infeasible = outcome.status === 'infeasible';
      if ('selected' in outcome.document) policy = outcome.document.selected.policy;
    }
  }

  // Step 7: the YAML of the validated spec. Stored only for a spec that passed steps 2 and 3.
  const specYaml = specToYaml(spec);
  const hasCompileError = compileIssues.some((i) => i.severity === 'error');
  const denied = policy.some((p) => p.outcome === 'deny');
  const clean =
    !hasCompileError &&
    !denied &&
    !infeasible &&
    checked.questions.length === 0 &&
    checked.unsupportedRequests.length === 0;
  return result(clean ? 'valid' : 'partial', specYaml);
}
