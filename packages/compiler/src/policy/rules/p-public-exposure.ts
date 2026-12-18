import { MESSAGES, list, render } from '../messages.js';
import { componentPath, fail, pass } from '../rule-helpers.js';
import type { SpecRule } from '../types.js';

export const pPublicExposure: SpecRule = {
  id: 'P-PUBLIC-EXPOSURE',
  severity: 'warn',
  evaluate({ spec }) {
    const first = spec.components.findIndex((c) => c.expose === 'public');
    if (first < 0) return pass();
    const names = list(spec.components.filter((c) => c.expose === 'public').map((c) => c.name));
    return fail(render(MESSAGES['P-PUBLIC-EXPOSURE'], { names }), componentPath(first, 'expose'));
  },
};
