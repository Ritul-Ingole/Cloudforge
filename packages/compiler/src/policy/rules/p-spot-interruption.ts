import { MESSAGES } from '../messages.js';
import { NOT_AWS, fail, pass, skip } from '../rule-helpers.js';
import type { SpecRule } from '../types.js';

export const pSpotInterruption: SpecRule = {
  id: 'P-SPOT-INTERRUPTION',
  severity: 'warn',
  evaluate({ target, candidate }) {
    if (target.kind !== 'aws') return skip(NOT_AWS);
    return candidate.aws?.capacityProvider === 'FARGATE_SPOT'
      ? fail(MESSAGES['P-SPOT-INTERRUPTION'])
      : pass();
  },
};
