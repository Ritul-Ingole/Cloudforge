import type { Role } from '@cloudforge/contracts';
import { newId } from '@cloudforge/core';
import type { DbClient } from '@cloudforge/db';

/**
 * Data factories. Each one inserts a valid row and returns the identifiers tests need. Later tasks
 * add factories for the tables they introduce.
 */
export const factories = {
  async user(
    db: DbClient,
    o: Partial<{ email: string; displayName: string; isDevUser: boolean }> = {},
  ): Promise<{ id: string }> {
    const id = newId();
    await db.user.create({
      data: {
        id,
        email: o.email ?? `user-${id}@test.local`,
        displayName: o.displayName ?? 'Test User',
        isDevUser: o.isDevUser ?? false,
      },
    });
    return { id };
  },

  async organization(
    db: DbClient,
    o: Partial<{ slug: string; name: string }> = {},
  ): Promise<{ id: string; slug: string }> {
    const id = newId();
    // The slug check is ^[a-z][a-z0-9-]{1,38}[a-z0-9]$; the tail of a UUID is lowercase hex.
    const slug = o.slug ?? `org-${id.slice(-12)}`;
    await db.organization.create({ data: { id, slug, name: o.name ?? 'Test Organization' } });
    return { id, slug };
  },

  async membership(db: DbClient, o: { organizationId: string; userId: string; role: Role }): Promise<void> {
    await db.membership.create({
      data: { organizationId: o.organizationId, userId: o.userId, role: o.role },
    });
  },
};
