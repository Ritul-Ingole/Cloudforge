import type { Role } from '@cloudforge/contracts';
import type { Client, MembershipRow } from '../../types.js';

/** Memberships of one organization. */
export function membershipsRepository(c: Client, organizationId: string) {
  return {
    get(userId: string): Promise<MembershipRow | null> {
      return c.membership.findUnique({ where: { organizationId_userId: { organizationId, userId } } });
    },
    listByOrg(): Promise<MembershipRow[]> {
      return c.membership.findMany({
        where: { organizationId },
        orderBy: [{ createdAt: 'asc' }, { userId: 'asc' }],
      });
    },
    create(input: { userId: string; role: Role }): Promise<MembershipRow> {
      return c.membership.create({ data: { organizationId, ...input } });
    },
    async updateRole(userId: string, role: Role): Promise<MembershipRow | null> {
      const rows = await c.membership.updateManyAndReturn({
        where: { organizationId, userId },
        data: { role },
      });
      return rows[0] ?? null;
    },
    async remove(userId: string): Promise<boolean> {
      const result = await c.membership.deleteMany({ where: { organizationId, userId } });
      return result.count === 1;
    },
  };
}

export type MembershipsRepository = ReturnType<typeof membershipsRepository>;
