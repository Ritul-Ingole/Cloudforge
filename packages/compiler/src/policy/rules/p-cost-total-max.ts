import { Dec } from '../../cost/decimal.js';
import { MESSAGES, render, usd, usdLimit } from '../messages.js';
import { fail, minLimit, pass, skip } from '../rule-helpers.js';
import type { SpecRule } from '../types.js';

export const pCostTotalMax: SpecRule = {
  id: 'P-COST-TOTAL-MAX',
  severity: 'deny',
  evaluate({ cost, spec, orgPolicy }) {
    if (cost.totalUsd === null) return skip('total cost is unknown.');
    const limit = minLimit(spec.constraints.maxTotalCostUsd, orgPolicy.maxTotalCostUsd);
    if (Dec.parse(cost.totalUsd).cmp(limit) <= 0) return pass();
    return fail(
      render(MESSAGES['P-COST-TOTAL-MAX'], {
        total: usd(cost.totalUsd),
        ttl: String(spec.ttlHours),
        limit: usdLimit(limit),
      }),
    );
  },
};
