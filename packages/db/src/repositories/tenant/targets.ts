import { newId } from '@cloudforge/core';
import type { Prisma } from '../../generated/prisma/client.js';
import type { Client, TargetRow } from '../../types.js';

/** Deployment targets of one organization. `kind` cannot change after creation. */
export function targetsRepository(c: Client, organizationId: string) {
  return {
    create(
      input: Omit<Prisma.DeploymentTargetUncheckedCreateInput, 'id' | 'organizationId'>,
    ): Promise<TargetRow> {
      return c.deploymentTarget.create({ data: { id: newId(), organizationId, ...input } });
    },
    get(id: string): Promise<TargetRow | null> {
      return c.deploymentTarget.findUnique({ where: { organizationId_id: { organizationId, id } } });
    },
    getByName(name: string): Promise<TargetRow | null> {
      return c.deploymentTarget.findUnique({ where: { organizationId_name: { organizationId, name } } });
    },
    list(): Promise<TargetRow[]> {
      return c.deploymentTarget.findMany({ where: { organizationId }, orderBy: { name: 'asc' } });
    },
    async update(
      id: string,
      data: Omit<Prisma.DeploymentTargetUncheckedUpdateManyInput, 'id' | 'organizationId' | 'kind'>,
    ): Promise<TargetRow | null> {
      const rows = await c.deploymentTarget.updateManyAndReturn({ where: { organizationId, id }, data });
      return rows[0] ?? null;
    },
    /**
     * One conditional UPDATE: applies `data` only while `config_version` equals `expectedConfigVersion`.
     * Returns null when the target is missing or the version moved on (the caller reports a conflict).
     */
    async updateIfVersion(
      id: string,
      expectedConfigVersion: number,
      data: Omit<Prisma.DeploymentTargetUncheckedUpdateManyInput, 'id' | 'organizationId' | 'kind'>,
    ): Promise<TargetRow | null> {
      const rows = await c.deploymentTarget.updateManyAndReturn({
        where: { organizationId, id, configVersion: expectedConfigVersion },
        data,
      });
      return rows[0] ?? null;
    },
  };
}

export type TargetsRepository = ReturnType<typeof targetsRepository>;
