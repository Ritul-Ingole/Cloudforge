import { newId } from '@cloudforge/core';
import type { Role } from '@cloudforge/contracts';
import type { Client, OrganizationRow } from '../../types.js';

/** Organization lookups that happen before a tenant is known (create, list a user's organizations). */
export function organizationsRepository(c: Client) {
  return {
    create(input: { slug: string; name: string }): Promise<OrganizationRow> {
      return c.organization.create({ data: { id: newId(), ...input } });
    },
    findById(id: string): Promise<OrganizationRow | null> {
      return c.organization.findUnique({ where: { id } });
    },
    findBySlug(slug: string): Promise<OrganizationRow | null> {
      return c.organization.findUnique({ where: { slug } });
    },
    /** The organizations a user belongs to, with the user's role, ordered by slug. */
    async listByMember(userId: string): Promise<{ organization: OrganizationRow; role: Role }[]> {
      const rows = await c.membership.findMany({
        where: { userId },
        include: { organization: true },
        orderBy: { organization: { slug: 'asc' } },
      });
      return rows.map((row) => ({ organization: row.organization, role: row.role }));
    },
  };
}

export type OrganizationsRepository = ReturnType<typeof organizationsRepository>;
