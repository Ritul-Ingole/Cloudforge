import { MESSAGES, render } from '../messages.js';
import { NOT_AWS, awsConfigOf, fail, pass, skip } from '../rule-helpers.js';
import type { SpecRule } from '../types.js';

export const pRegionAllowed: SpecRule = {
  id: 'P-REGION-ALLOWED',
  severity: 'deny',
  evaluate(input) {
    if (input.target.kind !== 'aws') return skip(NOT_AWS);
    const region = input.spec.region;
    // A config of another kind counts as "no allowed regions", so the rule denies.
    const targetRegions = awsConfigOf(input)?.allowedRegions ?? [];
    if (
      region !== null &&
      input.orgPolicy.allowedRegions.includes(region) &&
      targetRegions.includes(region)
    ) {
      return pass();
    }
    return fail(render(MESSAGES['P-REGION-ALLOWED'], { region: region ?? '(none)' }), '/spec/region');
  },
};
