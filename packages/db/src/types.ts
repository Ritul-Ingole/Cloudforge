import type { PrismaClient } from './generated/prisma/client.js';

/**
 * The database client type. Only the type is exposed: the generated `PrismaClient` class and the
 * `Prisma` namespace are not re-exported from the package (ADR-0005).
 *
 * @see docs/architecture/adr/ADR-0005-multi-tenancy.md
 */
export type DbClient = PrismaClient;
