import type { Issue } from '@cloudforge/contracts';
import { policyVersion } from './policy/registry.js';
import type { CompileResult, GraphNode, PlanDocument, PlanInputs, RejectedPlanDocument } from './document.js';
import { computePlanDigest } from './document.js';
import { explain } from './explanations.js';
import { PLANNING_PROFILES } from './profiles.js';
import { capabilityStage } from './stages/capability.js';
import { evaluateCandidate } from './stages/evaluate.js';
import { pointerSegment, resolveStage, sortIssues, sortedComponents } from './stages/resolve.js';
import { selectCandidate } from './stages/select.js';
import type { CompileInput } from './types.js';
import { COMPILER_VERSION } from './version.js';
import type { NormalizedSpec } from '@cloudforge/spec';

/** Same heuristic as the spec parser (`secretLiteralWarnings` in @cloudforge/spec). */
const SECRET_KEY = /(SECRET|TOKEN|PASSWORD|PRIVATE_KEY|API_KEY)/;

/**
 * `spec.secret_literal_suspected` warnings, derived from the normalized spec because `CompileInput` has no
 * `specWarnings`. Same code and message as the parser; paths index the name-sorted components.
 */
export function secretLiteralWarnings(spec: NormalizedSpec): Issue[] {
  const warnings: Issue[] = [];
  sortedComponents(spec).forEach((c, i) => {
    for (const entry of c.env) {
      if (entry.source.kind !== 'value' || entry.source.value === '' || !SECRET_KEY.test(entry.name))
        continue;
      warnings.push({
        path: `/spec/components/${String(i)}/env/${pointerSegment(entry.name)}`,
        code: 'spec.secret_literal_suspected',
        message: `"${entry.name}" looks like a secret; use secretRef instead of a literal value.`,
        severity: 'warning',
      });
    }
  });
  return sortIssues(warnings);
}

function planInputs(input: CompileInput): PlanInputs {
  return {
    organizationId: input.organizationId,
    environmentId: input.environment.id,
    environmentName: input.environment.name,
    action: input.action,
    specDigest: input.specDigest,
    commitSha: input.commitSha,
    targetId: input.target.id,
    targetKind: input.target.kind,
    targetConfigVersion: input.target.configVersion,
    region: input.spec.region,
    ttlHours: input.spec.ttlHours,
    requestedProfile: input.requestedProfile,
  };
}

function rejected(
  input: CompileInput,
  stage: 'resolve' | 'capability',
  issues: Issue[],
): Extract<CompileResult, { ok: false }> {
  const sorted = sortIssues(issues);
  const document: RejectedPlanDocument = {
    documentVersion: 1,
    compilerVersion: COMPILER_VERSION,
    inputs: planInputs(input),
    status: 'rejected',
    issues: sorted,
  };
  return { ok: false, stage, issues: sorted, document };
}

/**
 * Compiles a normalized spec into a plan document. Pure and deterministic: no clock, no randomness, no I/O.
 * Stages 3 and 4 failures return `ok: false`. Otherwise one candidate per profile is built, costed and checked
 * against the policy. The requested profile is selected without substitution; an infeasible one gives
 * `status: 'infeasible'` and no digest.
 *
 * @see docs/specs/COMPILER.md#1-inputs-and-outputs
 */
export function compile(input: CompileInput): CompileResult {
  const resolved = resolveStage(input.spec);
  if (!resolved.ok) return rejected(input, 'resolve', resolved.issues);
  const capability = capabilityStage(input);
  if (capability.length > 0) return rejected(input, 'capability', capability);

  const warnings = secretLiteralWarnings(input.spec);
  const { graph } = resolved;
  const evaluated = PLANNING_PROFILES.map((profile) => evaluateCandidate(input, graph, profile, warnings));
  const { selected, alternatives } = selectCandidate(evaluated, input.requestedProfile);

  const nodes: GraphNode[] = sortedComponents(input.spec).map((c) => ({
    id: c.name,
    label: c.name,
    type: c.type,
    expose: c.expose,
    size: Object.hasOwn(selected.candidate.resolvedSizes, c.name)
      ? (selected.candidate.resolvedSizes[c.name] ?? c.size)
      : c.size,
    port: c.port,
  }));

  const document: PlanDocument = {
    documentVersion: 1,
    compilerVersion: COMPILER_VERSION,
    catalogVersion: input.catalog.version,
    policyVersion: policyVersion(input.orgPolicy.version),
    pricingVersion: input.pricing === null ? 'none' : input.pricing.version,
    inputs: planInputs(input),
    status: selected.candidate.feasible ? 'feasible' : 'infeasible',
    graph: { nodes, edges: graph.edges },
    order: graph.order,
    selected: selected.candidate,
    alternatives: alternatives.map((a) => a.candidate),
    issues: sortIssues([...warnings, ...selected.issues]),
    explanations: explain({
      spec: input.spec,
      targetKind: input.target.kind,
      selected: selected.candidate,
      built: selected.built,
      order: graph.order,
    }),
  };
  return document.status === 'feasible'
    ? { ok: true, status: 'feasible', document, planDigest: computePlanDigest(document) }
    : { ok: true, status: 'infeasible', document, planDigest: null };
}
