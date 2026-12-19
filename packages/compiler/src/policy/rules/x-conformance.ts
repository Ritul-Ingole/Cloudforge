import { fail, pass, skip } from '../rule-helpers.js';
import type { ExecutionRule } from '../execution-rules.js';
import { nameList } from './x-helpers.js';

export const xConformance: ExecutionRule = {
  id: 'X-CONFORMANCE',
  evaluate({ action, conformance }) {
    if (action === 'destroy') return skip('destroy plans have no conformance check.');
    if (conformance === null) return fail('The plan has no conformance report.');
    if (conformance.conforming) return pass();
    const parts: string[] = [];
    if (conformance.unexpected.length > 0)
      parts.push(`unexpected changes: ${nameList(conformance.unexpected.map((u) => u.address))}`);
    if (conformance.missing.length > 0) parts.push(`missing: ${nameList(conformance.missing)}`);
    if (conformance.incompatible.length > 0)
      parts.push(`incompatible actions: ${nameList(conformance.incompatible.map((i) => i.address))}`);
    return fail(`The plan does not match the compiled plan (${parts.join('; ')}).`);
  },
};
