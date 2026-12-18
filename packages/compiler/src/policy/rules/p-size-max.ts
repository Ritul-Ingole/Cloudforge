import { MESSAGES, render } from '../messages.js';
import { componentPath, fail, pass } from '../rule-helpers.js';
import type { SpecRule } from '../types.js';

const RANK: Readonly<Record<string, number>> = { xs: 0, s: 1, m: 2 };
/** An unknown size ranks above every limit, so the rule fails closed. */
const rank = (size: string): number => (Object.hasOwn(RANK, size) ? (RANK[size] ?? Infinity) : Infinity);

export const pSizeMax: SpecRule = {
  id: 'P-SIZE-MAX',
  severity: 'deny',
  evaluate({ spec, candidate, orgPolicy }) {
    const max = orgPolicy.maxComponentSize;
    const violations: { index: number; size: string; component: string }[] = [];
    spec.components.forEach((c, index) => {
      if (!Object.hasOwn(candidate.resolvedSizes, c.name)) return;
      const size = candidate.resolvedSizes[c.name];
      if (size !== undefined && rank(size) > rank(max)) violations.push({ index, size, component: c.name });
    });
    const first = violations[0];
    if (first === undefined) return pass();
    return fail(
      violations
        .map((v) => render(MESSAGES['P-SIZE-MAX'], { size: v.size, component: v.component, max }))
        .join(' '),
      componentPath(first.index, 'size'),
    );
  },
};
