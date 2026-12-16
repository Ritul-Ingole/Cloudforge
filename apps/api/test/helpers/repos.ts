import { generateKeyPairSync } from 'node:crypto';
import path from 'node:path';
import { createGithubClient } from '@cloudforge/repo-intel';
import { createFakeGithubServer } from '@cloudforge/test-utils';
import type { FakeGithub } from '@cloudforge/test-utils';
import { createRepoProvider } from '../../src/adapters/repo-provider.js';
import { createHarness, setupOrg } from './people.js';

export const FIXTURES_DIR = path.resolve(import.meta.dirname, '../../../../fixtures/repos');
export const CLIENT_SECRET = 'fake-client-secret-for-tests';
export const WEBHOOK_SECRET = 'fake-webhook-secret-0123456789';

/** A throwaway key for this run; nothing is committed. */
export function throwawayKeyBase64(): string {
  const pem = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  }).privateKey;
  return Buffer.from(pem).toString('base64');
}

/**
 * An API with GitHub enabled whose provider talks to a local fake GitHub server, fixtures from the
 * repository, and an organization with one person per role plus a stranger in another one.
 */
export async function createRepoHarness(tag: string, o: { github?: boolean; fixtures?: boolean } = {}) {
  const github = o.github ?? true;
  const fixtures = o.fixtures ?? true;
  let clockNow: () => Date = () => new Date();
  const fake: FakeGithub = await createFakeGithubServer({ now: () => clockNow() });
  const privateKey = github ? throwawayKeyBase64() : '';

  const h = await createHarness(
    {
      FIXTURE_REPOS_ENABLED: String(fixtures),
      FIXTURE_REPOS_DIR: FIXTURES_DIR,
      ...(github
        ? {
            GITHUB_APP_ENABLED: 'true',
            GITHUB_APP_ID: '123456',
            GITHUB_APP_SLUG: 'cloudforge-test',
            GITHUB_APP_CLIENT_ID: 'Iv1.fakeclientid',
            GITHUB_APP_CLIENT_SECRET: CLIENT_SECRET,
            GITHUB_APP_PRIVATE_KEY_BASE64: privateKey,
            GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
          }
        : {}),
    },
    {
      overrides: (base) => {
        clockNow = () => base.clock.now();
        const client = github
          ? createGithubClient({
              appId: '123456',
              slug: 'cloudforge-test',
              clientId: 'Iv1.fakeclientid',
              clientSecret: CLIENT_SECRET,
              privateKeyPem: Buffer.from(privateKey, 'base64').toString('utf8'),
              baseUrl: fake.url,
              oauthBaseUrl: fake.url,
              timeoutMs: 2000,
              clock: base.clock,
            })
          : null;
        return {
          repoProvider: createRepoProvider({
            db: base.db,
            fixturesDir: FIXTURES_DIR,
            fixturesEnabled: fixtures,
            github: client,
          }),
        };
      },
    },
  );
  const t = await setupOrg(h, tag);
  return {
    h,
    t,
    fake,
    privateKey,
    orgPath: (suffix = '') => `/v1/orgs/${t.org.id}${suffix}`,
    async close() {
      await fake.close();
      await h.close();
    },
  };
}
export type RepoHarness = Awaited<ReturnType<typeof createRepoHarness>>;
