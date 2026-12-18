import { MESSAGES } from '../messages.js';
import { fail, pass } from '../rule-helpers.js';
import type { SpecRule } from '../types.js';

export const pCostKnown: SpecRule = {
  id: 'P-COST-KNOWN',
  severity: ({ target, orgPolicy }) =>
    target.kind === 'aws' && orgPolicy.failOnUnknownCost ? 'deny' : 'warn',
  evaluate({ cost }) {
    return cost.status === 'partial' || cost.status === 'unknown' ? fail(MESSAGES['P-COST-KNOWN']) : pass();
  },
};
