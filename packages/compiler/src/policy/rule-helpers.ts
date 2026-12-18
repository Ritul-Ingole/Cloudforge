import type { TargetConfig } from '@cloudforge/contracts';
import { Dec } from '../cost/decimal.js';
import { MESSAGES, notApplicable } from './messages.js';
import type { RuleOutcome, SpecPolicyInput } from './types.js';

type AwsTargetConfig = Extract<TargetConfig, { kind: 'aws' }>;

export const pass = (): RuleOutcome => ({ ok: true, message: MESSAGES.passed });
export const skip = (reason: string): RuleOutcome => ({ ok: true, message: notApplicable(reason) });
export const fail = (message: string, path?: string): RuleOutcome =>
  path === undefined ? { ok: false, message } : { ok: false, message, path };

export const NOT_AWS = 'target is not aws.';

/** The aws config, or `null` when the target is not aws or its config is of another kind (fail closed). */
export function awsConfigOf(input: SpecPolicyInput): AwsTargetConfig | null {
  return input.target.kind === 'aws' && input.target.config.kind === 'aws' ? input.target.config : null;
}

/** `min(spec limit if set, org limit)` with exact decimal comparison. */
export function minLimit(specLimit: string | null, orgLimit: string): Dec {
  const org = Dec.parse(orgLimit);
  if (specLimit === null) return org;
  const fromSpec = Dec.parse(specLimit);
  return fromSpec.cmp(org) < 0 ? fromSpec : org;
}

export const componentPath = (index: number, field: string): string =>
  `/spec/components/${String(index)}/${field}`;
