import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'prisma/config';

// Prisma CLI configuration (Prisma 7). Runtime code never reads process.env: apps pass the URL
// from loadConfig(). This file is CLI-only, so it loads the root .env itself when needed.
// @see docs/specs/DATA_MODEL.md#9-migrations-seeds-and-test-isolation
const rootEnv = fileURLToPath(new URL('../../.env', import.meta.url));
if (!process.env.DATABASE_URL && existsSync(rootEnv)) process.loadEnvFile(rootEnv);

const url = process.env.DATABASE_URL;

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations', seed: 'tsx prisma/seed.ts' },
  // Commands that do not touch the database (generate) work without a URL.
  ...(url ? { datasource: { url } } : {}),
});
