import os from 'node:os';
import path from 'node:path';

// Public dev-only placeholder secrets, identical to .env.example. They are refused in production.
const DEV_SECRETS_ENCRYPTION_KEY = 'Y2xvdWRmb3JnZS1sb2NhbC1kZXYtc2VjcmV0cy1rZXk=';
const DEV_SESSION_SECRET = 'Y2xvdWRmb3JnZS1sb2NhbC1kZXYtc2Vzc2lvbi1rZXk=';
const DEV_API_KEY_PEPPER = 'Y2xvdWRmb3JnZS1sb2NhbC1kZXYtYXBpa2V5cGVwcHI=';

/**
 * A complete test environment for `loadConfig`: `NODE_ENV=test`, the mock AI provider, simulator
 * faults on, relaxed rate limits and the dev placeholder secrets. It never reads the developer's
 * `.env` or `process.env`. `DATABASE_URL` points at a database that does not exist, so a test that
 * forgets to pass its own URL fails loudly instead of touching the dev database.
 *
 * @see docs/specs/CONFIGURATION.md#3-test-configuration
 */
export function testConfig(overrides: Partial<Record<string, string>> = {}): NodeJS.ProcessEnv {
  const base: Record<string, string> = {
    NODE_ENV: 'test',
    LOG_LEVEL: 'warn',
    DATABASE_URL: 'postgresql://cloudforge:cloudforge@localhost:5432/cloudforge_test_unset',
    CF_DATA_DIR: path.join(os.tmpdir(), 'cloudforge-test'),
    SECRETS_ENCRYPTION_KEY: DEV_SECRETS_ENCRYPTION_KEY,
    SESSION_SECRET: DEV_SESSION_SECRET,
    API_KEY_PEPPER: DEV_API_KEY_PEPPER,
    API_PORT: '4000',
    API_PUBLIC_URL: 'http://localhost:4000',
    WEB_ORIGIN: 'http://localhost:3000',
    NEXT_PUBLIC_API_URL: 'http://localhost:4000',
    COOKIE_SECURE: 'false',
    AUTH_DEV_LOGIN_ENABLED: 'true',
    FIXTURE_REPOS_ENABLED: 'true',
    FIXTURE_REPOS_DIR: './fixtures/repos',
    LOCAL_DOCKER_ENABLED: 'false',
    GITHUB_APP_ENABLED: 'false',
    AI_PROVIDER: 'mock',
    AI_LIVE_CALLS_ENABLED: 'false',
    QUEUE_ENDPOINT: 'http://localhost:9324',
    QUEUE_REGION: 'ap-south-1',
    QUEUE_URL_OPERATIONS: 'http://localhost:9324/000000000000/cloudforge-operations',
    QUEUE_URL_OPERATIONS_DLQ: 'http://localhost:9324/000000000000/cloudforge-operations-dlq',
    WORKER_ROLES: 'consumer,relay,scheduler,dispatcher',
    WORKER_CONCURRENCY: '2',
    TERRAFORM_BIN: 'terraform',
    CF_AWS_LIVE_ENABLED: 'false',
    AWS_ALLOWED_ACCOUNT_IDS: '',
    AWS_ALLOWED_REGIONS: 'ap-south-1',
    SIMULATOR_FAULTS_ENABLED: 'true',
    RATE_LIMIT_MULTIPLIER: '100',
  };
  const env: NodeJS.ProcessEnv = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}
