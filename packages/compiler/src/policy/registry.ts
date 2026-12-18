import type { PolicyResult } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import { compareUtf8 } from '../stages/resolve.js';
import { SPEC_RULES } from './spec-rules.js';
import type { SpecPolicyInput } from './types.js';

export { SPEC_RULES } from './spec-rules.js';
export type { PolicyCandidate, RuleOutcome, SpecPolicyInput, SpecRule } from './types.js';

/**
 * Version of the rule set. Changing a rule, a severity or a message text needs a bump, because
 * the results are part of the plan digest.
 */
export const POLICY_RULESET_VERSION = '1.0.0';

/** `"1.0.0+org.<n>"` for the organization policy version `n`. */
export function policyVersion(orgPolicyVersion: number): string {
  return `${POLICY_RULESET_VERSION}+org.${String(orgPolicyVersion)}`;
}

/**
 * Evaluates every spec rule and returns one result per rule, sorted by rule ID. A rule that throws is
 * a bug, so nothing is caught here. A result has no `path` key unless the rule failed with a path.
 *
 * @see docs/specs/POLICY_AND_COST.md#3-spec-level-rules
 */
export function evaluateSpecPolicies(input: SpecPolicyInput): PolicyResult[] {
  const results = SPEC_RULES.map((rule): PolicyResult => {
    const severity = typeof rule.severity === 'function' ? rule.severity(input) : rule.severity;
    const outcome = rule.evaluate(input);
    if (outcome.ok) {
      return { ruleId: rule.id, severity, outcome: 'pass', message: outcome.message ?? 'Passed.' };
    }
    if (outcome.message === undefined)
      throw new AppError('INTERNAL', `rule ${rule.id} failed without a message`);
    const base = { ruleId: rule.id, severity, outcome: severity, message: outcome.message };
    return outcome.path === undefined ? base : { ...base, path: outcome.path };
  });
  return results.sort((a, b) => compareUtf8(a.ruleId, b.ruleId));
}
