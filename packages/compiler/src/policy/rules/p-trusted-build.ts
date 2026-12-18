import { MESSAGES } from '../messages.js';
import { componentPath, fail, pass, skip } from '../rule-helpers.js';
import type { SpecRule } from '../types.js';

export const pTrustedBuild: SpecRule = {
  id: 'P-TRUSTED-BUILD',
  severity: 'deny',
  evaluate({ spec, repositoryTrustedForBuild }) {
    const first = spec.components.findIndex((c) => c.build !== null);
    if (first < 0) return skip('no component has a build.');
    return repositoryTrustedForBuild
      ? pass()
      : fail(MESSAGES['P-TRUSTED-BUILD'], componentPath(first, 'build'));
  },
};
