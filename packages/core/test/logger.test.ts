import { describe, expect, it } from 'vitest';
import { REDACT_PATHS, createLogger, createLoggerWithDestination } from '../src/logger.js';

function capture(opts: Parameters<typeof createLoggerWithDestination>[0]) {
  const lines: string[] = [];
  const logger = createLoggerWithDestination(opts, {
    write(chunk: string) {
      lines.push(chunk);
    },
  });
  const records = (): Record<string, unknown>[] =>
    lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { logger, records };
}

describe('createLogger', () => {
  it('adds the fields of an optional mixin to every record', () => {
    let n = 0;
    const { logger, records } = capture({
      service: 'api',
      mixin: () => ({ traceId: 'a'.repeat(32), spanId: String((n += 1)).padStart(16, '0') }),
    });
    logger.info('one');
    logger.info('two');
    expect(records().map((r) => [r['traceId'], r['spanId']])).toEqual([
      ['a'.repeat(32), '0000000000000001'],
      ['a'.repeat(32), '0000000000000002'],
    ]);
  });

  it('writes JSON lines with service, version, env, ISO time and message', () => {
    const { logger, records } = capture({ service: 'api', version: '1.2.3', env: 'test' });
    logger.info('hello');
    const [record] = records();
    expect(record).toMatchObject({ service: 'api', version: '1.2.3', env: 'test', msg: 'hello', level: 30 });
    expect(String(record?.['time'])).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('omits version and env when they are not provided', () => {
    const { logger, records } = capture({ service: 'worker' });
    logger.info('hello');
    const [record] = records();
    expect(record).toMatchObject({ service: 'worker' });
    expect(record).not.toHaveProperty('version');
    expect(record).not.toHaveProperty('env');
  });

  it('honours the level option', () => {
    const { logger, records } = capture({ service: 'script', level: 'warn' });
    logger.info('hidden');
    logger.warn('shown');
    expect(records().map((r) => r['msg'])).toEqual(['shown']);
  });

  it('redacts authorization and cookie headers', () => {
    const { logger, records } = capture({ service: 'api' });
    logger.info(
      { req: { headers: { authorization: 'Bearer abc', cookie: 'sid=1', accept: 'json' } } },
      'req',
    );
    const [record] = records();
    expect(record?.['req']).toEqual({
      headers: { authorization: '[REDACTED]', cookie: '[REDACTED]', accept: 'json' },
    });
  });

  it('redacts password, secret, token, value and privateKey fields one level deep', () => {
    const { logger, records } = capture({ service: 'api' });
    logger.info(
      { user: { password: 'p', secret: 's', token: 't', value: 'v', privateKey: 'k', name: 'visible' } },
      'login',
    );
    const [record] = records();
    expect(record?.['user']).toEqual({
      password: '[REDACTED]',
      secret: '[REDACTED]',
      token: '[REDACTED]',
      value: '[REDACTED]',
      privateKey: '[REDACTED]',
      name: 'visible',
    });
    expect(JSON.stringify(record)).not.toMatch(/"(p|s|t|v|k)"/);
  });

  it('redacts password, secret, token and privateKey fields at the top level of a record', () => {
    const { logger, records } = capture({ service: 'api' });
    logger.info({ password: 'p', secret: 's', token: 't', privateKey: 'k', name: 'visible' }, 'login');
    const [record] = records();
    expect(record).toMatchObject({
      password: '[REDACTED]',
      secret: '[REDACTED]',
      token: '[REDACTED]',
      privateKey: '[REDACTED]',
      name: 'visible',
    });
    expect(JSON.stringify(record)).not.toMatch(/"(p|s|t|k)"/);
  });

  it('lists exactly the documented redaction paths', () => {
    expect(REDACT_PATHS).toEqual([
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
    ]);
  });

  it('falls back to JSON output when pretty is requested but pino-pretty is not installed', () => {
    const logger = createLogger({ service: 'script', pretty: true, level: 'silent' });
    expect(typeof logger.info).toBe('function');
    expect(logger.level).toBe('silent');
  });
});
