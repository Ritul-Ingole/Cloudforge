import { newId } from '@cloudforge/core';
import type { Prisma } from '../../generated/prisma/client.js';
import type { Client, UserRow } from '../../types.js';

/** Users are global: they belong to organizations only through memberships. */
export function usersRepository(c: Client) {
  return {
    create(input: Omit<Prisma.UserUncheckedCreateInput, 'id'>): Promise<UserRow> {
      return c.user.create({ data: { id: newId(), ...input } });
    },
    findById(id: string): Promise<UserRow | null> {
      return c.user.findUnique({ where: { id } });
    },
    findByEmail(email: string): Promise<UserRow | null> {
      return c.user.findUnique({ where: { email } });
    },
    /** Case-insensitive email match. Several rows can match (emails are unique per exact case); the oldest wins. */
    async findByEmailInsensitive(email: string): Promise<UserRow | null> {
      const rows = await c.user.findMany({
        where: { email: { equals: email, mode: 'insensitive' } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 1,
      });
      return rows[0] ?? null;
    },
    findByGithubUserId(githubUserId: bigint): Promise<UserRow | null> {
      return c.user.findUnique({ where: { githubUserId } });
    },
    async update(id: string, data: Omit<Prisma.UserUncheckedUpdateManyInput, 'id'>): Promise<UserRow | null> {
      const rows = await c.user.updateManyAndReturn({ where: { id }, data });
      return rows[0] ?? null;
    },
  };
}

export type UsersRepository = ReturnType<typeof usersRepository>;
