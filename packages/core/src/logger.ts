import { createRequire } from 'node:module';
import pino from 'pino';
import type { DestinationStream, Logger as PinoLogger } from 'pino';

/** Structured logger type used across CloudForge. */
export type Logger = PinoLogger;

/**
 * Paths redacted from every log record. The `*.name` entries match one level down, as SECURITY_RULES section 2
 * lists them. The plain `password`, `secret`, `token` and `privateKey` entries cover the same fields at the top
 * level of a record. `value` is not listed at the top level.
 *
 * @see docs/security/SECURITY_RULES.md#2-product-security-baseline-code-rules
 */
export const REDACT_PATHS: readonly string[] = [
  'req.headers.authorization',
  'req.headers.cookie',
  '*.password',
  '*.secret',
  '*.token',
  '*.value',
  '*.privateKey',
  'password',
  'secret',
  'token',
  'privateKey',
];

type LoggerOptions = {
  service: 'api' | 'worker' | 'script';
  level?: string;
  version?: string;
  env?: string;
  pretty?: boolean;
  /** Extra fields added to every record (for example `traceId` and `spanId` from the active span). */
  mixin?: () => Record<string, unknown>;
};

function prettyAvailable(): boolean {
  try {
    createRequire(import.meta.url).resolve('pino-pretty');
    return true;
  } catch {
    return false;
  }
}

/**
 * Same as {@link createLogger} but writes to the given destination and never uses pretty output.
 * Internal: used by tests to capture log lines; not exported from the package entry point.
 */
export function createLoggerWithDestination(opts: LoggerOptions, destination: DestinationStream): Logger {
  return pino(buildOptions(opts), destination);
}

function buildOptions(opts: LoggerOptions): pino.LoggerOptions {
  return {
    level: opts.level ?? 'info',
    base: { service: opts.service, version: opts.version, env: opts.env },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: [...REDACT_PATHS], censor: '[REDACTED]' },
    ...(opts.mixin === undefined ? {} : { mixin: opts.mixin }),
  };
}

/**
 * Creates the JSON logger (one line per record on stdout) with base fields `service`, `version`
 * and `env`, ISO timestamps and redaction of {@link REDACT_PATHS}. `pretty` uses `pino-pretty`
 * only when it is installed and falls back to JSON otherwise.
 *
 * @see docs/operations/OBSERVABILITY.md#1-logs
 */
export function createLogger(opts: LoggerOptions): Logger {
  const options = buildOptions(opts);
  if (opts.pretty === true && prettyAvailable()) {
    return pino({ ...options, transport: { target: 'pino-pretty' } });
  }
  return pino(options);
}
