import { describe, expect, it } from 'vitest';
import { AppError } from '@cloudforge/core';
import { TARGET_KINDS } from '@cloudforge/contracts';
import { connectionValue, generatedPasswordKey } from '../src/connections.js';
import { component } from './stages/helpers.js';

const db = component('db', { type: 'postgres' });
const api = component('api', { port: 8080 });
const consumer = { component: 'api', envVar: 'DATABASE_URL' };

describe('connectionValue', () => {
  it.each([
    ['simulated', 'db', 'http://api:8080'],
    ['local_docker', 'db', 'http://api:8080'],
    ['aws', 'localhost', 'http://localhost:8080'],
  ] as const)('%s: host %s and internalUrl %s', (kind, host, url) => {
    expect(connectionValue(kind, db, 'host')).toEqual({ plain: host });
    expect(connectionValue(kind, api, 'internalUrl')).toEqual({ plain: url });
  });

  it.each(TARGET_KINDS)('%s: plain values for port, database and user', (kind) => {
    expect(connectionValue(kind, db, 'port')).toEqual({ plain: '5432' });
    expect(connectionValue(kind, db, 'database')).toEqual({ plain: 'app' });
    expect(connectionValue(kind, db, 'user')).toEqual({ plain: 'app' });
  });

  it.each(TARGET_KINDS)('%s: the password and connection URL are secret keys, never values', (kind) => {
    expect(connectionValue(kind, db, 'password')).toEqual({ secretKey: 'env:pg-db-password' });
    expect(generatedPasswordKey('db')).toBe('env:pg-db-password');
    expect(connectionValue(kind, db, 'connectionUrl', consumer)).toEqual({
      secretKey: 'env:conn-api-DATABASE_URL',
    });
  });

  it('throws an INTERNAL AppError for connectionUrl without a consumer', () => {
    expect(() => connectionValue('local_docker', db, 'connectionUrl')).toThrow(AppError);
    try {
      connectionValue('local_docker', db, 'connectionUrl');
    } catch (error) {
      expect((error as AppError).code).toBe('INTERNAL');
    }
  });

  it('throws an INTERNAL AppError for an output the type does not offer', () => {
    for (const [c, output] of [
      [api, 'connectionUrl'],
      [db, 'internalUrl'],
      [db, 'nope'],
    ] as const) {
      expect(() => connectionValue('aws', c, output, consumer)).toThrow(AppError);
    }
  });
});
