import { Dec } from '../../cost/decimal.js';
import { MESSAGES, render, usd, usdLimit } from '../messages.js';
import { fail, minLimit, pass, skip } from '../rule-helpers.js';
import type { SpecRule } from '../types.js';

export const pCostHourlyMax: SpecRule = {
  id: 'P-COST-HOURLY-MAX',
  severity: 'deny',
  evaluate({ cost, spec, orgPolicy }) {
    if (cost.hourlyUsd === null) return skip('hourly cost is unknown.');
    const limit = minLimit(spec.constraints.maxHourlyCostUsd, orgPolicy.maxHourlyCostUsd);
    if (Dec.parse(cost.hourlyUsd).cmp(limit) <= 0) return pass();
    return fail(
      render(MESSAGES['P-COST-HOURLY-MAX'], { hourly: usd(cost.hourlyUsd), limit: usdLimit(limit) }),
    );
  },
};
