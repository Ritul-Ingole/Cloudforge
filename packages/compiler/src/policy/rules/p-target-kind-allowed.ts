import { MESSAGES, render } from '../messages.js';
import { fail, pass } from '../rule-helpers.js';
import type { SpecRule } from '../types.js';

export const pTargetKindAllowed: SpecRule = {
  id: 'P-TARGET-KIND-ALLOWED',
  severity: 'deny',
  evaluate({ target, orgPolicy }) {
    if (orgPolicy.allowedTargetKinds.includes(target.kind)) return pass();
    return fail(render(MESSAGES['P-TARGET-KIND-ALLOWED'], { kind: target.kind }), '/spec/target');
  },
};
