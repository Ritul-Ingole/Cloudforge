import { AppError, newId } from '@cloudforge/core';
import type { Prisma } from '../../generated/prisma/client.js';
import type { Client, ResourceRow } from '../../types.js';

/** One observed resource to store. */
export type ObservedResourceInput = {
  address: string;
  resourceType: string;
  component: string | null;
  providerId: string | null;
  attributes: Record<string, string | number | boolean | null>;
};

/** Observed resources of one organization. Read side by CF-042; `syncObserved` by CF-052. */
export function resourcesRepository(c: Client, organizationId: string) {
  return {
    listByEnvironment(environmentId: string): Promise<ResourceRow[]> {
      return c.resource.findMany({ where: { organizationId, environmentId }, orderBy: { address: 'asc' } });
    },
    /** Sets every resource of the environment that is not `absent` to `absent`. Returns the row count. */
    async markAllAbsent(environmentId: string, observedAt: Date): Promise<number> {
      const result = await c.resource.updateMany({
        where: { organizationId, environmentId, status: { not: 'absent' } },
        data: { status: 'absent', lastObservedAt: observedAt },
      });
      return result.count;
    },
    /**
     * Stores what the last observation found: each given resource is upserted by `(environmentId, address)`
     * with status `present`, and every other resource of the environment that is still `present` becomes
     * `absent`. Calling it again with the same input changes nothing but the observation time.
     */
    async syncObserved(
      environmentId: string,
      resources: ObservedResourceInput[],
      observedAt: Date,
    ): Promise<{ present: number; absent: number }> {
      // The unique key has no organization column, so check the environment belongs to this one.
      if ((await c.environment.count({ where: { organizationId, id: environmentId } })) !== 1) {
        throw new AppError('NOT_FOUND', 'Environment not found.');
      }
      for (const r of resources) {
        const data = {
          resourceType: r.resourceType,
          component: r.component,
          providerId: r.providerId,
          status: 'present' as const,
          attributes: r.attributes as Prisma.InputJsonValue,
          lastObservedAt: observedAt,
        };
        await c.resource.upsert({
          where: { environmentId_address: { environmentId, address: r.address } },
          create: { id: newId(), organizationId, environmentId, address: r.address, ...data },
          update: data,
        });
      }
      const gone = await c.resource.updateMany({
        where: {
          organizationId,
          environmentId,
          status: 'present',
          address: { notIn: resources.map((r) => r.address) },
        },
        data: { status: 'absent', lastObservedAt: observedAt },
      });
      return { present: resources.length, absent: gone.count };
    },
  };
}

export type ResourcesRepository = ReturnType<typeof resourcesRepository>;
