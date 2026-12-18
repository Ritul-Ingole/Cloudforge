import type { CostEstimate, Issue, OrgPolicySettings, TargetConfig, TargetKind } from '@cloudforge/contracts';
import type { NormalizedSpec } from '@cloudforge/spec';
import type { CandidateShell } from '../types.js';

/**
 * The part of a candidate that spec rules read. This is narrower than COMPILER section 9 `Candidate`
 * (CF-039), which is assignable to it.
 */
export type PolicyCandidate = Pick<CandidateShell, 'profile' | 'resolvedSizes' | 'aws'>;

/** @see docs/specs/POLICY_AND_COST.md#3-spec-level-rules */
export type SpecPolicyInput = {
  spec: NormalizedSpec;
  specWarnings: Issue[];
  candidate: PolicyCandidate;
  cost: CostEstimate;
  orgPolicy: OrgPolicySettings;
  target: { kind: TargetKind; config: TargetConfig };
  repositoryTrustedForBuild: boolean;
};

/** What a rule decides. `message` is required when `ok` is false; `path` is only used on failure. */
export type RuleOutcome = { ok: boolean; message?: string; path?: string };

export type SpecRule = {
  id: string;
  severity: 'deny' | 'warn' | ((input: SpecPolicyInput) => 'deny' | 'warn');
  evaluate(input: SpecPolicyInput): RuleOutcome;
};
