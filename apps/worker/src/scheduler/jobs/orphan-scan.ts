import { appendAudit, lookupOwners } from '@cloudforge/db';
import type { OwnerRef, OwnerState } from '@cloudforge/db';
import { AdapterError } from '@cloudforge/provisioner';
import type { AdapterContext, ObservedResource, ProvisionerTarget } from '@cloudforge/provisioner';
import type { Logger } from '@cloudforge/core';
import { foreignChanges } from '../../handlers/destroy.js';
import type { WorkerDeps } from '../../deps.js';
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

/** The local_docker scan target: the adapter ignores everything in a discovery but the kind. */
const LOCAL_SCAN_TARGET: ProvisionerTarget = {
  id: SCAN_ID,
  name: 'orphan-scan',
  kind: 'local_docker',
  config: { kind: 'local_docker', maxConcurrentApplies: 1 },
  enabled: true,
  liveEnabled: false,
};

/** A local orphan is removed only after a second sighting this long after the first (TERRAFORM_EXECUTION section 9). */
export const LOCAL_ORPHAN_GRACE_MS = 600_000;

/**
 * First sighting of each local orphan group, by key. Held in worker memory, so a restart starts the count again.
 * A group seen once is only counted; it is removed by a later scan that still sees it.
 */
export const localFirstSeen = new Map<string, number>();

type Group = { organizationId: string; environmentId: string; resources: ObservedResource[] };

const keyOf = (organizationId: string, environmentId: string): string =>
  `${organizationId}\u0000${environmentId}`;

/**
 * The local_docker branch of the orphan scan. A container or network whose `cloudforge.org` label names an
 * organization of THIS database, and whose environment row is missing or `deleted`, is an orphan. The first sighting
 * is recorded; the removal waits for a later scan at least ten minutes after it. A label naming no organization of
 * this database (another CloudForge stack can share the daemon) is reported only.
 */
export async function scanLocalDocker(
  deps: WorkerDeps,
  signal: AbortSignal,
  logger: Logger,
): Promise<{ found: number; removed: number; left: number }> {
  const none = { found: 0, removed: 0, left: 0 };
  const adapter = deps.adapters.local_docker;
  if (adapter.removeLeftovers === undefined) return none;
  const ctx: AdapterContext = {
    organizationId: SCAN_ID,
    environmentId: SCAN_ID,
    operationId: SCAN_ID,
    attempt: 1,
    signal,
    isCancelRequested: () => false,
    log: () => Promise.resolve(),
    clock: deps.clock,
    dataDir: deps.dataDir,
  };
  let found: ObservedResource[];
  try {
    found = (await adapter.observe({ target: LOCAL_SCAN_TARGET, mode: 'discovery' }, ctx)).resources;
  } catch (err) {
    // Docker or Terraform is not available: nothing to scan, and the availability log says why.
    logger.debug({ err }, 'orphan-scan: local_docker is not scanned');
    return none;
  }
  const groups = new Map<string, Group>();
  for (const r of found) {
    const organizationId = r.labels['cloudforge.org'];
    const environmentId = r.labels['cloudforge.env'];
    if (!r.present || organizationId === undefined || environmentId === undefined) continue;
    const key = keyOf(organizationId, environmentId);
    const group = groups.get(key) ?? { organizationId, environmentId, resources: [] };
    group.resources.push(r);
    groups.set(key, group);
  }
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

  const now = deps.clock.now().getTime();
  let removed = 0;
  let left = 0;
  let total = 0;
  for (const [key, group] of groups) {
    const owner = owners.get(key);
    const orphan =
      owner !== undefined && (owner.environmentStatus === null || owner.environmentStatus === 'deleted');
    if (!orphan) {
      localFirstSeen.delete(key);
      continue;
    }
    total += group.resources.length;
    if (!owner.organizationExists) {
      left += group.resources.length;
      logger.warn(
        { organizationId: group.organizationId, environmentId: group.environmentId },
        'orphan-scan: a local_docker object names no organization of this database; reported only',
      );
      continue;
    }
    const first = localFirstSeen.get(key);
    if (first === undefined) {
      localFirstSeen.set(key, now);
      left += group.resources.length;
      continue;
    }
    if (now - first < LOCAL_ORPHAN_GRACE_MS) {
      left += group.resources.length;
      continue;
    }
    try {
      const result = await adapter.removeLeftovers(
        { organizationId: group.organizationId, environmentId: group.environmentId },
        {
          ...ctx,
          organizationId: group.organizationId,
          environmentId: group.environmentId,
        },
      );
      removed += result.removed;
      localFirstSeen.delete(key);
      await appendAudit(deps.db, {
        organizationId: group.organizationId,
        actor: { type: 'system', id: null },
        action: 'orphan.removed',
        target: { kind: 'environment', id: group.environmentId },
        outcome: 'success',
        metadata: { target: 'local_docker', resources: result.removed, scan: 'orphan-scan' },
      });
    } catch (err) {
      if (!(err instanceof AdapterError)) throw err;
      left += group.resources.length;
      logger.warn(
        { err, environmentId: group.environmentId },
        'orphan-scan: could not remove a local orphan',
      );
    }
  }
  orphanGauge['local_docker'] = left;
  return { found: total, removed, left };
}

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
    const local = await scanLocalDocker(deps, signal, logger);
    return { found: found + local.found, removed: removed + local.removed, left: left + local.left };
  },
};
