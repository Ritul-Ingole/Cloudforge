/** Where the e2e stack listens (scripts/e2e.mjs). */
export const WEB_URL = process.env.E2E_WEB_URL ?? 'http://localhost:3100';
export const API_URL = process.env.E2E_API_URL ?? 'http://localhost:4100';

/** Synthetic seed users (packages/db/prisma/seed.ts). */
export const USERS = {
  alice: 'alice@acme.test',
  bob: 'bob@acme.test',
  carol: 'carol@acme.test',
  dave: 'dave@acme.test',
  eve: 'eve@globex.test',
} as const;
export type UserName = keyof typeof USERS;
