import { MESSAGES } from '../messages.js';
import { componentPath, fail, pass } from '../rule-helpers.js';
import type { SpecRule } from '../types.js';

export const pDbNotPublic: SpecRule = {
  id: 'P-DB-NOT-PUBLIC',
  severity: 'deny',
  evaluate({ spec }) {
    const index = spec.components.findIndex((c) => c.type === 'postgres' && c.expose === 'public');
    return index < 0 ? pass() : fail(MESSAGES['P-DB-NOT-PUBLIC'], componentPath(index, 'expose'));
  },
};
