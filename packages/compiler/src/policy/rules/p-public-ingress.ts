import { MESSAGES } from '../messages.js';
import { NOT_AWS, awsConfigOf, componentPath, fail, pass, skip } from '../rule-helpers.js';
import type { SpecRule } from '../types.js';

export const pPublicIngress: SpecRule = {
  id: 'P-PUBLIC-INGRESS',
  severity: 'deny',
  evaluate(input) {
    if (input.target.kind !== 'aws') return skip(NOT_AWS);
    const first = input.spec.components.findIndex((c) => c.expose === 'public');
    if (first < 0) return pass();
    // A config of another kind counts as "no CIDRs", so the rule denies.
    const config = awsConfigOf(input);
    const cidrs = config?.ingressCidrs ?? [];
    const open = cidrs.includes('0.0.0.0/0') && config?.allowPublicInternet !== true;
    if (cidrs.length > 0 && !open) return pass();
    return fail(MESSAGES['P-PUBLIC-INGRESS'], componentPath(first, 'expose'));
  },
};
