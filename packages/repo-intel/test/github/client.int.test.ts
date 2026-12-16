import { generateKeyPairSync } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GithubError,
  createGithubClient,
  decodeCursor,
  encodeCursor,
  isAllowedRedirect,
  type GitHubClient,
} from '../../src/index.js';
import { buildTar, createFakeClock, createFakeGithubServer, type FakeGithub } from '../helpers/test-utils.js';
import { useTempDirs } from '../sources/helpers.js';

const START = '2027-03-01T10:00:00.000Z';
const HOUR = 60 * 60 * 1000;
const SHA = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);
const CLIENT_SECRET = 'fake-client-secret-for-tests';

// The key is generated for this run only; no key material is committed.
const privateKeyPem = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
}).privateKey;

const clock = createFakeClock(START);
let fake: FakeGithub;
let logs: string[];
let client: GitHubClient;
const tempDir = useTempDirs();

function make(overrides: Partial<Parameters<typeof createGithubClient>[0]> = {}): GitHubClient {
  return createGithubClient({
    appId: '123456',
    slug: 'cloudforge-test',
    clientId: 'Iv1.fakeclientid',
    clientSecret: CLIENT_SECRET,
    privateKeyPem,
    baseUrl: fake.url,
    oauthBaseUrl: fake.url,
    timeoutMs: 2000,
    clock,
    logger: { warn: (obj, msg) => logs.push(`${msg} ${JSON.stringify(obj)}`) },
    ...overrides,
  });
}

beforeAll(async () => {
  fake = await createFakeGithubServer({ now: () => clock.now() });
});
afterAll(async () => {
  await fake.close();
});
beforeEach(() => {
  clock.set(START);
  fake.requests.length = 0;
  fake.clearRoutes();
  fake.state.tokensIssued = 0;
  fake.state.tokenTtlMs = HOUR;
  fake.state.repositories = [1, 2, 3, 4, 5].map((id) => ({
    id,
    full_name: `octo-org/repo-${String(id)}`,
    private: id % 2 === 0,
    default_branch: 'main',
    archived: false,
  }));
  fake.state.branches = {
    'octo-org/repo-1': ['main', 'dev', 'feature-a'].map((name, i) => ({ name, sha: String(i).repeat(40) })),
  };
  fake.state.pulls = {
    'octo-org/repo-1': [
      { number: 7, title: 'Add a thing', headSha: SHA, headRef: 'thing' },
      { number: 9, title: 'Fix a bug', headSha: SHA2, headRef: 'bug' },
    ],
  };
  fake.state.tarballs = {};
  fake.state.oauthCodes = {
    'code-ok': {
      id: 77,
      login: 'octo',
      name: 'Octo Cat',
      avatar_url: 'https://example.test/a.png',
      email: 'octo@example.test',
    },
  };
  logs = [];
  client = make();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const tokenRequests = (): number => fake.requests.filter((r) => r.path.endsWith('/access_tokens')).length;

describe('installation tokens', () => {
  it('are cached: the second call makes no token request', async () => {
    await client.listInstallationRepositories(11, { limit: 10 });
    await client.listInstallationRepositories(11, { limit: 10 });
    await client.getRepository(11, '1');
    expect(tokenRequests()).toBe(1);
    expect(fake.state.tokensIssued).toBe(1);
  });

  it('are refreshed five minutes before expiry by the injected clock', async () => {
    await client.getRepository(11, '1');
    clock.advance(HOUR - 5 * 60 * 1000 - 1000); // 1 second before the refresh point
    await client.getRepository(11, '1');
    expect(tokenRequests()).toBe(1);

    clock.advance(2000); // past the refresh point, still before the real expiry
    await client.getRepository(11, '1');
    expect(tokenRequests()).toBe(2);

    const used = fake.requests
      .filter((r) => r.path === '/repositories/1')
      .map((r) => r.headers.authorization);
    expect(used[0]).not.toBe(used[2]);
  });

  it('are kept per installation id', async () => {
    await client.getRepository(11, '1');
    await client.getRepository(12, '1');
    await client.getRepository(11, '1');
    expect(tokenRequests()).toBe(2);
    const paths = fake.requests.filter((r) => r.path.endsWith('/access_tokens')).map((r) => r.path);
    expect(paths).toEqual(['/app/installations/11/access_tokens', '/app/installations/12/access_tokens']);
  });

  it('are shared by concurrent callers', async () => {
    await Promise.all([1, 2, 3, 4].map(() => client.getRepository(11, '1')));
    expect(tokenRequests()).toBe(1);
  });

  it('use a signed app JWT to mint, and the minted token for API calls', async () => {
    await client.getRepository(11, '1');
    const mint = fake.requests.find((r) => r.path.endsWith('/access_tokens'));
    expect(mint?.headers.authorization ?? '').toMatch(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/i);
    const call = fake.requests.find((r) => r.path === '/repositories/1');
    expect(String(call?.headers.authorization)).toMatch(/^bearer ghs_fake_1$/i);
  });
});

describe('getInstallation and refs', () => {
  it('returns the installation using the app JWT', async () => {
    expect(await client.getInstallation(11)).toEqual({
      installationId: 11,
      accountLogin: 'octo-org',
      accountType: 'Organization',
      repositorySelection: 'selected',
      permissions: { contents: 'read', metadata: 'read' },
      suspendedAt: null,
    });
    expect(tokenRequests()).toBe(0);
    expect(client.appSlug()).toBe('cloudforge-test');
  });

  it('pages repositories with opaque cursors', async () => {
    const first = await client.listInstallationRepositories(11, { limit: 2 });
    expect(first.items.map((r) => r.fullName)).toEqual(['octo-org/repo-1', 'octo-org/repo-2']);
    expect(first.items[1]).toEqual({
      providerRepoId: '2',
      fullName: 'octo-org/repo-2',
      private: true,
      defaultBranch: 'main',
      archived: false,
    });
    expect(first.nextCursor).not.toBeNull();
    expect(decodeCursor(first.nextCursor ?? undefined)).toBe(2);
    expect(first.nextCursor).toBe(encodeCursor(2));
    expect(first.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);

    const second = await client.listInstallationRepositories(11, {
      limit: 2,
      cursor: first.nextCursor ?? '',
    });
    expect(second.items.map((r) => r.providerRepoId)).toEqual(['3', '4']);
    const third = await client.listInstallationRepositories(11, {
      limit: 2,
      cursor: second.nextCursor ?? '',
    });
    expect(third.items.map((r) => r.providerRepoId)).toEqual(['5']);
    expect(third.nextCursor).toBeNull();

    const queries = fake.requests
      .filter((r) => r.path === '/installation/repositories')
      .map((r) => r.query.toString());
    expect(queries).toEqual(['per_page=2&page=1', 'per_page=2&page=2', 'per_page=2&page=3']);
  });

  it('rejects a malformed cursor without calling GitHub', async () => {
    await expect(
      client.listInstallationRepositories(11, { limit: 2, cursor: 'not-a-cursor' }),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      client.listInstallationRepositories(11, {
        limit: 2,
        cursor: Buffer.from('{"page":0}').toString('base64url'),
      }),
    ).rejects.toBeInstanceOf(GithubError);
    expect(fake.requests).toEqual([]);
  });

  it('lists branches and pull requests with cursors', async () => {
    const branches = await client.listRefs(11, 'octo-org/repo-1', 'branch', { limit: 2 });
    expect(branches.items.map((b) => b.name)).toEqual(['main', 'dev']);
    expect(branches.items[0]).toEqual({
      type: 'branch',
      name: 'main',
      commitSha: '0'.repeat(40),
      pullRequestNumber: null,
      title: null,
    });
    const more = await client.listRefs(11, 'octo-org/repo-1', 'branch', {
      limit: 2,
      cursor: branches.nextCursor ?? '',
    });
    expect(more.items.map((b) => b.name)).toEqual(['feature-a']);
    expect(more.nextCursor).toBeNull();

    const pulls = await client.listRefs(11, 'octo-org/repo-1', 'pull_request', { limit: 10 });
    expect(pulls.items).toEqual([
      { type: 'pull_request', name: '7', commitSha: SHA, pullRequestNumber: 7, title: 'Add a thing' },
      { type: 'pull_request', name: '9', commitSha: SHA2, pullRequestNumber: 9, title: 'Fix a bug' },
    ]);
  });

  it('resolves branch, pull request and commit refs', async () => {
    fake.state.tarballs[SHA] = buildTar([], { gzip: true });
    const r = (type: 'branch' | 'pull_request' | 'commit', name: string) =>
      client.resolveRef(11, 'octo-org/repo-1', { type, name });
    expect(await r('branch', 'dev')).toEqual({ commitSha: '1'.repeat(40) });
    expect(await r('pull_request', '9')).toEqual({ commitSha: SHA2 });
    expect(await r('commit', SHA)).toEqual({ commitSha: SHA });
    await expect(r('branch', 'nope')).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    await expect(r('pull_request', '404')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(r('pull_request', 'abc')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(r('commit', 'main')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(client.resolveRef(11, '../x/y', { type: 'branch', name: 'main' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});

describe('error mapping', () => {
  const cases: [string, number, Record<string, string>, string][] = [
    ['404', 404, {}, 'NOT_FOUND'],
    ['403 with x-ratelimit-remaining 0', 403, { 'x-ratelimit-remaining': '0' }, 'GITHUB_RATE_LIMITED'],
    ['403 with retry-after', 403, { 'retry-after': '30' }, 'GITHUB_RATE_LIMITED'],
    ['429', 429, {}, 'GITHUB_RATE_LIMITED'],
    ['429 with retry-after', 429, { 'retry-after': '5' }, 'GITHUB_RATE_LIMITED'],
    ['403 without rate-limit headers', 403, { 'x-ratelimit-remaining': '12' }, 'GITHUB_UNAVAILABLE'],
    ['401', 401, {}, 'GITHUB_UNAVAILABLE'],
    ['500', 500, {}, 'GITHUB_UNAVAILABLE'],
    ['502', 502, {}, 'GITHUB_UNAVAILABLE'],
    ['503', 503, {}, 'GITHUB_UNAVAILABLE'],
  ];

  it.each(cases)('maps %s', async (_name, status, headers, code) => {
    fake.route('GET', '/repositories/1', {
      status,
      headers,
      json: { message: 'secret detail ghs_fake_leak' },
    });
    const error = await client.getRepository(11, '1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GithubError);
    expect(error).toMatchObject({ code, status });
    expect((error as GithubError).message).not.toContain('secret detail');
    expect(JSON.stringify(error)).not.toContain('ghs_fake');
  });

  it('maps a failure to mint the installation token', async () => {
    fake.route('POST', /\/access_tokens$/, {
      status: 403,
      headers: { 'x-ratelimit-remaining': '0' },
      json: {},
    });
    await expect(client.getRepository(11, '1')).rejects.toMatchObject({ code: 'GITHUB_RATE_LIMITED' });
    fake.clearRoutes();
    fake.route('POST', /\/access_tokens$/, { status: 404, json: {} });
    await expect(client.getRepository(11, '1')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('maps network errors to GITHUB_UNAVAILABLE', async () => {
    const dead = make({ baseUrl: 'http://127.0.0.1:1', oauthBaseUrl: 'http://127.0.0.1:1' });
    await expect(dead.getRepository(11, '1')).rejects.toMatchObject({ code: 'GITHUB_UNAVAILABLE' });
    await expect(dead.exchangeUserCode('code-ok')).rejects.toMatchObject({ code: 'GITHUB_UNAVAILABLE' });
  });

  it('maps a timeout to GITHUB_UNAVAILABLE', async () => {
    fake.route('GET', '/repositories/1', { json: {}, delayMs: 600 });
    const slow = make({ timeoutMs: 150 });
    await expect(slow.getRepository(11, '1')).rejects.toMatchObject({ code: 'GITHUB_UNAVAILABLE' });
  });

  it('maps an unusable private key to GITHUB_UNAVAILABLE without leaking it', async () => {
    const broken = make({ privateKeyPem: 'not a key' });
    const error = await broken.getRepository(11, '1').catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'GITHUB_UNAVAILABLE' });
    expect((error as Error).message).not.toContain('not a key');
  });

  it('validates the repository id before any request', async () => {
    await expect(client.getRepository(11, '1/../2')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(fake.requests).toEqual([]);
  });
});

describe('downloadTarball', () => {
  const archive = (): Buffer => buildTar([{ name: 'o-r-aaaa/a.txt', content: 'hello' }], { gzip: true });

  it('streams the archive to the file and sends Authorization only to the API host', async () => {
    fake.state.tarballs[SHA] = archive();
    const dest = path.join(await tempDir(), 'a.tgz');
    const result = await client.downloadTarball(11, 'octo-org/repo-1', SHA, dest, 1_000_000);
    expect(result.bytes).toBe(archive().length);
    expect((await readFile(dest)).equals(archive())).toBe(true);

    const hop1 = fake.requests.find((r) => r.path === `/repos/octo-org/repo-1/tarball/${SHA}`);
    const hop2 = fake.requests.find((r) => r.path.startsWith('/codeload/'));
    expect(hop1?.headers.authorization).toMatch(/^bearer ghs_fake_/i);
    expect(hop2).toBeDefined();
    expect(hop2?.headers.authorization).toBeUndefined();
  });

  it('T-REPO-04: aborts on a declared size over the limit and deletes the file', async () => {
    fake.state.tarballs[SHA] = Buffer.alloc(5000, 1);
    const dest = path.join(await tempDir(), 'a.tgz');
    await expect(client.downloadTarball(11, 'octo-org/repo-1', SHA, dest, 1000)).rejects.toMatchObject({
      name: 'SourceError',
      code: 'REPO_TOO_LARGE',
    });
    expect(existsSync(dest)).toBe(false);
  });

  it('T-REPO-04: aborts a chunked stream that grows past the limit and deletes the partial file', async () => {
    fake.route('GET', /^\/repos\/.+\/tarball\//, {
      status: 200,
      headers: { 'transfer-encoding': 'chunked' },
      body: Buffer.alloc(5000, 1),
    });
    const dest = path.join(await tempDir(), 'a.tgz');
    await expect(client.downloadTarball(11, 'octo-org/repo-1', SHA, dest, 1000)).rejects.toMatchObject({
      code: 'REPO_TOO_LARGE',
    });
    expect(existsSync(dest)).toBe(false);
  });

  it('maps a missing archive to NOT_FOUND and leaves no file', async () => {
    const dest = path.join(await tempDir(), 'a.tgz');
    await expect(client.downloadTarball(11, 'octo-org/repo-1', SHA, dest, 1_000_000)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(existsSync(dest)).toBe(false);
  });

  it('does not overwrite or delete an existing file', async () => {
    fake.state.tarballs[SHA] = archive();
    const dest = path.join(await tempDir(), 'a.tgz');
    await writeFile(dest, 'keep');
    await expect(client.downloadTarball(11, 'octo-org/repo-1', SHA, dest, 1_000_000)).rejects.toBeInstanceOf(
      GithubError,
    );
    expect(await readFile(dest, 'utf8')).toBe('keep');
  });

  it.each([
    ['a/b/../c', SHA],
    ['../x', SHA],
    ['octo-org', SHA],
    ['octo org/repo', SHA],
    ['octo-org/repo-1/extra', SHA],
    ['octo-org/repo-1', 'main'],
    ['octo-org/repo-1', 'A'.repeat(40)],
    ['octo-org/repo-1', 'a'.repeat(39)],
    ['octo-org/repo-1', `${SHA}/../x`],
  ])('validates %j and %j before building any URL', async (fullName, sha) => {
    const dest = path.join(await tempDir(), 'a.tgz');
    await expect(client.downloadTarball(11, fullName, sha, dest, 1_000_000)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(fake.requests).toEqual([]);
  });

  describe('redirects', () => {
    const redirectTo = (location: string): void => {
      fake.route('GET', /^\/repos\/.+\/tarball\//, { status: 302, headers: { location } });
    };
    const refuse = async (location: string): Promise<void> => {
      redirectTo(location);
      const dest = path.join(await tempDir(), 'a.tgz');
      await expect(client.downloadTarball(11, 'octo-org/repo-1', SHA, dest, 1_000_000)).rejects.toMatchObject(
        {
          code: 'GITHUB_UNAVAILABLE',
        },
      );
      expect(existsSync(dest)).toBe(false);
      expect(fake.requests.some((r) => r.path.startsWith('/codeload/'))).toBe(false);
    };

    it.each([
      'https://evil.example/archive.tgz',
      'https://codeload.github.com.evil.example/a',
      'http://codeload.github.com/a',
      'http://127.0.0.1:1/a',
      'https://user:pass@codeload.github.com/a',
      'ftp://codeload.github.com/a',
      'file:///etc/passwd',
    ])('refuses an off-list redirect target: %s', refuse);

    it('refuses a redirect without a Location header', async () => {
      fake.route('GET', /^\/repos\/.+\/tarball\//, { status: 302 });
      const dest = path.join(await tempDir(), 'a.tgz');
      await expect(client.downloadTarball(11, 'octo-org/repo-1', SHA, dest, 1_000_000)).rejects.toMatchObject(
        {
          code: 'GITHUB_UNAVAILABLE',
        },
      );
    });

    it('follows at most three redirects', async () => {
      fake.state.tarballs[SHA] = archive();
      let hops = 0;
      fake.route('GET', /^\/hop\/(\d+)$/, (_req, m) => {
        hops += 1;
        return { status: 302, headers: { location: `${fake.url}/hop/${String(Number(m[1]) + 1)}` } };
      });
      redirectTo(`${fake.url}/hop/1`);
      const dest = path.join(await tempDir(), 'a.tgz');
      await expect(client.downloadTarball(11, 'octo-org/repo-1', SHA, dest, 1_000_000)).rejects.toMatchObject(
        {
          code: 'GITHUB_UNAVAILABLE',
        },
      );
      // first request (the tarball URL) plus three followed redirects, then the fourth is refused
      expect(hops).toBe(3);
    });

    it('allows three redirects to the same host and never sends Authorization on them', async () => {
      fake.state.tarballs[SHA] = archive();
      fake.route('GET', /^\/hop\/(\d+)$/, (_req, m) => {
        const n = Number(m[1]);
        return n >= 2
          ? { status: 302, headers: { location: `${fake.url}/codeload/octo-org/repo-1/${SHA}` } }
          : { status: 302, headers: { location: `${fake.url}/hop/${String(n + 1)}` } };
      });
      redirectTo(`${fake.url}/hop/1`);
      const dest = path.join(await tempDir(), 'a.tgz');
      await client.downloadTarball(11, 'octo-org/repo-1', SHA, dest, 1_000_000);
      const followed = fake.requests.filter(
        (r) => r.path.startsWith('/hop/') || r.path.startsWith('/codeload/'),
      );
      expect(followed).toHaveLength(3);
      expect(followed.every((r) => r.headers.authorization === undefined)).toBe(true);
    });
  });
});

describe('isAllowedRedirect', () => {
  const github = new URL('https://api.github.com');
  const local = new URL('http://127.0.0.1:5000');
  it.each([
    [github, 'https://codeload.github.com/o/r/legacy.tar.gz/x', true],
    [github, 'https://api.github.com/other', true],
    [github, 'http://codeload.github.com/x', false],
    [github, 'http://api.github.com/x', false],
    [github, 'https://github.com/x', false],
    [github, 'https://evil.example/x', false],
    [github, 'https://codeload.github.com.evil.example/x', false],
    [github, 'https://user:pw@codeload.github.com/x', false],
    [github, 'http://127.0.0.1:5000/x', false],
    [github, 'file:///etc/passwd', false],
    [local, 'http://127.0.0.1:5000/x', true],
    [local, 'http://127.0.0.1:5001/x', false],
    [local, 'http://localhost:5000/x', false],
    [local, 'http://evil.example/x', false],
    [local, 'https://codeload.github.com/x', true],
    [local, 'https://evil.example/x', false],
  ])('%s -> %s is %s', (base, target, allowed) => {
    expect(isAllowedRedirect(new URL(target), base)).toBe(allowed);
  });
});

describe('exchangeUserCode', () => {
  it('returns the identity and never returns, logs or prints the user token', async () => {
    const stdout = vi.spyOn(process.stdout, 'write');
    const stderr = vi.spyOn(process.stderr, 'write');
    const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m),
    );

    const identity = await client.exchangeUserCode('code-ok');
    expect(identity).toEqual({
      githubUserId: 77,
      login: 'octo',
      email: 'octo@example.test',
      name: 'Octo Cat',
      avatarUrl: 'https://example.test/a.png',
    });
    expect(JSON.stringify(identity)).not.toContain('gho_fake');

    const user = fake.requests.find((r) => r.path === '/user');
    expect(user?.headers.authorization).toBe('Bearer gho_fake_77'); // the token was used, once, in memory
    const output = [
      ...logs,
      ...[stdout, stderr, ...consoleSpies].flatMap((s) => s.mock.calls.map((c) => String(c[0]))),
    ].join('\n');
    expect(output).not.toContain('gho_fake');
    expect(output).not.toContain(CLIENT_SECRET);
  });

  it('fails with fixed messages that contain no token, secret or code', async () => {
    const failures: unknown[] = [];
    failures.push(await client.exchangeUserCode('wrong-code').catch((e: unknown) => e));
    fake.route('GET', '/user', { status: 500, json: { message: 'boom gho_fake_77' } });
    failures.push(await client.exchangeUserCode('code-ok').catch((e: unknown) => e));
    fake.clearRoutes();
    fake.route('GET', '/user', { status: 403, headers: { 'retry-after': '10' }, json: {} });
    failures.push(await client.exchangeUserCode('code-ok').catch((e: unknown) => e));

    expect(failures.map((f) => (f as GithubError).code)).toEqual([
      'GITHUB_UNAVAILABLE',
      'GITHUB_UNAVAILABLE',
      'GITHUB_RATE_LIMITED',
    ]);
    const text = [
      ...failures.map(
        (f) => `${JSON.stringify(f)} ${String(f)} ${((f as Error).stack ?? '').split('\n')[0] ?? ''}`,
      ),
      ...logs,
    ].join('\n');
    for (const secret of ['gho_fake', CLIENT_SECRET, 'wrong-code', 'code-ok', 'bearer', 'Bearer']) {
      expect(text).not.toContain(secret);
    }
    expect(logs).toHaveLength(3);
    expect(logs[0]).toContain('exchange_user_code');
  });

  it('returns a null email when the email lookup fails', async () => {
    fake.route('GET', '/user/emails', { status: 500, json: {} });
    expect((await client.exchangeUserCode('code-ok')).email).toBeNull();
  });

  it('never logs installation tokens, the JWT or the private key', async () => {
    fake.route('GET', '/repositories/1', { status: 500, json: {} });
    await client.getRepository(11, '1').catch(() => undefined);
    await client.getInstallation(11);
    const text = logs.join('\n');
    expect(text).not.toContain('ghs_fake');
    expect(text).not.toContain('BEGIN');
    expect(text).not.toMatch(/[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/);
    // Octokit logging stays off.
    const noisy = vi.spyOn(console, 'warn');
    await client.getRepository(11, '1').catch(() => undefined);
    expect(noisy).not.toHaveBeenCalled();
  });
});
