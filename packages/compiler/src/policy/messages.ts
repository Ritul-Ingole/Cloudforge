import { AppError } from '@cloudforge/core';
import type { Dec } from '../cost/decimal.js';
import { compareUtf8 } from '../stages/resolve.js';

/**
 * Message templates of POLICY_AND_COST section 3. The texts become part of the plan digest, so a
 * change needs a `POLICY_RULESET_VERSION` bump.
 */
export const MESSAGES = {
  passed: 'Passed.',
  'P-COST-HOURLY-MAX': 'Estimated {hourly}/h exceeds the limit {limit}/h.',
  'P-COST-KNOWN': 'Cost cannot be fully estimated for this target.',
  'P-COST-PROVISIONAL': 'Some rates are provisional (not verified for {region}).',
  'P-COST-TOTAL-MAX': 'Estimated total {total} for {ttl} h exceeds {limit}.',
  'P-DB-NOT-PUBLIC': 'Databases cannot be public.',
  'P-IMAGE-ALLOWLIST': 'Image {image} is not in the organization allowlist.',
  'P-PUBLIC-EXPOSURE': 'Public endpoints: {names}.',
  'P-PUBLIC-INGRESS': 'AWS public endpoints need allowlisted ingress CIDRs.',
  'P-REGION-ALLOWED': 'Region {region} is not allowed.',
  'P-SECRET-LITERAL': 'Possible secret in plain env value: {keys}.',
  'P-SIZE-MAX': 'Size {size} of {component} exceeds {max}.',
  'P-SPOT-INTERRUPTION': 'Fargate Spot tasks can be interrupted.',
  'P-TARGET-KIND-ALLOWED': 'Target kind {kind} is not allowed by policy.',
  'P-TRUSTED-BUILD': 'Builds require a repository trusted by an owner.',
  'P-TTL-MAX': 'TTL {ttl} h exceeds {max} h.',
} as const;

/**
 * Fills `{name}` placeholders in one pass. A replacer function is used on purpose: values start with
 * "$", and "$1" or "$&" are special in a replacement string. A missing value is a bug.
 */
export function render(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{(\w+)\}/g, (_match, key: string) => {
    const value = Object.hasOwn(values, key) ? values[key] : undefined;
    if (value === undefined) throw new AppError('INTERNAL', `message template has no value for {${key}}`);
    return value;
  });
}

/** An estimate string as the estimator printed it, with "$". */
export const usd = (estimate: string): string => `$${estimate}`;

/** A limit, never rounded (a decimal has at most 9 digits). */
export const usdLimit = (limit: Dec): string => `$${limit.toFixedTrim(9)}`;

/** Unique values sorted by code point, joined with ", ". */
export function list(values: readonly string[]): string {
  return [...new Set(values)].sort(compareUtf8).join(', ');
}

export const notApplicable = (reason: string): string => `Not applicable: ${reason}`;
