import { generateKeyPairSync } from 'node:crypto';
import { AppError } from '@cloudforge/core';
import { createGithubClient } from '@cloudforge/repo-intel';
import { createFakeGithubServer } from '@cloudforge/test-utils';
import type { FakeGithub } from '@cloudforge/test-utils';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createGithubSignIn } from '../src/deps.js';

// Generated per run; no key material is committed.
const privateKeyPem = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
}).privateKey;

let fake: FakeGithub;

const github = {
  enabled: true as const,
  appId: '123456',
  slug: 'cloudforge-test',
  clientId: 'Iv1.fakeclientid',
  clientSecret: 'fake-client-secret-for-tests',
  privateKeyPem,
  webhookSecret: 'fake-webhook-secret-0123456789',
};

function port() {
  const client = createGithubClient({
    ...github,
    baseUrl: fake.url,
    oauthBaseUrl: fake.url,
    timeoutMs: 1000,
  });
  return createGithubSignIn(github, client);
}

beforeAll(async () => {
  fake = await createFakeGithubServer();
});
afterAll(async () => {
  await fake.close();
});
beforeEach(() => {
  fake.clearRoutes();
  fake.state.oauthCodes = {
    'code-ok': { id: 9, login: 'octo', name: 'Octo', avatar_url: null, email: 'octo@example.test' },
  };
});

describe('createGithubSignIn', () => {
  it('returns the identity from the GitHub App client', async () => {
    expect(await port().exchangeUserCode('code-ok')).toEqual({
      githubUserId: 9,
      login: 'octo',
      email: 'octo@example.test',
      name: 'Octo',
      avatarUrl: null,
    });
  });

  it('keeps authorizeUrl from the existing OAuth port', () => {
    const url = new URL(port().authorizeUrl({ state: 's1', redirectUri: 'http://localhost:4000/cb' }));
    expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(url.searchParams.get('state')).toBe('s1');
  });

  it.each([
    {
      name: '403 with x-ratelimit-remaining 0',
      status: 403,
      headers: { 'x-ratelimit-remaining': '0' },
      code: 'GITHUB_RATE_LIMITED',
    },
    { name: '429', status: 429, headers: {}, code: 'GITHUB_RATE_LIMITED' },
    { name: '500', status: 500, headers: {}, code: 'GITHUB_UNAVAILABLE' },
    { name: '404', status: 404, headers: {}, code: 'GITHUB_UNAVAILABLE' },
  ])('maps $name to AppError $code with a fixed message and no cause', async ({ status, headers, code }) => {
    fake.route('GET', '/user', { status, headers, json: { message: 'body text gho_fake_9' } });
    const error = await port()
      .exchangeUserCode('code-ok')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ code });
    expect((error as AppError).cause).toBeUndefined();
    expect(JSON.stringify(error) + (error as Error).message).not.toMatch(/gho_fake|body text/);
  });

  it('maps a rejected code to GITHUB_UNAVAILABLE', async () => {
    await expect(port().exchangeUserCode('wrong')).rejects.toMatchObject({ code: 'GITHUB_UNAVAILABLE' });
  });

  it('maps a non-GitHub failure to GITHUB_UNAVAILABLE', async () => {
    const sign = createGithubSignIn(github, {
      exchangeUserCode: () => Promise.reject(new Error('socket hang up with a secret')),
    } as never);
    const error = await sign.exchangeUserCode('x').catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'GITHUB_UNAVAILABLE', message: 'GitHub is unavailable.' });
  });
});
