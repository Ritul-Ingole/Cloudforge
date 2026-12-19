import { fail, pass, skip } from '../rule-helpers.js';
import type { ExecutionRule } from '../execution-rules.js';
import { compareUtf8 } from '../../stages/resolve.js';
import { nameList } from './x-helpers.js';

export const xLabelsPresent: ExecutionRule = {
  id: 'X-LABELS-PRESENT',
  evaluate({ action, summary, supportsLabelsTypes, expectedLabels }) {
    if (action === 'destroy') return skip('destroy plans create no resources.');
    const keys = Object.keys(expectedLabels).sort(compareUtf8);
    const bad = summary.changes
      .filter((c) => c.actions !== 'delete' && supportsLabelsTypes.includes(c.type))
      .filter((c) => keys.some((k) => c.labels[k] !== expectedLabels[k]))
      .map((c) => c.address);
    return bad.length === 0 ? pass() : fail(`These resources lack the ownership labels: ${nameList(bad)}.`);
  },
};
