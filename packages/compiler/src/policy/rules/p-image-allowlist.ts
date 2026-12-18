import { MESSAGES, render } from '../messages.js';
import { componentPath, fail, pass } from '../rule-helpers.js';
import type { SpecRule } from '../types.js';

export const pImageAllowlist: SpecRule = {
  id: 'P-IMAGE-ALLOWLIST',
  severity: 'deny',
  evaluate({ spec, orgPolicy }) {
    const violations: { index: number; image: string }[] = [];
    spec.components.forEach((c, index) => {
      if (c.image !== null && !orgPolicy.allowedImages.includes(c.image))
        violations.push({ index, image: c.image });
    });
    const first = violations[0];
    if (first === undefined) return pass();
    return fail(
      violations.map((v) => render(MESSAGES['P-IMAGE-ALLOWLIST'], { image: v.image })).join(' '),
      componentPath(first.index, 'image'),
    );
  },
};
