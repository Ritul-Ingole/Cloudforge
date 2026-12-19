import { fail, pass } from '../rule-helpers.js';
import type { ExecutionRule } from '../execution-rules.js';
import { nameList } from './x-helpers.js';

const ALLOWED_PROVIDERS = { local_docker: ['docker'], aws: ['aws'], simulated: [] } as const;

export const xNoDataOrForeignProviders: ExecutionRule = {
  id: 'X-NO-DATA-OR-FOREIGN-PROVIDERS',
  evaluate({ kind, summary, providerConfigKeys }) {
    const data = summary.changes.filter((c) => /(^|\.)data\./.test(c.address)).map((c) => c.address);
    if (data.length > 0) return fail(`Data sources are not allowed: ${nameList(data)}.`);
    const allowed: readonly string[] = ALLOWED_PROVIDERS[kind];
    const foreign = providerConfigKeys.filter((p) => !allowed.includes(p));
    if (foreign.length > 0) return fail(`Providers are not allowed for this target: ${nameList(foreign)}.`);
    return pass();
  },
};
