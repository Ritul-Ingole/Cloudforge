import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, DEV_PLACEHOLDER_SECRETS, loadConfig } from '../src/index.js';

const exampleText = readFileSync(path.resolve(import.meta.dirname, '../../../.env.example'), 'utf8');

function parseEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split('\n')) {
    if (line.trim() === '' || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    env[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return env;
}

const example = parseEnv(exampleText);
const b64 = (byte: number, length = 32) => Buffer.alloc(length, byte).toString('base64');
const REQUIRED = {
  DATABASE_URL: example['DATABASE_URL'] ?? '',
  SECRETS_ENCRYPTION_KEY: b64(1),
  SESSION_SECRET: b64(2),
  API_KEY_PEPPER: b64(3),
  QUEUE_URL_OPERATIONS: example['QUEUE_URL_OPERATIONS'] ?? '',
  QUEUE_URL_OPERATIONS_DLQ: example['QUEUE_URL_OPERATIONS_DLQ'] ?? '',
};
const PRODUCTION = { ...REQUIRED, NODE_ENV: 'production', COOKIE_SECURE: 'true' };
const FAKE_PEM = Buffer.from('-----BEGIN PRIVATE KEY-----\nZmFrZQ==\n-----END PRIVATE KEY-----\n').toString(
  'base64',
);
const GITHUB = {
  GITHUB_APP_ENABLED: 'true',
  GITHUB_APP_ID: '12345',
  GITHUB_APP_SLUG: 'cloudforge-dev',
  GITHUB_APP_CLIENT_ID: 'Iv1.fakeclientid',
  GITHUB_APP_CLIENT_SECRET: 'fake-client-secret',
  GITHUB_APP_PRIVATE_KEY_BASE64: FAKE_PEM,
  GITHUB_WEBHOOK_SECRET: 'fake-webhook-secret-0123456789',
};

type Kind = 'api' | 'worker' | 'script';

function issuesOf(kind: Kind, env: NodeJS.ProcessEnv): { variable: string; reason: string }[] {
  try {
    loadConfig(kind as 'api', env);
  } catch (e) {
    if (e instanceof ConfigError) return e.issues;
    throw e;
  }
  throw new Error('expected loadConfig to throw ConfigError');
}

const variablesOf = (kind: Kind, env: NodeJS.ProcessEnv) =>
  issuesOf(kind, env)
    .map((i) => i.variable)
    .sort();

describe('.env.example', () => {
  it('loads for api and worker', () => {
    const api = loadConfig('api', example);
    const worker = loadConfig('worker', example);
    expect(api.http.port).toBe(4000);
    expect(api.auth.devLoginEnabled).toBe(true);
    expect(api.queue.endpoint).toBe('http://localhost:9324');
    expect(api.aws.allowedAccountIds).toEqual([]);
    expect(worker.worker.roles).toEqual(['consumer', 'relay', 'scheduler', 'dispatcher']);
    expect(worker.queue.dlqUrl).toBe(example['QUEUE_URL_OPERATIONS_DLQ']);
    expect(loadConfig('script', example).database.url).toBe(example['DATABASE_URL']);
  });

  it('holds exactly the dev placeholder secrets that are refused in production', () => {
    expect([example['SECRETS_ENCRYPTION_KEY'], example['SESSION_SECRET'], example['API_KEY_PEPPER']]).toEqual(
      [...DEV_PLACEHOLDER_SECRETS],
    );
  });
});

describe('defaults', () => {
  const secrets = (cfg: { secrets: { encryptionKey: Buffer } }) => cfg.secrets.encryptionKey.length;

  it('api defaults match CONFIGURATION §1', () => {
    const cfg = loadConfig('api', REQUIRED);
    expect(secrets(cfg)).toBe(32);
    expect(cfg).toEqual({
      nodeEnv: 'development',
      logLevel: 'info',
      database: { url: REQUIRED.DATABASE_URL, poolSize: 10 },
      dataDir: './.cloudforge/data',
      secrets: {
        encryptionKey: Buffer.alloc(32, 1),
        encryptionKeyVersion: 1,
        sessionSecret: Buffer.alloc(32, 2),
        apiKeyPepper: Buffer.alloc(32, 3),
      },
      http: {
        port: 4000,
        publicUrl: 'http://localhost:4000',
        webOrigin: 'http://localhost:3000',
        cookieSecure: false,
        sseMaxConnections: 200,
      },
      auth: { devLoginEnabled: false },
      rateLimit: { enabled: true, multiplier: 1 },
      fixtures: { enabled: false, dir: './fixtures/repos' },
      localDocker: { enabled: false, dockerHost: null },
      github: { enabled: false },
      webhooks: { allowLocalhost: false },
      ai: {
        provider: 'mock',
        liveCallsEnabled: false,
        bedrock: null,
        maxDailyCostUsd: '1.00',
        priceInputPer1kUsd: '0',
        priceOutputPer1kUsd: '0',
        storeTranscripts: false,
      },
      lifecycle: { approvalTtlMinutes: 60, planExecutionTtlHours: 24 },
      queue: { endpoint: null, region: 'ap-south-1', operationsUrl: REQUIRED.QUEUE_URL_OPERATIONS },
      aws: { allowedAccountIds: [], allowedRegions: ['ap-south-1'] },
      simulatorFaultsEnabled: false,
      otel: { endpoint: null, serviceName: 'cloudforge-api' },
    });
  });

  it('worker defaults match CONFIGURATION §1', () => {
    const cfg = loadConfig('worker', REQUIRED);
    expect(cfg.worker).toEqual({
      roles: ['consumer', 'relay', 'scheduler', 'dispatcher'],
      concurrency: 2,
      shutdownGraceSeconds: 100,
    });
    expect(cfg.queue).toEqual({
      endpoint: null,
      region: 'ap-south-1',
      operationsUrl: REQUIRED.QUEUE_URL_OPERATIONS,
      dlqUrl: REQUIRED.QUEUE_URL_OPERATIONS_DLQ,
    });
    expect(cfg).toMatchObject({
      terraformBin: 'terraform',
      awsLiveEnabled: false,
      apiPublicUrl: 'http://localhost:4000',
      otel: { endpoint: null, serviceName: 'cloudforge-worker' },
      lifecycle: { approvalTtlMinutes: 60, planExecutionTtlHours: 24 },
    });
    expect(cfg).not.toHaveProperty('http');
    expect(cfg).not.toHaveProperty('auth');
    expect(cfg).not.toHaveProperty('rateLimit');
  });

  it('script defaults need only the database URL', () => {
    expect(loadConfig('script', { DATABASE_URL: REQUIRED.DATABASE_URL })).toEqual({
      nodeEnv: 'development',
      database: { url: REQUIRED.DATABASE_URL, poolSize: 10 },
      dataDir: './.cloudforge/data',
    });
  });

  it('treats empty variables as unset', () => {
    const cfg = loadConfig('api', { ...REQUIRED, NODE_ENV: '', API_PORT: '', AWS_ALLOWED_ACCOUNT_IDS: '' });
    expect(cfg.nodeEnv).toBe('development');
    expect(cfg.http.port).toBe(4000);
  });
});

describe('required variables', () => {
  it('reports one issue per missing variable for api', () => {
    expect(variablesOf('api', {})).toEqual(
      [
        'API_KEY_PEPPER',
        'DATABASE_URL',
        'QUEUE_URL_OPERATIONS',
        'SECRETS_ENCRYPTION_KEY',
        'SESSION_SECRET',
      ].sort(),
    );
  });

  it('also requires the dead-letter queue URL for worker', () => {
    expect(variablesOf('worker', {})).toEqual(
      [
        'API_KEY_PEPPER',
        'DATABASE_URL',
        'QUEUE_URL_OPERATIONS',
        'QUEUE_URL_OPERATIONS_DLQ',
        'SECRETS_ENCRYPTION_KEY',
        'SESSION_SECRET',
      ].sort(),
    );
  });

  it('requires only DATABASE_URL for scripts', () => {
    expect(variablesOf('script', {})).toEqual(['DATABASE_URL']);
  });
});

describe('field validation', () => {
  it.each<[Kind, string, string]>([
    ['api', 'NODE_ENV', 'staging'],
    ['api', 'COOKIE_SECURE', 'TRUE'],
    ['api', 'COOKIE_SECURE', '1'],
    ['api', 'AUTH_DEV_LOGIN_ENABLED', 'yes'],
    ['api', 'DATABASE_URL', 'mysql://u:p@h/db'],
    ['api', 'DATABASE_POOL_SIZE', '0'],
    ['api', 'DATABASE_POOL_SIZE', '51'],
    ['api', 'DATABASE_POOL_SIZE', '1.5'],
    ['api', 'API_PORT', '0'],
    ['api', 'API_PORT', '70000'],
    ['api', 'WEB_ORIGIN', 'http://x/y'],
    ['api', 'WEB_ORIGIN', 'http://localhost:3000/'],
    ['api', 'API_PUBLIC_URL', 'not a url'],
    ['api', 'RATE_LIMIT_MULTIPLIER', '0'],
    ['api', 'RATE_LIMIT_MULTIPLIER', '1001'],
    ['api', 'SSE_MAX_CONNECTIONS', '2001'],
    ['api', 'APPROVAL_TTL_MINUTES', '4'],
    ['api', 'PLAN_EXECUTION_TTL_HOURS', '73'],
    ['api', 'LOG_LEVEL', 'trace'],
    ['api', 'AI_PROVIDER', 'openai'],
    ['api', 'AI_MAX_DAILY_COST_USD', '-1'],
    ['api', 'AWS_ALLOWED_ACCOUNT_IDS', '123'],
    ['api', 'AWS_ALLOWED_REGIONS', 'mumbai'],
    ['api', 'SECRETS_ENCRYPTION_KEY', b64(1, 31)],
    ['api', 'SECRETS_ENCRYPTION_KEY', 'not base64 !!'],
    ['api', 'SESSION_SECRET', b64(1, 31)],
    ['api', 'API_KEY_PEPPER', 'abc'],
    ['worker', 'WORKER_ROLES', 'consumer,bogus'],
    ['worker', 'WORKER_CONCURRENCY', '9'],
    ['worker', 'WORKER_SHUTDOWN_GRACE_SECONDS', '9'],
    ['worker', 'QUEUE_URL_OPERATIONS_DLQ', 'nope'],
  ])('rejects %s %s=%j', (kind, variable, value) => {
    const issues = issuesOf(kind, { ...REQUIRED, [variable]: value });
    expect(issues.map((i) => i.variable)).toEqual([variable]);
  });

  it('trims comma lists and accepts 12-digit account IDs', () => {
    const worker = loadConfig('worker', { ...REQUIRED, WORKER_ROLES: 'consumer, relay ' });
    expect(worker.worker.roles).toEqual(['consumer', 'relay']);
    const api = loadConfig('api', { ...REQUIRED, AWS_ALLOWED_ACCOUNT_IDS: '123456789012, 210987654321' });
    expect(api.aws.allowedAccountIds).toEqual(['123456789012', '210987654321']);
  });

  it('accepts a longer session secret and keeps decimals as strings', () => {
    const cfg = loadConfig('api', {
      ...REQUIRED,
      SESSION_SECRET: b64(9, 48),
      AI_MAX_DAILY_COST_USD: '2.50',
      AI_PRICE_INPUT_PER_1K_USD: '0.003',
    });
    expect(cfg.secrets.sessionSecret.length).toBe(48);
    expect(cfg.ai.maxDailyCostUsd).toBe('2.50');
    expect(cfg.ai.priceInputPer1kUsd).toBe('0.003');
  });
});

describe('GitHub app block', () => {
  it('requires all six GitHub variables when enabled', () => {
    expect(variablesOf('api', { ...REQUIRED, GITHUB_APP_ENABLED: 'true' })).toEqual(
      [
        'GITHUB_APP_ID',
        'GITHUB_APP_SLUG',
        'GITHUB_APP_CLIENT_ID',
        'GITHUB_APP_CLIENT_SECRET',
        'GITHUB_APP_PRIVATE_KEY_BASE64',
        'GITHUB_WEBHOOK_SECRET',
      ].sort(),
    );
  });

  it('decodes the private key PEM when everything is set', () => {
    const cfg = loadConfig('api', { ...REQUIRED, ...GITHUB });
    expect(cfg.github).toEqual({
      enabled: true,
      appId: '12345',
      slug: 'cloudforge-dev',
      clientId: 'Iv1.fakeclientid',
      clientSecret: 'fake-client-secret',
      privateKeyPem: Buffer.from(FAKE_PEM, 'base64').toString('utf8'),
      webhookSecret: 'fake-webhook-secret-0123456789',
    });
  });

  it('rejects a private key that is not a PEM and a short webhook secret', () => {
    const notPem = Buffer.from('definitely not a pem').toString('base64');
    expect(
      issuesOf('api', { ...REQUIRED, ...GITHUB, GITHUB_APP_PRIVATE_KEY_BASE64: notPem }).map(
        (i) => i.variable,
      ),
    ).toEqual(['GITHUB_APP_PRIVATE_KEY_BASE64']);
    expect(variablesOf('api', { ...REQUIRED, ...GITHUB, GITHUB_WEBHOOK_SECRET: 'too-short' })).toEqual([
      'GITHUB_WEBHOOK_SECRET',
    ]);
  });

  it('ignores GitHub variables while the app is disabled', () => {
    expect(loadConfig('api', { ...REQUIRED, ...GITHUB, GITHUB_APP_ENABLED: 'false' }).github).toEqual({
      enabled: false,
    });
  });
});

describe('Bedrock block', () => {
  it('requires the live flag, region and model id', () => {
    expect(variablesOf('api', { ...REQUIRED, AI_PROVIDER: 'bedrock' })).toEqual([
      'AI_LIVE_CALLS_ENABLED',
      'BEDROCK_MODEL_ID',
      'BEDROCK_REGION',
    ]);
  });

  it('reports only the live flag when region and model are set', () => {
    const env = {
      ...REQUIRED,
      AI_PROVIDER: 'bedrock',
      BEDROCK_REGION: 'ap-south-1',
      BEDROCK_MODEL_ID: 'model-x',
    };
    expect(issuesOf('api', env)).toEqual([
      { variable: 'AI_LIVE_CALLS_ENABLED', reason: 'must be true when AI_PROVIDER=bedrock' },
    ]);
  });

  it('loads when fully configured and keeps bedrock null for other providers', () => {
    const env = {
      ...REQUIRED,
      AI_PROVIDER: 'bedrock',
      AI_LIVE_CALLS_ENABLED: 'true',
      BEDROCK_REGION: 'ap-south-1',
      BEDROCK_MODEL_ID: 'model-x',
    };
    expect(loadConfig('worker', env).ai).toMatchObject({
      provider: 'bedrock',
      liveCallsEnabled: true,
      bedrock: { region: 'ap-south-1', modelId: 'model-x' },
    });
    expect(loadConfig('api', { ...env, AI_PROVIDER: 'mock' }).ai.bedrock).toBeNull();
  });
});

describe('production refusals', () => {
  it('loads a safe production configuration', () => {
    expect(loadConfig('api', PRODUCTION).nodeEnv).toBe('production');
    expect(loadConfig('worker', PRODUCTION).nodeEnv).toBe('production');
  });

  it.each([
    ['AUTH_DEV_LOGIN_ENABLED', 'true'],
    ['COOKIE_SECURE', 'false'],
    ['AI_STORE_TRANSCRIPTS', 'true'],
    ['WEBHOOK_ALLOW_LOCALHOST', 'true'],
    ['SIMULATOR_FAULTS_ENABLED', 'true'],
  ])('refuses %s=%s on api', (variable, value) => {
    expect(issuesOf('api', { ...PRODUCTION, [variable]: value })).toEqual([
      {
        variable,
        reason: `must be ${variable === 'COOKIE_SECURE' ? 'true' : 'false'} when NODE_ENV=production`,
      },
    ]);
  });

  it.each(['AI_STORE_TRANSCRIPTS', 'WEBHOOK_ALLOW_LOCALHOST', 'SIMULATOR_FAULTS_ENABLED'])(
    'refuses %s=true on worker',
    (variable) => {
      expect(variablesOf('worker', { ...PRODUCTION, [variable]: 'true' })).toEqual([variable]);
    },
  );

  it.each(['SECRETS_ENCRYPTION_KEY', 'SESSION_SECRET', 'API_KEY_PEPPER'])(
    'refuses the public placeholder for %s',
    (variable) => {
      const placeholder = example[variable];
      expect(issuesOf('api', { ...PRODUCTION, [variable]: placeholder })).toEqual([
        { variable, reason: 'uses a public development placeholder' },
      ]);
      expect(variablesOf('worker', { ...PRODUCTION, [variable]: placeholder })).toEqual([variable]);
    },
  );

  it('allows the same unsafe values outside production', () => {
    expect(loadConfig('api', { ...example, NODE_ENV: 'development' }).auth.devLoginEnabled).toBe(true);
    expect(
      loadConfig('api', { ...example, NODE_ENV: 'test', SIMULATOR_FAULTS_ENABLED: 'true' }),
    ).toBeDefined();
  });

  it('refuses the full example file as-is in production', () => {
    expect(variablesOf('api', { ...example, NODE_ENV: 'production' })).toEqual(
      [
        'API_KEY_PEPPER',
        'AUTH_DEV_LOGIN_ENABLED',
        'COOKIE_SECURE',
        'SECRETS_ENCRYPTION_KEY',
        'SESSION_SECRET',
      ].sort(),
    );
  });
});

describe('secret hygiene', () => {
  const SENTINELS = [
    'bad-secret-value-123',
    'mysql://user:pw-secret-9@h/db',
    'short-webhook-1',
    'client-secret-sentinel',
    ...DEV_PLACEHOLDER_SECRETS,
  ];

  it('never puts a value in the error message or issue reasons', () => {
    const attempts: [Kind, NodeJS.ProcessEnv][] = [
      [
        'api',
        {
          ...REQUIRED,
          SECRETS_ENCRYPTION_KEY: 'bad-secret-value-123',
          DATABASE_URL: 'mysql://user:pw-secret-9@h/db',
        },
      ],
      [
        'api',
        {
          ...REQUIRED,
          ...GITHUB,
          GITHUB_WEBHOOK_SECRET: 'short-webhook-1',
          GITHUB_APP_ID: 'client-secret-sentinel',
        },
      ],
      [
        'api',
        {
          ...PRODUCTION,
          ...Object.fromEntries(
            ['SECRETS_ENCRYPTION_KEY', 'SESSION_SECRET', 'API_KEY_PEPPER'].map((k) => [k, example[k]]),
          ),
        },
      ],
      [
        'worker',
        { ...PRODUCTION, SESSION_SECRET: example['SESSION_SECRET'], WORKER_ROLES: 'bad-secret-value-123' },
      ],
    ];
    for (const [kind, env] of attempts) {
      let error: ConfigError | undefined;
      try {
        loadConfig(kind as 'api', env);
      } catch (e) {
        if (e instanceof ConfigError) error = e;
      }
      expect(error, `${kind} attempt should fail`).toBeInstanceOf(ConfigError);
      const printed = `${error?.message ?? ''} ${JSON.stringify(error?.issues)}`;
      for (const sentinel of SENTINELS) expect(printed).not.toContain(sentinel);
      expect(error?.issues.length).toBeGreaterThan(0);
    }
  });

  it('lists variable names in the message', () => {
    expect(() => loadConfig('script', {})).toThrow('Invalid script configuration: DATABASE_URL');
  });
});

describe('frozen result', () => {
  it('throws when top-level, nested or array values are changed', () => {
    const cfg = loadConfig('api', example);
    const top: { dataDir: string } = cfg;
    const http: { port: number } = cfg.http;
    const regions: string[] = cfg.aws.allowedRegions;
    expect(() => {
      top.dataDir = 'elsewhere';
    }).toThrow(TypeError);
    expect(() => {
      http.port = 1;
    }).toThrow(TypeError);
    expect(() => regions.push('us-east-1')).toThrow(TypeError);
    expect(cfg.http.port).toBe(4000);
  });

  it('freezes the worker roles array too', () => {
    const roles: string[] = loadConfig('worker', example).worker.roles;
    expect(() => roles.push('x')).toThrow(TypeError);
  });
});
