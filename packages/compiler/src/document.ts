import type { CostEstimate, Issue, PolicyResult, TargetKind } from '@cloudforge/contracts';
import { canonicalJson, sha256Hex } from '@cloudforge/core';
import type { CandidateShell, EnvironmentIR, GraphEdge } from './types.js';

/** One node of the plan graph. `size` is the resolved size of the selected candidate, else the spec size. */
export type GraphNode = {
  id: string;
  label: string;
  type: 'container-service' | 'postgres';
  expose: 'public' | 'internal';
  size: string;
  port: number;
};

/** One planning profile's result. */
export type Candidate = {
  profile: 'minimal-cost' | 'balanced';
  feasible: boolean;
  /** Deny rule IDs, or the sorted issue codes of a failed expansion. */
  infeasibleReasons: string[];
  resolvedSizes: Record<string, 'xs' | 's' | 'm'>;
  aws: CandidateShell['aws'];
  ir: EnvironmentIR;
  cost: CostEstimate;
  policy: PolicyResult[];
  scores: {
    costPerHourUsd: string | null;
    estimatedReadySeconds: number;
    isolation: number;
    parity: number | null;
  };
};

export type PlanInputs = {
  organizationId: string;
  environmentId: string;
  environmentName: string;
  action: 'create' | 'update';
  specDigest: string;
  commitSha: string;
  targetId: string;
  targetKind: TargetKind;
  targetConfigVersion: number;
  region: string | null;
  ttlHours: number;
  requestedProfile: 'minimal-cost' | 'balanced';
};

/** @see docs/specs/COMPILER.md#9-plan-document */
export type PlanDocument = {
  documentVersion: 1;
  compilerVersion: string;
  catalogVersion: string;
  policyVersion: string;
  pricingVersion: string;
  inputs: PlanInputs;
  status: 'feasible' | 'infeasible';
  graph: { nodes: GraphNode[]; edges: GraphEdge[] };
  order: string[];
  selected: Candidate;
  /** The other profiles, in registry order. */
  alternatives: Candidate[];
  /** Warnings, plus the issues of a requested candidate that could not be built. */
  issues: Issue[];
  explanations: { subject: string; code: string; text: string }[];
};

/** A document without a digest: compilation stopped before candidates. */
export type RejectedPlanDocument = {
  documentVersion: 1;
  compilerVersion: string;
  inputs: PlanInputs;
  status: 'rejected';
  issues: Issue[];
};

/**
 * Result of `compile()`. The `'expand'` stage is part of the contract but `compile()` never returns it:
 * a candidate that fails to expand becomes an infeasible candidate (`ok: true`, `status: 'infeasible'`
 * when it is the requested one).
 *
 * @see docs/specs/COMPILER.md#1-inputs-and-outputs
 */
export type CompileResult =
  | { ok: false; stage: 'resolve' | 'capability' | 'expand'; issues: Issue[]; document: RejectedPlanDocument }
  | { ok: true; status: 'feasible'; document: PlanDocument; planDigest: string }
  | { ok: true; status: 'infeasible'; document: PlanDocument; planDigest: null };

/** `sha256Hex(canonicalJson(doc))`. */
export function computePlanDigest(doc: PlanDocument): string {
  return sha256Hex(canonicalJson(doc));
}
