import { fail, pass } from '../rule-helpers.js';
import type { ExecutionRule } from '../execution-rules.js';
import { nameList } from './x-helpers.js';

export const xResourceTypes: ExecutionRule = {
  id: 'X-RESOURCE-TYPES',
  evaluate({ summary, allowedResourceTypes }) {
    const bad = summary.changes.filter((c) => !allowedResourceTypes.includes(c.type)).map((c) => c.type);
    return bad.length === 0
      ? pass()
      : fail(`Resource types are not allowed for this target: ${nameList(bad)}.`);
  },
};
