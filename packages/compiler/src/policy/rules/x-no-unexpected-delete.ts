import { fail, pass, skip } from '../rule-helpers.js';
import type { ExecutionRule } from '../execution-rules.js';
import { nameList } from './x-helpers.js';

export const xNoUnexpectedDelete: ExecutionRule = {
  id: 'X-NO-UNEXPECTED-DELETE',
  evaluate({ action, summary, replaceAllowedTypes }) {
    if (action === 'destroy') return skip('destroy plans delete by design.');
    const bad = summary.changes
      .filter(
        (c) => c.actions === 'delete' || (c.actions === 'replace' && !replaceAllowedTypes.includes(c.type)),
      )
      .map((c) => c.address);
    return bad.length === 0
      ? pass()
      : fail(`The plan deletes or replaces resources it may not: ${nameList(bad)}.`);
  },
};
