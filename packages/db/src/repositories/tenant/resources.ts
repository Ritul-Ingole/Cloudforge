import type { Client, ResourceRow } from '../../types.js';

/** Observed resources of one organization (read side). Created by CF-042. */
export function resourcesRepository(c: Client, organizationId: string) {
  return {
    listByEnvironment(environmentId: string): Promise<ResourceRow[]> {
      return c.resource.findMany({ where: { organizationId, environmentId }, orderBy: { address: 'asc' } });
    },
  };
}

export type ResourcesRepository = ReturnType<typeof resourcesRepository>;
