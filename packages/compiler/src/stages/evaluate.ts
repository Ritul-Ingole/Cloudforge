import type { Issue } from '@cloudforge/contracts';
import { naming, ownershipLabels } from '../naming.js';
import type { Candidate } from '../document.js';
import { estimateCost } from '../cost/estimate.js';
import { evaluateSpecPolicies } from '../policy/registry.js';
import type { PlanningProfile } from '../profiles.js';
import { computeScores } from '../scores.js';
import type { CompileInput, EnvironmentIR, ResolvedGraph } from '../types.js';
import { buildCandidateShell } from './candidates.js';
import { expandStage } from './expand.js';
import { compareUtf8 } from './resolve.js';

export type EvaluatedCandidate = {
  candidate: Candidate;
  /** `false` when the shell or the expansion failed: the IR is empty. */
  built: boolean;
  /** The issues of a failed shell or expansion. */
  issues: Issue[];
};

/** The IR of a candidate that could not be built: target, naming and labels only. */
function emptyIr(input: CompileInput): EnvironmentIR {
  const { prefix, envShort } = naming(input.environment);
  return {
    target: { kind: input.target.kind, name: input.target.name, region: input.spec.region },
    naming: { prefix, envShort },
    labels: ownershipLabels({
      organizationId: input.organizationId,
      environmentId: input.environment.id,
      catalogVersion: input.catalog.version,
    }),
    moduleInstances: [],
    resources: [],
    secretsToMaterialize: [],
  };
}

/**
 * Stages 5 to 7 for one profile: shell, expansion, cost, policy, feasibility and scores. A failure before
 * the cost is known makes the candidate infeasible (it never aborts the other profiles).
 *
 * @see docs/specs/COMPILER.md#8-stage-78-cost-policy-feasibility-scores-selection
 */
export function evaluateCandidate(
  input: CompileInput,
  graph: ResolvedGraph,
  profile: PlanningProfile,
  specWarnings: Issue[],
): EvaluatedCandidate {
  const { spec, target } = input;
  const shell = buildCandidateShell(profile, spec, target.kind);
  const failed = (
    issues: Issue[],
    sizes: Candidate['resolvedSizes'],
    aws: Candidate['aws'],
  ): EvaluatedCandidate => ({
    built: false,
    issues,
    candidate: {
      profile: profile.id,
      feasible: false,
      infeasibleReasons: [...new Set(issues.map((i) => i.code))].sort(compareUtf8),
      resolvedSizes: sizes,
      aws,
      ir: emptyIr(input),
      cost: {
        status: 'unknown',
        hourlyUsd: null,
        totalUsd: null,
        oneTimeUsd: null,
        lineItems: [],
        assumptions: ['Cost not estimated because the candidate could not be built.'],
        pricingVersion: input.pricing === null ? 'none' : input.pricing.version,
      },
      policy: [],
      scores: { costPerHourUsd: null, estimatedReadySeconds: 0, isolation: 0, parity: null },
    },
  });
  if ('issues' in shell) return failed(shell.issues, {}, null);
  const expanded = expandStage(input, graph, shell);
  if (!expanded.ok) return failed(expanded.issues, shell.resolvedSizes, shell.aws);

  const ir = expanded.ir;
  const cost = estimateCost({
    targetKind: target.kind,
    candidate: { ...shell, ir },
    spec,
    pricing: input.pricing,
    ttlHours: spec.ttlHours,
  });
  const policy = evaluateSpecPolicies({
    spec,
    specWarnings,
    candidate: shell,
    cost,
    orgPolicy: input.orgPolicy.settings,
    target: { kind: target.kind, config: target.config },
    repositoryTrustedForBuild: input.repositoryTrustedForBuild,
  });
  const infeasibleReasons = policy.filter((r) => r.outcome === 'deny').map((r) => r.ruleId);
  return {
    built: true,
    issues: [],
    candidate: {
      profile: profile.id,
      feasible: infeasibleReasons.length === 0,
      infeasibleReasons,
      resolvedSizes: shell.resolvedSizes,
      aws: shell.aws,
      ir,
      cost,
      policy,
      scores: computeScores(ir, input.catalog, graph, profile, cost),
    },
  };
}
