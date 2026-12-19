import { fail, pass, skip } from '../rule-helpers.js';
import type { ExecutionRule } from '../execution-rules.js';
import { nameList } from './x-helpers.js';

export const xDestroyOwnership: ExecutionRule = {
  id: 'X-DESTROY-OWNERSHIP',
  evaluate({ action, summary, environmentId }) {
    if (action !== 'destroy') return skip('the plan is not a destroy plan.');
    const notDeletes = summary.changes.filter((c) => c.actions !== 'delete').map((c) => c.address);
    if (notDeletes.length > 0) return fail(`A destroy plan may only delete: ${nameList(notDeletes)}.`);
    const foreign = summary.changes
      .filter((c) => c.labels['cloudforge.env'] !== environmentId)
      .map((c) => c.address);
    if (foreign.length > 0)
      return fail(`These resources are not labelled as owned by this environment: ${nameList(foreign)}.`);
    return pass();
  },
};
