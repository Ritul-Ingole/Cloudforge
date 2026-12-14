import { createFakeClock, newId, sha256Hex, createLogger } from '@cloudforge/core';
import type { Db } from '@cloudforge/db';
import { describe, expect, it } from 'vitest';
import { createSessionService } from '../src/index.js';

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const SECRET = Buffer.from('unit-test-session-secret-32-bytes!!');

type Row = {
  id: string;
  userId: string;
  tokenHash: string;
  lastSeenAt: Date;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
  revokedAt: Date | null;
};

/** In-memory stand-in for the two repositories the service uses; counts `touch` calls. */
function setup() {
  const clock = createFakeClock('2027-01-05T10:00:00.000Z');
  const rows = new Map<string, Row>();
  const stats = { touches: 0 };
  const userId = newId();
  const sessions = {
    create: (input: Omit<Row, 'id' | 'revokedAt'>): Promise<Row> => {
      const row = { id: newId(), revokedAt: null, ...input };
      rows.set(row.tokenHash, row);
      return Promise.resolve(row);
    },
    findByTokenHash: (hash: string): Promise<Row | null> => Promise.resolve(rows.get(hash) ?? null),
    touch: (id: string, patch: { lastSeenAt: Date; idleExpiresAt: Date }): Promise<Row | null> => {
      stats.touches += 1;
      const row = [...rows.values()].find((r) => r.id === id);
      if (row === undefined) return Promise.resolve(null);
      Object.assign(row, patch);
      return Promise.resolve(row);
    },
    revoke: (id: string, at: Date): Promise<boolean> => {
      const row = [...rows.values()].find((r) => r.id === id);
      if (row === undefined || row.revokedAt !== null) return Promise.resolve(false);
      row.revokedAt = at;
      return Promise.resolve(true);
    },
  };
  const users = { findById: (id: string) => Promise.resolve(id === userId ? { id, isDevUser: true } : null) };
  // The service only uses db.global.sessions and db.global.users; the rest of Db is not needed here.
  const db = { global: { sessions, users } } as unknown as Db;
  const service = createSessionService({
    db,
    clock,
    logger: createLogger({ service: 'script', level: 'silent' }),
    ids: { newId },
    sessionSecret: SECRET,
  });
  return { clock, rows, stats, userId, service };
}

const META = { ip: '127.0.0.1', userAgent: null };

describe('createSessionService', () => {
  it('stores only the SHA-256 hash of the token and sets 12 h idle and 7 d absolute expiry', async () => {
    const { service, rows, userId, clock } = setup();
    const created = await service.create(userId, META);
    const row = [...rows.values()][0];
    expect(row?.tokenHash).toBe(sha256Hex(created.token));
    expect(JSON.stringify([...rows.values()])).not.toContain(created.token);
    expect(row?.idleExpiresAt.getTime()).toBe(clock.now().getTime() + 12 * HOUR_MS);
    expect(created.absoluteExpiresAt.getTime()).toBe(clock.now().getTime() + 7 * 24 * HOUR_MS);
  });

  it('validates a fresh session and reports unknown tokens', async () => {
    const { service, userId } = setup();
    const created = await service.create(userId, META);
    const ok = await service.validate(created.token);
    expect(ok).toMatchObject({ ok: true, sessionId: created.sessionId, userId, isDevUser: true });
    expect(await service.validate('not-a-token')).toEqual({ ok: false, reason: 'unknown' });
  });

  it('expires after 12 h without activity but not one minute earlier', async () => {
    const { service, userId, clock } = setup();
    const created = await service.create(userId, META);
    clock.advance(12 * HOUR_MS - MINUTE_MS);
    expect((await service.validate(created.token)).ok).toBe(true);
    clock.advance(12 * HOUR_MS);
    expect(await service.validate(created.token)).toEqual({ ok: false, reason: 'expired' });
  });

  it('slides the idle expiry, at most once per 5 minutes', async () => {
    const { service, userId, clock, stats, rows } = setup();
    const created = await service.create(userId, META);
    clock.advance(4 * MINUTE_MS);
    await service.validate(created.token);
    expect(stats.touches).toBe(0);
    clock.advance(MINUTE_MS);
    await service.validate(created.token);
    expect(stats.touches).toBe(1);
    expect([...rows.values()][0]?.idleExpiresAt.getTime()).toBe(clock.now().getTime() + 12 * HOUR_MS);
    clock.advance(MINUTE_MS);
    await service.validate(created.token);
    expect(stats.touches).toBe(1);
  });

  it('expires at 7 d despite continuous activity', async () => {
    const { service, userId, clock } = setup();
    const created = await service.create(userId, META);
    for (let i = 0; i < 27; i += 1) {
      clock.advance(6 * HOUR_MS);
      expect((await service.validate(created.token)).ok).toBe(true);
    }
    clock.advance(6 * HOUR_MS);
    expect(await service.validate(created.token)).toEqual({ ok: false, reason: 'expired' });
  });

  it('rejects a revoked session', async () => {
    const { service, userId } = setup();
    const created = await service.create(userId, META);
    await service.revoke(created.sessionId);
    expect(await service.validate(created.token)).toEqual({ ok: false, reason: 'revoked' });
  });
});

describe('CSRF tokens', () => {
  it('is deterministic per session and differs across sessions', () => {
    const { service } = setup();
    const a = newId();
    const b = newId();
    expect(service.csrfTokenFor(a)).toBe(service.csrfTokenFor(a));
    expect(service.csrfTokenFor(a)).not.toBe(service.csrfTokenFor(b));
  });

  it('accepts only the exact token for the session', () => {
    const { service } = setup();
    const a = newId();
    const token = service.csrfTokenFor(a);
    expect(service.verifyCsrf(a, token)).toBe(true);
    expect(service.verifyCsrf(a, undefined)).toBe(false);
    expect(service.verifyCsrf(a, '')).toBe(false);
    expect(service.verifyCsrf(a, token.slice(0, -1))).toBe(false);
    expect(service.verifyCsrf(a, `${token}x`)).toBe(false);
    expect(service.verifyCsrf(a, service.csrfTokenFor(newId()))).toBe(false);
  });
});
