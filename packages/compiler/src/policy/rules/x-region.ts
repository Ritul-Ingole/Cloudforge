import { fail, pass, skip } from '../rule-helpers.js';
import type { ExecutionRule } from '../execution-rules.js';

export const xRegion: ExecutionRule = {
  id: 'X-REGION',
  evaluate({ kind, targetConfig, specRegion }) {
    if (kind !== 'aws' || targetConfig.kind !== 'aws') return skip('the target is not aws.');
    if (specRegion === null || specRegion === targetConfig.region) return pass();
    return fail(`The provider region ${targetConfig.region} differs from the spec region ${specRegion}.`);
  },
};
