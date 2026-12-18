import type { Client, ComponentOverridesRow } from '../../types.js';

/** Component overrides of one organization (read side). Created by CF-042. */
export function componentOverridesRepository(c: Client, organizationId: string) {
  return {
    getByProject(projectId: string): Promise<ComponentOverridesRow | null> {
      return c.componentOverrides.findFirst({ where: { organizationId, projectId } });
    },
  };
}

export type ComponentOverridesRepository = ReturnType<typeof componentOverridesRepository>;
