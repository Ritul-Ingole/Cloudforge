import type {
  ConformanceReport,
  ExecutionChangeSummary,
  PolicyResult,
  TargetConfig,
  TargetKind,
} from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import { MODULE_CATALOG } from '../catalog/catalog.js';
import { compareUtf8 } from '../stages/resolve.js';
import type { EnvironmentIR } from '../types.js';
import { xConformance } from './rules/x-conformance.js';
import { xDestroyOwnership } from './rules/x-destroy-ownership.js';
import { xIngressCidrs } from './rules/x-ingress-cidrs.js';
import { xLabelsPresent } from './rules/x-labels-present.js';
import { xNoDataOrForeignProviders } from './rules/x-no-data-or-foreign-providers.js';
import { xNoUnexpectedDelete } from './rules/x-no-unexpected-delete.js';
import { xRegion } from './rules/x-region.js';
import { xResourceTypes } from './rules/x-resource-types.js';
import type { RuleOutcome } from './types.js';

/**
 * What the execution rules read: the planned changes of the adapter, the conformance report and the facts of
 * the target. The caller derives the type lists from the module catalog.
 *
 * @see docs/specs/POLICY_AND_COST.md#6-execution-level-rules
 */
export type ExecutionPolicyInput = {
  kind: TargetKind;
  action: 'create' | 'update' | 'destroy';
  summary: ExecutionChangeSummary;
  /** `null` for a destroy plan. */
  conformance: ConformanceReport | null;
  /** `null` for a destroy plan. */
  ir: EnvironmentIR | null;
  environmentId: string;
  targetConfig: TargetConfig;
  specRegion: string | null;
  allowedResourceTypes: string[];
  replaceAllowedTypes: string[];
  supportsLabelsTypes: string[];
  expectedLabels: Record<string, string>;
  /** Provider names found in the generated configuration (`docker`, `aws`). */
  providerConfigKeys: string[];
};

export type ExecutionRule = { id: string; evaluate(input: ExecutionPolicyInput): RuleOutcome };

/** The eight execution rules, in rule-ID order. */
export const EXECUTION_RULES: readonly ExecutionRule[] = [
  xConformance,
  xDestroyOwnership,
  xIngressCidrs,
  xLabelsPresent,
  xNoDataOrForeignProviders,
  xNoUnexpectedDelete,
  xRegion,
  xResourceTypes,
];

/**
 * Evaluates every execution rule and returns one result per rule, sorted by rule ID. Every execution rule
 * denies. A rule that fails without a message is a bug.
 *
 * @see docs/specs/POLICY_AND_COST.md#6-execution-level-rules
 */
export function evaluateExecutionPolicies(input: ExecutionPolicyInput): PolicyResult[] {
  const results = EXECUTION_RULES.map((rule): PolicyResult => {
    const outcome = rule.evaluate(input);
    if (outcome.ok)
      return { ruleId: rule.id, severity: 'deny', outcome: 'pass', message: outcome.message ?? 'Passed.' };
    if (outcome.message === undefined)
      throw new AppError('INTERNAL', `rule ${rule.id} failed without a message`);
    return { ruleId: rule.id, severity: 'deny', outcome: 'deny', message: outcome.message };
  });
  return results.sort((a, b) => compareUtf8(a.ruleId, b.ruleId));
}

/** The created types of a kind's modules that pass `keep`, in catalog order. */
function typesWhere(
  kind: TargetKind,
  keep: (created: { supportsLabels: boolean; replaceAllowed: boolean }) => boolean,
): string[] {
  const types = new Set<string>();
  for (const module of MODULE_CATALOG.modules) {
    if (module.targetKind !== kind) continue;
    for (const created of module.creates) if (keep(created)) types.add(created.type);
  }
  return [...types];
}

/** Resource types a replacement is allowed on (input of X-NO-UNEXPECTED-DELETE). */
export const replaceAllowedTypes = (kind: TargetKind): string[] => typesWhere(kind, (c) => c.replaceAllowed);

/** Resource types that carry ownership labels (input of X-LABELS-PRESENT). */
export const supportsLabelsTypes = (kind: TargetKind): string[] => typesWhere(kind, (c) => c.supportsLabels);
