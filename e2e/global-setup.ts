import { apiAs } from './helpers/api.js';
import { API_URL, WEB_URL } from './helpers/env.js';
import { ensureSimTarget } from './helpers/lifecycle.js';

/**
 * The stack is started by scripts/e2e.mjs. This checks that it answers, then prepares the targets the
 * journeys use: "sim" without delays (TEST_STRATEGY capsule), "sim-slow" with visible delays for the journeys
 * that watch a status change, and "sim-faulty" whose health check fails once (E2E-08).
 */
export default async function globalSetup(): Promise<void> {
  for (const url of [`${API_URL}/healthz`, `${WEB_URL}/sign-in`]) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url} answered ${String(res.status)}: start the stack with pnpm test:e2e`);
  }
  const alice = await apiAs('alice');
  const none = { buildMs: 0, planMs: 0, applyMsPerResource: 0, healthMs: 0 };
  await ensureSimTarget(alice, 'sim', { delays: none, faults: [] });
  await ensureSimTarget(alice, 'sim-slow', {
    delays: { buildMs: 0, planMs: 0, applyMsPerResource: 1500, healthMs: 1500 },
    faults: [],
  });
  await ensureSimTarget(alice, 'sim-faulty', {
    delays: none,
    faults: [{ point: 'health', mode: 'fail', times: 1 }],
  });
  await alice.dispose();
}
