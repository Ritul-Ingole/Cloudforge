import { MESSAGES, render } from '../messages.js';
import { NOT_AWS, fail, pass, skip } from '../rule-helpers.js';
import type { SpecRule } from '../types.js';

export const pCostProvisional: SpecRule = {
  id: 'P-COST-PROVISIONAL',
  severity: 'warn',
  evaluate({ target, cost, spec }) {
    if (target.kind !== 'aws') return skip(NOT_AWS);
    if (cost.status !== 'provisional') return pass();
    return fail(render(MESSAGES['P-COST-PROVISIONAL'], { region: spec.region ?? '(none)' }));
  },
};
