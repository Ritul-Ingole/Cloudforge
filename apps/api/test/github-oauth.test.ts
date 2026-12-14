import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGithubOAuth } from '../src/modules/auth/github-oauth.js';

const TOKEN = 'gho_FAKE_ACCESS_TOKEN_for_tests_only';
const SECRET = 'fake-client-secret-for-tests';
const CODE = 'fake-authorization-code';

type Call = { url: string; init: RequestInit };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** A fake `fetch` routed by URL. Records every call. */
function fakeFetch(routes: Record<string, () => Response | Promise<Response>>) {
  const calls: Call[] = [];
  const impl = (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    const handler = routes[url];
    if (handler === undefined) return Promise.reject(new Error(`unexpected URL ${url}`));
    return Promise.resolve(handler());
  };
  return { impl: impl, calls };
}

const TOKEN_URL = 'https://github.com/login/oauth/access_token';
const USER_URL = 'https://api.github.com/user';
const EMAILS_URL = 'https://api.github.com/user/emails';
const profile = {
  id: 4242,
  login: 'octo',
  name: 'Octo Cat',
  avatar_url: 'https://avatars.githubusercontent.com/u/4242',
  email: 'public@octo.test',
};

function port(routes: Parameters<typeof fakeFetch>[0], timeoutMs?: number) {
  const f = fakeFetch(routes);
  return {
    f,
    oauth: createGithubOAuth({
      clientId: 'client-id',
      clientSecret: SECRET,
      fetchImpl: f.impl,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    }),
  };
}

beforeEach(() => {
  // Any accidental real network call must fail the test.
  vi.stubGlobal('fetch', () => {
    throw new Error('real network access is not allowed in tests');
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('createGithubOAuth', () => {
  it('builds the authorize URL from the fixed GitHub URL', () => {
    const { oauth } = port({});
    const url = new URL(
      oauth.authorizeUrl({ state: 'st', redirectUri: 'http://localhost:4000/v1/auth/github/callback' }),
    );
    expect(`${url.origin}${url.pathname}`).toBe('https://github.com/login/oauth/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'client-id',
      redirect_uri: 'http://localhost:4000/v1/auth/github/callback',
      state: 'st',
    });
  });

  it('exchanges the code and returns the identity with only the primary verified email', async () => {
    const { oauth, f } = port({
      [TOKEN_URL]: () => jsonResponse({ access_token: TOKEN, token_type: 'bearer' }),
      [USER_URL]: () => jsonResponse(profile),
      [EMAILS_URL]: () =>
        jsonResponse([
          { email: 'secondary@octo.test', primary: false, verified: true },
          { email: 'unverified@octo.test', primary: false, verified: false },
          { email: 'primary@octo.test', primary: true, verified: true },
        ]),
    });
    await expect(oauth.exchangeUserCode(CODE)).resolves.toEqual({
      githubUserId: 4242,
      login: 'octo',
      email: 'primary@octo.test',
      name: 'Octo Cat',
      avatarUrl: 'https://avatars.githubusercontent.com/u/4242',
    });
    expect(f.calls.map((c) => `${c.init.method ?? 'GET'} ${c.url}`)).toEqual([
      `POST ${TOKEN_URL}`,
      `GET ${USER_URL}`,
      `GET ${EMAILS_URL}`,
    ]);
    expect(JSON.parse(f.calls[0]?.init.body as string)).toEqual({
      client_id: 'client-id',
      client_secret: SECRET,
      code: CODE,
    });
    const userHeaders = f.calls[1]?.init.headers as Record<string, string>;
    expect(userHeaders.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(f.calls.every((c) => c.init.redirect === 'error' && c.init.signal instanceof AbortSignal)).toBe(
      true,
    );
  });

  it('returns a null email when the primary address is unverified or missing', async () => {
    const { oauth } = port({
      [TOKEN_URL]: () => jsonResponse({ access_token: TOKEN }),
      [USER_URL]: () => jsonResponse(profile),
      [EMAILS_URL]: () => jsonResponse([{ email: 'primary@octo.test', primary: true, verified: false }]),
    });
    expect((await oauth.exchangeUserCode(CODE)).email).toBeNull();
  });

  it('returns a null email when the email lookup fails, and still signs in', async () => {
    const { oauth } = port({
      [TOKEN_URL]: () => jsonResponse({ access_token: TOKEN }),
      [USER_URL]: () => jsonResponse(profile),
      [EMAILS_URL]: () => jsonResponse({ message: 'forbidden' }, 403),
    });
    expect((await oauth.exchangeUserCode(CODE)).email).toBeNull();
  });

  const failures: [string, Parameters<typeof fakeFetch>[0]][] = [
    [
      'an error JSON from the token endpoint',
      { [TOKEN_URL]: () => jsonResponse({ error: 'bad_verification_code' }) },
    ],
    ['HTTP 500 from the token endpoint', { [TOKEN_URL]: () => jsonResponse({}, 500) }],
    [
      'HTTP 500 from the user endpoint',
      { [TOKEN_URL]: () => jsonResponse({ access_token: TOKEN }), [USER_URL]: () => jsonResponse({}, 500) },
    ],
    [
      'a user profile with the wrong shape',
      {
        [TOKEN_URL]: () => jsonResponse({ access_token: TOKEN }),
        [USER_URL]: () => jsonResponse({ id: 'x' }),
      },
    ],
    ['a body that is not JSON', { [TOKEN_URL]: () => new Response('<html>', { status: 200 }) }],
    [
      'a network error',
      {
        [TOKEN_URL]: () => Promise.reject(new Error(`boom ${TOKEN} ${SECRET} ${CODE}`)),
      },
    ],
  ];
  it.each(failures)('fails with GITHUB_UNAVAILABLE on %s, without leaking secrets', async (_name, routes) => {
    const { oauth } = port(routes);
    const error: unknown = await oauth.exchangeUserCode(CODE).then(
      () => null,
      (err: unknown) => err,
    );
    expect(error).toMatchObject({ code: 'GITHUB_UNAVAILABLE' });
    const text = JSON.stringify(error, Object.getOwnPropertyNames(error)) + String((error as Error).stack);
    for (const secret of [TOKEN, SECRET, CODE]) expect(text).not.toContain(secret);
  });

  it('fails with GITHUB_UNAVAILABLE when the request exceeds the timeout', async () => {
    const hanging = (_input: string | URL | Request, init: RequestInit = {}): Promise<Response> =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    const oauth = createGithubOAuth({
      clientId: 'c',
      clientSecret: SECRET,
      fetchImpl: hanging,
      timeoutMs: 20,
    });
    await expect(oauth.exchangeUserCode(CODE)).rejects.toMatchObject({ code: 'GITHUB_UNAVAILABLE' });
  });

  it('never calls the global fetch when a fetchImpl is given', async () => {
    const { oauth } = port({ [TOKEN_URL]: () => jsonResponse({ error: 'x' }) });
    await expect(oauth.exchangeUserCode(CODE)).rejects.toMatchObject({ code: 'GITHUB_UNAVAILABLE' });
  });
});
