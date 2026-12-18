import { MESSAGES, render } from '../messages.js';
import { fail, pass } from '../rule-helpers.js';
import type { SpecRule } from '../types.js';

export const pTtlMax: SpecRule = {
  id: 'P-TTL-MAX',
  severity: 'deny',
  evaluate({ spec, orgPolicy }) {
    if (spec.ttlHours <= orgPolicy.maxTtlHours) return pass();
    return fail(
      render(MESSAGES['P-TTL-MAX'], { ttl: String(spec.ttlHours), max: String(orgPolicy.maxTtlHours) }),
      '/spec/ttl/hours',
    );
  },
};
