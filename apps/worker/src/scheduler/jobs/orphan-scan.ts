import { appendAudit, lookupOwners } from '@cloudforge/db';
import type { OwnerRef, OwnerState } from '@cloudforge/db';
import { AdapterError } from '@cloudforge/provisioner';
import type { AdapterContext, ObservedResource, ProvisionerTarget } from '@cloudforge/provisioner';
import { foreignChanges } from '../../handlers/destroy.js';
import type { ScheduledJob } from '../runner.js';

/**
 * The `cf_orphans{target}` gauge (OBSERVABILITY section 3): orphans found by the last scan that are still there,
 * in resources. In memory until the metrics package (CF-077).
 */
export const orphanGauge: Record<string, number> = {};

/** A state-file path segment that cannot name a real organization or environment: the scan has no environment. */
const SCAN_ID = '00000000-0000-0000-0000-000000000000';
const ZERO_DELAYS = { buildMs: 0, planMs: 0, applyMsPerResource: 0, healthMs: 0 };

/** The scan uses its own target, so no configured fault of a real target can touch a state file. */
const SCAN_TARGET: ProvisionerTarget = {
  id: SCAN_ID,
  name: 'orphan-scan',
  kind: 'simulated',
  config: { kind: 'simulated', delays: ZERO_DELAYS, faults: [] },
  enabled: true,
  liveEnabled: false,
};

type Group = { organizationId: string; environmentId: string; resources: ObservedResource[] };

const keyOf = (organizationId: string, environmentId: string): string =>
  `${organizationId}\u0000${environmentId}`;

/**
 * Orphan scan for the simulated target (TERRAFORM_EXECUTION section 9): resources whose environment row is
 * missing or `deleted` are removed through the adapter's own destroy, after the same ownership check a destroy
 * makes (`X-DESTROY-OWNERSHIP`). A removal writes the audit row `orphan.removed` (skipped with a warning when the
 * organization row is gone). Resources that fail the ownership check are reported, not removed. `aws` is report
 * only and not scanned here; `local_docker` arrives with CF-065.
 *
 * The adapter's destroy empties the state file's resources and keeps the file (so fault counters survive), as it
 * does for every destroy.
 */
export const orphanScanJob: ScheduledJob = {
  name: 'orphan-scan',
  intervalMs: 600_000,
  async run({ deps, signal, logger }) {
    const adapter = deps.adapters.simulated;
    const ctxFor = (organizationId: string, environmentId: string): AdapterContext => ({
      organizationId,
      environmentId,
      operationId: SCAN_ID,
      attempt: 1,
      signal,
      isCancelRequested: () => false,
      log: () => Promise.resolve(),
      clock: deps.clock,
      dataDir: deps.dataDir,
    });

    /** Present, labelled resources of every environment, grouped by (organization, environment) labels. */
    const discover = async (): Promise<Map<string, Group>> => {
      const found = await adapter.observe(
        { target: SCAN_TARGET, mode: 'discovery' },
        ctxFor(SCAN_ID, SCAN_ID),
      );
      const map = new Map<string, Group>();
      for (const r of found.resources) {
        const organizationId = r.labels['cloudforge.org'];
        const environmentId = r.labels['cloudforge.env'];
        if (!r.present || organizationId === undefined || environmentId === undefined) continue;
        const key = keyOf(organizationId, environmentId);
        const group = map.get(key) ?? { organizationId, environmentId, resources: [] };
        group.resources.push(r);
        map.set(key, group);
      }
      return map;
    };

    const groups = await discover();
    const owners = new Map<string, OwnerState>(
      (
        await lookupOwners(
          deps.db,
          [...groups.values()].map((g): OwnerRef => ({
            organizationId: g.organizationId,
            environmentId: g.environmentId,
          })),
        )
      ).map((o) => [keyOf(o.organizationId, o.environmentId), o]),
    );

    // An orphan: its environment row is missing or `deleted`. A label that names no checkable row is left alone
    // and counted as not removed.
    let left = 0;
    const orphaned: { key: string; group: Group; owner: OwnerState }[] = [];
    for (const [key, group] of groups) {
      const owner = owners.get(key);
      if (owner === undefined) left += group.resources.length;
      else if (owner.environmentStatus === null || owner.environmentStatus === 'deleted') {
        orphaned.push({ key, group, owner });
      }
    }

    for (const { group } of orphaned) {
      const ctx = ctxFor(group.organizationId, group.environmentId);
      try {
        const planned = await adapter.planDestroy(
          { target: SCAN_TARGET, environmentId: group.environmentId, lastAppliedCandidate: null },
          ctx,
        );
        const foreign = foreignChanges(planned.summary, group.environmentId);
        if (foreign.length > 0) {
          logger.warn(
            { environmentId: group.environmentId, resources: foreign.length },
            'orphan-scan: the destroy plan fails the ownership check, the orphans are reported only',
          );
          continue;
        }
        await adapter.destroy({ target: SCAN_TARGET, artifact: null, lastAppliedCandidate: null }, ctx);
      } catch (err) {
        if (!(err instanceof AdapterError)) throw err;
        logger.warn(
          { err, environmentId: group.environmentId },
          'orphan-scan: could not remove the orphans of an environment',
        );
      }
    }

    // What counts is what a second discovery still sees, not what a destroy claimed.
    const after = orphaned.length === 0 ? new Map<string, Group>() : await discover();
    let found = 0;
    let removed = 0;
    for (const { key, group, owner } of orphaned) {
      const remaining = after.get(key)?.resources.length ?? 0;
      found += group.resources.length;
      removed += group.resources.length - Math.min(remaining, group.resources.length);
      left += remaining;
      if (remaining > 0) continue;
      if (owner.organizationExists) {
        await appendAudit(deps.db, {
          organizationId: group.organizationId,
          actor: { type: 'system', id: null },
          action: 'orphan.removed',
          target: { kind: 'environment', id: group.environmentId },
          outcome: 'success',
          metadata: { target: 'simulated', resources: group.resources.length, scan: 'orphan-scan' },
        });
      } else {
        logger.warn(
          { organizationId: group.organizationId, environmentId: group.environmentId },
          'orphan-scan: the organization row is missing, no audit row written',
        );
      }
    }
    orphanGauge['simulated'] = left;
    return { found, removed, left };
  },
};
