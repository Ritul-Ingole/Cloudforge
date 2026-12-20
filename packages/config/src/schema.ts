import { z } from 'zod';
import { DEV_PLACEHOLDER_SECRETS } from './placeholders.js';

export type ProcessKind = 'api' | 'worker' | 'script';

export type ApiConfig = {
  nodeEnv: 'development' | 'test' | 'production';
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  database: { url: string; poolSize: number };
  dataDir: string;
  secrets: {
    encryptionKey: Buffer;
    encryptionKeyVersion: number;
    sessionSecret: Buffer;
    apiKeyPepper: Buffer;
  };
  http: {
    port: number;
    publicUrl: string;
    webOrigin: string;
    cookieSecure: boolean;
    sseMaxConnections: number;
  };
  auth: { devLoginEnabled: boolean };
  rateLimit: { enabled: boolean; multiplier: number };
  fixtures: { enabled: boolean; dir: string };
  localDocker: { enabled: boolean; dockerHost: string | null };
  github:
    | { enabled: false }
    | {
        enabled: true;
        appId: string;
        slug: string;
        clientId: string;
        clientSecret: string;
        privateKeyPem: string;
        webhookSecret: string;
      };
  webhooks: { allowLocalhost: boolean };
  ai: {
    provider: 'disabled' | 'mock' | 'bedrock';
    liveCallsEnabled: boolean;
    bedrock: { region: string; modelId: string } | null;
    maxDailyCostUsd: string;
    priceInputPer1kUsd: string;
    priceOutputPer1kUsd: string;
    storeTranscripts: boolean;
  };
  lifecycle: { approvalTtlMinutes: number; planExecutionTtlHours: number };
  queue: { endpoint: string | null; region: string; operationsUrl: string };
  aws: { allowedAccountIds: string[]; allowedRegions: string[] };
  simulatorFaultsEnabled: boolean;
  otel: { endpoint: string | null; serviceName: string };
};

export type WorkerConfig = Omit<ApiConfig, 'http' | 'auth' | 'rateLimit'> & {
  worker: {
    roles: ('consumer' | 'relay' | 'scheduler' | 'dispatcher')[];
    concurrency: number;
    shutdownGraceSeconds: number;
  };
  queue: ApiConfig['queue'] & { dlqUrl: string };
  terraformBin: string;
  awsLiveEnabled: boolean;
  apiPublicUrl: string;
};

export type ScriptConfig = {
  nodeEnv: ApiConfig['nodeEnv'];
  database: ApiConfig['database'];
  dataDir: string;
};

// ---- Defaults (CONFIGURATION.md §1). Applied before validation, so fragments below only validate. ----

const SCRIPT_DEFAULTS = {
  NODE_ENV: 'development',
  DATABASE_POOL_SIZE: '10',
  CF_DATA_DIR: './.cloudforge/data',
};

const SHARED_DEFAULTS = {
  ...SCRIPT_DEFAULTS,
  LOG_LEVEL: 'info',
  SECRETS_ENCRYPTION_KEY_VERSION: '1',
  API_PUBLIC_URL: 'http://localhost:4000',
  FIXTURE_REPOS_ENABLED: 'false',
  FIXTURE_REPOS_DIR: './fixtures/repos',
  LOCAL_DOCKER_ENABLED: 'false',
  GITHUB_APP_ENABLED: 'false',
  WEBHOOK_ALLOW_LOCALHOST: 'false',
  AI_PROVIDER: 'mock',
  AI_LIVE_CALLS_ENABLED: 'false',
  AI_MAX_DAILY_COST_USD: '1.00',
  AI_PRICE_INPUT_PER_1K_USD: '0',
  AI_PRICE_OUTPUT_PER_1K_USD: '0',
  AI_STORE_TRANSCRIPTS: 'false',
  APPROVAL_TTL_MINUTES: '60',
  PLAN_EXECUTION_TTL_HOURS: '24',
  QUEUE_REGION: 'ap-south-1',
  SIMULATOR_FAULTS_ENABLED: 'false',
  AWS_ALLOWED_REGIONS: 'ap-south-1',
};

export const DEFAULTS: Record<ProcessKind, Record<string, string>> = {
  script: SCRIPT_DEFAULTS,
  api: {
    ...SHARED_DEFAULTS,
    API_PORT: '4000',
    WEB_ORIGIN: 'http://localhost:3000',
    COOKIE_SECURE: 'false',
    AUTH_DEV_LOGIN_ENABLED: 'false',
    RATE_LIMIT_ENABLED: 'true',
    RATE_LIMIT_MULTIPLIER: '1',
    SSE_MAX_CONNECTIONS: '200',
    OTEL_SERVICE_NAME: 'cloudforge-api',
  },
  worker: {
    ...SHARED_DEFAULTS,
    WORKER_ROLES: 'consumer,relay,scheduler,dispatcher',
    WORKER_CONCURRENCY: '2',
    WORKER_SHUTDOWN_GRACE_SECONDS: '100',
    TERRAFORM_BIN: 'terraform',
    CF_AWS_LIVE_ENABLED: 'false',
    OTEL_SERVICE_NAME: 'cloudforge-worker',
  },
};

// ---- Fragments. Every message is static: a value must never reach an error. ----

const e = (error: string) => ({ error });
const text = z.string(e('is required')).min(1, e('is required'));
const bool = z.enum(['true', 'false'], e('must be true or false')).transform((v) => v === 'true');

const int = (min: number, max: number) => {
  const reason = `must be an integer between ${String(min)} and ${String(max)}`;
  return z
    .string(e('is required'))
    .regex(/^\d+$/, e(reason))
    .transform(Number)
    .refine((n) => n >= min && n <= max, e(reason));
};

const decimal = z.string(e('is required')).regex(/^\d+(\.\d+)?$/, e('must be a non-negative decimal'));

const httpUrl = (reason = 'must be an http(s) URL') =>
  z
    .string(e('is required'))
    .refine((u) => URL.canParse(u) && /^https?:$/.test(new URL(u).protocol), e(reason));

const base64 = (bytes: { exact: number } | { min: number }) => {
  const reason =
    'exact' in bytes
      ? `must be base64 of ${String(bytes.exact)} bytes`
      : `must be base64 of at least ${String(bytes.min)} bytes`;
  return z
    .string(e('is required'))
    .refine((s) => /^[A-Za-z0-9+/]+={0,2}$/.test(s) && s.length % 4 === 0, e(reason))
    .transform((s) => Buffer.from(s, 'base64'))
    .refine((b) => ('exact' in bytes ? b.length === bytes.exact : b.length >= bytes.min), e(reason));
};

const csv = <T extends z.ZodType<unknown, string>>(item: T) =>
  z
    .string()
    .transform((s) =>
      s
        .split(',')
        .map((x) => x.trim())
        .filter((x) => x !== ''),
    )
    .pipe(z.array(item));

const region = z.string(e('is required')).regex(/^[a-z]{2}(-[a-z]+)+-\d$/, e('must be an AWS region'));
const ROLES = ['consumer', 'relay', 'scheduler', 'dispatcher'] as const;

const scriptShape = {
  NODE_ENV: z.enum(['development', 'test', 'production'], e('must be development, test or production')),
  DATABASE_URL: z
    .string(e('is required'))
    .refine((u) => u.startsWith('postgresql://') && URL.canParse(u), e('must be a postgresql:// URL')),
  DATABASE_POOL_SIZE: int(1, 50),
  CF_DATA_DIR: text,
};

const sharedShape = {
  ...scriptShape,
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error'], e('must be debug, info, warn or error')),
  SECRETS_ENCRYPTION_KEY: base64({ exact: 32 }),
  SECRETS_ENCRYPTION_KEY_VERSION: int(1, 2_147_483_647),
  SESSION_SECRET: base64({ min: 32 }),
  API_KEY_PEPPER: base64({ min: 32 }),
  API_PUBLIC_URL: httpUrl(),
  FIXTURE_REPOS_ENABLED: bool,
  FIXTURE_REPOS_DIR: text,
  LOCAL_DOCKER_ENABLED: bool,
  /** Optional Docker socket for local_docker, for example unix:///Users/you/.docker/run/docker.sock. */
  DOCKER_HOST: text.optional(),
  GITHUB_APP_ENABLED: bool,
  GITHUB_APP_ID: z.string().regex(/^\d+$/, e('must be numeric')).optional(),
  GITHUB_APP_SLUG: text.optional(),
  GITHUB_APP_CLIENT_ID: text.optional(),
  GITHUB_APP_CLIENT_SECRET: text.optional(),
  GITHUB_APP_PRIVATE_KEY_BASE64: text.optional(),
  GITHUB_WEBHOOK_SECRET: z.string().min(20, e('must be at least 20 characters')).optional(),
  WEBHOOK_ALLOW_LOCALHOST: bool,
  AI_PROVIDER: z.enum(['disabled', 'mock', 'bedrock'], e('must be disabled, mock or bedrock')),
  AI_LIVE_CALLS_ENABLED: bool,
  BEDROCK_REGION: region.optional(),
  BEDROCK_MODEL_ID: text.optional(),
  AI_MAX_DAILY_COST_USD: decimal,
  AI_PRICE_INPUT_PER_1K_USD: decimal,
  AI_PRICE_OUTPUT_PER_1K_USD: decimal,
  AI_STORE_TRANSCRIPTS: bool,
  APPROVAL_TTL_MINUTES: int(5, 1440),
  PLAN_EXECUTION_TTL_HOURS: int(1, 72),
  QUEUE_ENDPOINT: httpUrl().optional(),
  QUEUE_REGION: text,
  QUEUE_URL_OPERATIONS: httpUrl(),
  SIMULATOR_FAULTS_ENABLED: bool,
  AWS_ALLOWED_ACCOUNT_IDS: csv(z.string().regex(/^\d{12}$/, e('must be 12-digit account IDs'))).optional(),
  AWS_ALLOWED_REGIONS: csv(region),
  OTEL_EXPORTER_OTLP_ENDPOINT: httpUrl().optional(),
  OTEL_SERVICE_NAME: text,
};

const apiShape = {
  ...sharedShape,
  API_PORT: int(1, 65_535),
  WEB_ORIGIN: httpUrl().refine((o) => new URL(o).origin === o, e('must be an origin without a path')),
  COOKIE_SECURE: bool,
  AUTH_DEV_LOGIN_ENABLED: bool,
  RATE_LIMIT_ENABLED: bool,
  RATE_LIMIT_MULTIPLIER: z
    .string(e('is required'))
    .regex(/^\d+(\.\d+)?$/, e('must be a number between 1 and 1000'))
    .transform(Number)
    .refine((n) => n >= 1 && n <= 1000, e('must be a number between 1 and 1000')),
  SSE_MAX_CONNECTIONS: int(1, 2000),
};

const workerShape = {
  ...sharedShape,
  WORKER_ROLES: csv(z.enum(ROLES, e('must list only consumer, relay, scheduler, dispatcher'))),
  WORKER_CONCURRENCY: int(1, 8),
  WORKER_SHUTDOWN_GRACE_SECONDS: int(10, 600),
  QUEUE_URL_OPERATIONS_DLQ: httpUrl(),
  TERRAFORM_BIN: text,
  CF_AWS_LIVE_ENABLED: bool,
};

// ---- Builders: cross-field rules, production refusals, then the nested config objects. ----

type Bad = (variable: string, reason: string) => void;
type Shared = z.output<z.ZodObject<typeof sharedShape>>;
type ApiFlat = z.output<z.ZodObject<typeof apiShape>>;
type WorkerFlat = z.output<z.ZodObject<typeof workerShape>>;

/** Narrows an object whose values may be undefined once every value is known to be defined. */
function allDefined<T extends Record<string, unknown>>(o: T): o is { [K in keyof T]-?: NonNullable<T[K]> } {
  return Object.values(o).every((x) => x !== undefined);
}

function buildScript(v: z.output<z.ZodObject<typeof scriptShape>>): ScriptConfig {
  return {
    nodeEnv: v.NODE_ENV,
    database: { url: v.DATABASE_URL, poolSize: v.DATABASE_POOL_SIZE },
    dataDir: v.CF_DATA_DIR,
  };
}

function buildBase(v: Shared, bad: Bad): Omit<ApiConfig, 'http' | 'auth' | 'rateLimit'> {
  let github: ApiConfig['github'] = { enabled: false };
  if (v.GITHUB_APP_ENABLED) {
    const g = {
      appId: v.GITHUB_APP_ID,
      slug: v.GITHUB_APP_SLUG,
      clientId: v.GITHUB_APP_CLIENT_ID,
      clientSecret: v.GITHUB_APP_CLIENT_SECRET,
      privateKeyPem:
        v.GITHUB_APP_PRIVATE_KEY_BASE64 === undefined
          ? undefined
          : Buffer.from(v.GITHUB_APP_PRIVATE_KEY_BASE64, 'base64').toString('utf8'),
      webhookSecret: v.GITHUB_WEBHOOK_SECRET,
    };
    const names = {
      appId: 'GITHUB_APP_ID',
      slug: 'GITHUB_APP_SLUG',
      clientId: 'GITHUB_APP_CLIENT_ID',
      clientSecret: 'GITHUB_APP_CLIENT_SECRET',
      privateKeyPem: 'GITHUB_APP_PRIVATE_KEY_BASE64',
      webhookSecret: 'GITHUB_WEBHOOK_SECRET',
    } as const;
    for (const key of Object.keys(names) as (keyof typeof names)[]) {
      if (g[key] === undefined) bad(names[key], 'is required when GITHUB_APP_ENABLED=true');
    }
    if (g.privateKeyPem !== undefined && !g.privateKeyPem.startsWith('-----BEGIN')) {
      bad(names.privateKeyPem, 'must be a base64-encoded PEM');
    }
    if (allDefined(g)) github = { enabled: true, ...g };
  }

  let bedrock: ApiConfig['ai']['bedrock'] = null;
  if (v.AI_PROVIDER === 'bedrock') {
    if (!v.AI_LIVE_CALLS_ENABLED) bad('AI_LIVE_CALLS_ENABLED', 'must be true when AI_PROVIDER=bedrock');
    if (v.BEDROCK_REGION === undefined) bad('BEDROCK_REGION', 'is required when AI_PROVIDER=bedrock');
    if (v.BEDROCK_MODEL_ID === undefined) bad('BEDROCK_MODEL_ID', 'is required when AI_PROVIDER=bedrock');
    const b = { region: v.BEDROCK_REGION, modelId: v.BEDROCK_MODEL_ID };
    if (allDefined(b)) bedrock = b;
  }

  if (v.NODE_ENV === 'production') {
    if (v.AI_STORE_TRANSCRIPTS) bad('AI_STORE_TRANSCRIPTS', 'must be false when NODE_ENV=production');
    if (v.WEBHOOK_ALLOW_LOCALHOST) bad('WEBHOOK_ALLOW_LOCALHOST', 'must be false when NODE_ENV=production');
    if (v.SIMULATOR_FAULTS_ENABLED) bad('SIMULATOR_FAULTS_ENABLED', 'must be false when NODE_ENV=production');
    const placeholders = DEV_PLACEHOLDER_SECRETS.map((p) => Buffer.from(p, 'base64'));
    for (const name of ['SECRETS_ENCRYPTION_KEY', 'SESSION_SECRET', 'API_KEY_PEPPER'] as const) {
      if (placeholders.some((p) => p.equals(v[name]))) bad(name, 'uses a public development placeholder');
    }
  }

  return {
    nodeEnv: v.NODE_ENV,
    logLevel: v.LOG_LEVEL,
    database: buildScript(v).database,
    dataDir: v.CF_DATA_DIR,
    secrets: {
      encryptionKey: v.SECRETS_ENCRYPTION_KEY,
      encryptionKeyVersion: v.SECRETS_ENCRYPTION_KEY_VERSION,
      sessionSecret: v.SESSION_SECRET,
      apiKeyPepper: v.API_KEY_PEPPER,
    },
    fixtures: { enabled: v.FIXTURE_REPOS_ENABLED, dir: v.FIXTURE_REPOS_DIR },
    localDocker: { enabled: v.LOCAL_DOCKER_ENABLED, dockerHost: v.DOCKER_HOST ?? null },
    github,
    webhooks: { allowLocalhost: v.WEBHOOK_ALLOW_LOCALHOST },
    ai: {
      provider: v.AI_PROVIDER,
      liveCallsEnabled: v.AI_LIVE_CALLS_ENABLED,
      bedrock,
      maxDailyCostUsd: v.AI_MAX_DAILY_COST_USD,
      priceInputPer1kUsd: v.AI_PRICE_INPUT_PER_1K_USD,
      priceOutputPer1kUsd: v.AI_PRICE_OUTPUT_PER_1K_USD,
      storeTranscripts: v.AI_STORE_TRANSCRIPTS,
    },
    lifecycle: {
      approvalTtlMinutes: v.APPROVAL_TTL_MINUTES,
      planExecutionTtlHours: v.PLAN_EXECUTION_TTL_HOURS,
    },
    queue: {
      endpoint: v.QUEUE_ENDPOINT ?? null,
      region: v.QUEUE_REGION,
      operationsUrl: v.QUEUE_URL_OPERATIONS,
    },
    aws: { allowedAccountIds: v.AWS_ALLOWED_ACCOUNT_IDS ?? [], allowedRegions: v.AWS_ALLOWED_REGIONS },
    simulatorFaultsEnabled: v.SIMULATOR_FAULTS_ENABLED,
    otel: { endpoint: v.OTEL_EXPORTER_OTLP_ENDPOINT ?? null, serviceName: v.OTEL_SERVICE_NAME },
  };
}

function buildApi(v: ApiFlat, bad: Bad): ApiConfig {
  if (v.NODE_ENV === 'production') {
    if (v.AUTH_DEV_LOGIN_ENABLED) bad('AUTH_DEV_LOGIN_ENABLED', 'must be false when NODE_ENV=production');
    if (!v.COOKIE_SECURE) bad('COOKIE_SECURE', 'must be true when NODE_ENV=production');
  }
  return {
    ...buildBase(v, bad),
    http: {
      port: v.API_PORT,
      publicUrl: v.API_PUBLIC_URL,
      webOrigin: v.WEB_ORIGIN,
      cookieSecure: v.COOKIE_SECURE,
      sseMaxConnections: v.SSE_MAX_CONNECTIONS,
    },
    auth: { devLoginEnabled: v.AUTH_DEV_LOGIN_ENABLED },
    rateLimit: { enabled: v.RATE_LIMIT_ENABLED, multiplier: v.RATE_LIMIT_MULTIPLIER },
  };
}

function buildWorker(v: WorkerFlat, bad: Bad): WorkerConfig {
  const base = buildBase(v, bad);
  return {
    ...base,
    queue: { ...base.queue, dlqUrl: v.QUEUE_URL_OPERATIONS_DLQ },
    worker: {
      roles: v.WORKER_ROLES,
      concurrency: v.WORKER_CONCURRENCY,
      shutdownGraceSeconds: v.WORKER_SHUTDOWN_GRACE_SECONDS,
    },
    terraformBin: v.TERRAFORM_BIN,
    awsLiveEnabled: v.CF_AWS_LIVE_ENABLED,
    apiPublicUrl: v.API_PUBLIC_URL,
  };
}

/** Wraps a builder so issues it reports become Zod issues (path = the env variable) and abort the parse. */
function withIssues<I, O>(build: (v: I, bad: Bad) => O) {
  return (v: I, ctx: z.core.$RefinementCtx<I>): O => {
    const before = ctx.issues.length;
    const bad: Bad = (variable, reason) => {
      ctx.issues.push({ code: 'custom', message: reason, path: [variable], input: v });
    };
    const out = build(v, bad);
    return ctx.issues.length > before ? z.NEVER : out;
  };
}

export const ScriptConfigSchema = z.object(scriptShape).transform(buildScript);
export const ApiConfigSchema = z.object(apiShape).transform(withIssues(buildApi));
export const WorkerConfigSchema = z.object(workerShape).transform(withIssues(buildWorker));
