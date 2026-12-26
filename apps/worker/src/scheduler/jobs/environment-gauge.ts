import { ENVIRONMENT_STATUSES, TARGET_KINDS } from '@cloudforge/contracts';
import type { ScheduledJob } from '../runner.js';

type Row = { status: string; kind: string; n: number };

/**
 * `cf_environments{status,target}`: environments by status and target kind, from one grouped count. It runs on the
 * scheduler leader only, every 60 s. Every status and kind pair is reported each time (0 when none), so a series
 * never keeps an old value after the last environment leaves a status. Deleted environments are not counted.
 *
 * @see docs/operations/OBSERVABILITY.md#2-metrics
 */
export const environmentGaugeJob: ScheduledJob = {
  name: 'environment-gauge',
  intervalMs: 60_000,
  runOnStart: true,
  async run({ deps }) {
    const rows = await deps.db.raw.query<Row>(
      `SELECT e.status::text AS status, t.kind::text AS kind, count(*)::int AS n
         FROM environments e
         JOIN deployment_targets t ON t.organization_id = e.organization_id AND t.id = e.target_id
        WHERE e.status <> 'deleted'
        GROUP BY e.status, t.kind`,
      [],
    );
    const counts = new Map(rows.map((r) => [`${r.status}/${r.kind}`, r.n]));
    let total = 0;
    for (const status of ENVIRONMENT_STATUSES) {
      if (status === 'deleted') continue;
      for (const target of TARGET_KINDS) {
        const n = counts.get(`${status}/${target}`) ?? 0;
        total += n;
        deps.telemetry.record('cf_environments', n, { status, target });
      }
    }
    return { environments: total };
  },
};
