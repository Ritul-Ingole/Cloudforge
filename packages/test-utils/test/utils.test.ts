import { afterEach, describe, expect, it, vi } from 'vitest';
import { testConfig } from '../src/config.js';
import {
  TEMPLATE_DB,
  assertLocalHost,
  assertManagedDatabaseName,
  createDatabase,
  dropDatabase,
  dropLeftoverTestDatabases,
  resolveAdminUrl,
  withDatabase,
} from '../src/db.js';
import { waitFor } from '../src/wait.js';

// Nothing is listening here. A guard that works throws its own message before any connection is tried.
const UNREACHABLE_LOCAL = 'postgresql://cloudforge:cloudforge@localhost:1/postgres';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('assertManagedDatabaseName', () => {
  it.each([TEMPLATE_DB, 'cloudforge_test_0123abcd', 'cloudforge_test_ffffffff'])('allows %s', (name) => {
    expect(() => {
      assertManagedDatabaseName(name);
    }).not.toThrow();
  });

  it.each([
    'cloudforge',
    'postgres',
    'template0',
    'template1',
    '',
    'cloudforge_test_',
    'cloudforge_test_ABCDEF12',
    'cloudforge_test_0123abc',
    'cloudforge_test_0123abcde',
    'cloudforge_test_0123abcg',
    'cloudforge_test_template2',
    'xcloudforge_test_0123abcd',
    'cloudforge_test_0123abcd ',
    'cloudforge_test_0123abcd"; DROP DATABASE cloudforge; --',
  ])('refuses %j', (name) => {
    expect(() => {
      assertManagedDatabaseName(name);
    }).toThrow(/Refusing to create or drop database/);
  });
});

describe('assertLocalHost', () => {
  it.each([
    'postgresql://u:p@localhost:5432/postgres',
    'postgresql://u:p@127.0.0.1:5432/postgres',
    'postgresql://u:p@[::1]:5432/postgres',
  ])('allows %s', (url) => {
    expect(() => {
      assertLocalHost(url);
    }).not.toThrow();
  });

  it.each([
    'postgresql://u:p@db.example.com:5432/postgres',
    'postgresql://u:p@10.0.0.5:5432/postgres',
    'postgresql://u:p@localhost.evil.com:5432/postgres',
    'postgresql://u:p@0.0.0.0:5432/postgres',
  ])('refuses %s', (url) => {
    expect(() => {
      assertLocalHost(url);
    }).toThrow(/only localhost, 127\.0\.0\.1 and ::1 are allowed/);
  });

  it('refuses a value that is not a URL without echoing it', () => {
    expect(() => {
      assertLocalHost('not a url with-secret');
    }).toThrow(/not a valid URL/);
    expect(() => {
      assertLocalHost('not a url with-secret');
    }).not.toThrow(/with-secret/);
  });
});

describe('database guards run before any connection', () => {
  it('createDatabase refuses a non-matching name', async () => {
    await expect(createDatabase('cloudforge', { adminUrl: UNREACHABLE_LOCAL })).rejects.toThrow(/Refusing/);
    await expect(createDatabase('postgres', { adminUrl: UNREACHABLE_LOCAL })).rejects.toThrow(/Refusing/);
  });

  it('createDatabase refuses a non-matching template', async () => {
    await expect(
      createDatabase('cloudforge_test_0123abcd', { template: 'cloudforge', adminUrl: UNREACHABLE_LOCAL }),
    ).rejects.toThrow(/Refusing/);
  });

  it('dropDatabase refuses the dev, postgres and template system databases', async () => {
    for (const name of ['cloudforge', 'postgres', 'template0', 'template1']) {
      await expect(dropDatabase(name, UNREACHABLE_LOCAL)).rejects.toThrow(/Refusing/);
    }
  });

  it('createDatabase and dropDatabase refuse a remote host', async () => {
    const remote = 'postgresql://u:p@db.example.com:5432/postgres';
    await expect(createDatabase('cloudforge_test_0123abcd', { adminUrl: remote })).rejects.toThrow(
      /only localhost/,
    );
    await expect(dropDatabase('cloudforge_test_0123abcd', remote)).rejects.toThrow(/only localhost/);
    await expect(dropLeftoverTestDatabases(0, remote)).rejects.toThrow(/only localhost/);
  });

  it('createDatabase refuses a creation time that is not an integer', async () => {
    await expect(
      createDatabase('cloudforge_test_0123abcd', { adminUrl: UNREACHABLE_LOCAL, createdAtMs: 1.5 }),
    ).rejects.toThrow(/integer/);
    await expect(
      createDatabase('cloudforge_test_0123abcd', { adminUrl: UNREACHABLE_LOCAL, createdAtMs: Number.NaN }),
    ).rejects.toThrow(/integer/);
  });
});

describe('resolveAdminUrl', () => {
  it('prefers TEST_DATABASE_ADMIN_URL', () => {
    vi.stubEnv('TEST_DATABASE_ADMIN_URL', 'postgresql://a:b@localhost:6543/admin');
    vi.stubEnv('DATABASE_URL', 'postgresql://c:d@localhost:5432/cloudforge');
    expect(resolveAdminUrl()).toBe('postgresql://a:b@localhost:6543/admin');
  });

  it('derives the postgres database from DATABASE_URL', () => {
    vi.stubEnv('TEST_DATABASE_ADMIN_URL', '');
    vi.stubEnv('DATABASE_URL', 'postgresql://c:d@localhost:5432/cloudforge');
    expect(resolveAdminUrl()).toBe('postgresql://c:d@localhost:5432/postgres');
  });

  it('falls back to the public dev default when neither variable is set', () => {
    vi.stubEnv('TEST_DATABASE_ADMIN_URL', '');
    vi.stubEnv('DATABASE_URL', '');
    expect(resolveAdminUrl()).toBe('postgresql://cloudforge:cloudforge@localhost:5432/postgres');
  });
});

describe('withDatabase', () => {
  it('swaps only the database name', () => {
    expect(withDatabase('postgresql://u:p@localhost:5432/postgres', 'cloudforge_test_0123abcd')).toBe(
      'postgresql://u:p@localhost:5432/cloudforge_test_0123abcd',
    );
  });
});

describe('waitFor', () => {
  it('returns the first value that is not undefined or false', async () => {
    let calls = 0;
    const value = await waitFor(
      () => {
        calls += 1;
        return Promise.resolve(calls < 3 ? undefined : 'ready');
      },
      { intervalMs: 1 },
    );
    expect(value).toBe('ready');
    expect(calls).toBe(3);
  });

  it('treats false as not ready but accepts 0 and empty strings', async () => {
    let calls = 0;
    await expect(
      waitFor(
        () => {
          calls += 1;
          return Promise.resolve(calls < 2 ? false : 0);
        },
        { intervalMs: 1 },
      ),
    ).resolves.toBe(0);
  });

  it('retries when the function throws', async () => {
    let calls = 0;
    const value = await waitFor(
      () => {
        calls += 1;
        if (calls < 3) return Promise.reject(new Error('not yet'));
        return Promise.resolve(42);
      },
      { intervalMs: 1 },
    );
    expect(value).toBe(42);
  });

  it('times out with the last error as the cause', async () => {
    const failure = waitFor(() => Promise.reject(new Error('still broken')), {
      timeoutMs: 30,
      intervalMs: 5,
    });
    await expect(failure).rejects.toThrow(/timed out after 30 ms/);
    await expect(failure).rejects.toMatchObject({
      cause: expect.objectContaining({ message: 'still broken' }) as unknown,
    });
  });

  it('times out when the function never becomes ready', async () => {
    await expect(waitFor(() => Promise.resolve(false), { timeoutMs: 20, intervalMs: 5 })).rejects.toThrow(
      /timed out/,
    );
  });
});

describe('testConfig', () => {
  it('sets the test defaults', () => {
    const env = testConfig();
    expect(env['NODE_ENV']).toBe('test');
    expect(env['AI_PROVIDER']).toBe('mock');
    expect(env['SIMULATOR_FAULTS_ENABLED']).toBe('true');
    expect(env['RATE_LIMIT_MULTIPLIER']).toBe('100');
    expect(env['CF_AWS_LIVE_ENABLED']).toBe('false');
    expect(env['AI_LIVE_CALLS_ENABLED']).toBe('false');
  });

  it('points DATABASE_URL at a database that does not exist, never the dev database', () => {
    const url = testConfig()['DATABASE_URL'];
    expect(url).toContain('/cloudforge_test_unset');
    expect(url).not.toMatch(/\/cloudforge$/);
  });

  it('applies overrides', () => {
    const env = testConfig({ DATABASE_URL: 'postgresql://u:p@localhost:5432/x', API_PORT: '4100' });
    expect(env['DATABASE_URL']).toBe('postgresql://u:p@localhost:5432/x');
    expect(env['API_PORT']).toBe('4100');
    expect(env['NODE_ENV']).toBe('test');
  });

  it('does not read the surrounding environment', () => {
    vi.stubEnv('SESSION_SECRET', 'from-the-developer-shell');
    vi.stubEnv('DATABASE_URL', 'postgresql://u:p@localhost:5432/cloudforge');
    const env = testConfig();
    expect(env['SESSION_SECRET']).not.toBe('from-the-developer-shell');
    expect(env['DATABASE_URL']).not.toBe('postgresql://u:p@localhost:5432/cloudforge');
  });

  it('returns a fresh object each time', () => {
    const first = testConfig();
    first['NODE_ENV'] = 'changed';
    expect(testConfig()['NODE_ENV']).toBe('test');
  });
});
