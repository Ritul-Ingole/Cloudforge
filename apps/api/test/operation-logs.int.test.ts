import { ErrorEnvelopeSchema, OperationLogsResponseSchema } from '@cloudforge/contracts';
import { newId } from '@cloudforge/core';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import type { Response } from 'supertest';
import { setupLifecycle } from './helpers/lifecycle.js';

const lc = await setupLifecycle('olg');
const { r, t, db } = lc;

afterAll(async () => {
  await r.close();
});

const errorCode = (res: Response): string => ErrorEnvelopeSchema.parse(res.body).error.code;
const logsPath = (operationId: string, query = '') => r.orgPath(`/operations/${operationId}/logs${query}`);
const page = (res: Response) => OperationLogsResponseSchema.parse(res.body);

/** An operation with `count` log lines: attempt 1 for the first half, attempt 2 for the rest. */
async function operationWithLogs(count: number): Promise<string> {
  const { envId } = await lc.simEnvironment();
  const operationId = newId();
  await db.operation.create({
    data: {
      id: operationId,
      organizationId: t.org.id,
      type: 'reconcile',
      status: 'succeeded',
      environmentId: envId,
      projectId: lc.project.id,
      requestedBy: 'system:test',
      maxAttempts: 3,
      correlationId: newId(),
    },
  });
  await db.operationLogLine.createMany({
    data: Array.from({ length: count }, (_, i) => ({
      organizationId: t.org.id,
      operationId,
      attemptNumber: i < count / 2 ? 1 : 2,
      seq: i + 1,
      ts: new Date(Date.UTC(2027, 0, 1, 0, 0, i)),
      level: (['debug', 'info', 'warn', 'error'] as const)[i % 4] ?? 'info',
      phase: i % 2 === 0 ? 'observe' : null,
      message: `line ${String(i + 1)}`,
    })),
  });
  return operationId;
}

describe('GET /operations/{id}/logs', () => {
  it('returns the lines oldest first as LogLineDto, with the defaults (afterSeq 0, limit 200)', async () => {
    const id = await operationWithLogs(6);
    const res = await t.viewer.agent.call('get', logsPath(id));
    expect(res.status).toBe(200);
    const body = page(res);
    expect(body.items.map((l) => l.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(body.items[0]).toEqual({
      seq: 1,
      ts: '2027-01-01T00:00:00.000Z',
      level: 'debug',
      phase: 'observe',
      attempt: 1,
      message: 'line 1',
    });
    expect(body.items[1]).toMatchObject({ phase: null, level: 'info' });
    expect(body.nextAfterSeq).toBeNull(); // not a full page
  });

  it('reads incrementally with afterSeq and limit; nextAfterSeq is the last seq of a full page', async () => {
    const id = await operationWithLogs(7);
    const seen: number[] = [];
    let after = 0;
    const cursors: (number | null)[] = [];
    for (let i = 0; i < 10; i += 1) {
      const res = await t.developer.agent.call('get', logsPath(id, `?afterSeq=${String(after)}&limit=3`));
      expect(res.status).toBe(200);
      const body = page(res);
      seen.push(...body.items.map((l) => l.seq));
      cursors.push(body.nextAfterSeq);
      if (body.nextAfterSeq === null) break;
      after = body.nextAfterSeq;
    }
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(cursors).toEqual([3, 6, null]);
  });

  it('a page that ends exactly at the last line still points on; the next page is empty with a null cursor', async () => {
    const id = await operationWithLogs(4);
    const first = page(await t.owner.agent.call('get', logsPath(id, '?limit=4')));
    expect(first.items).toHaveLength(4);
    expect(first.nextAfterSeq).toBe(4);
    const next = page(await t.owner.agent.call('get', logsPath(id, '?afterSeq=4&limit=4')));
    expect(next).toEqual({ items: [], nextAfterSeq: null });
  });

  it('filters by attempt', async () => {
    const id = await operationWithLogs(6);
    const one = page(await t.owner.agent.call('get', logsPath(id, '?attempt=1')));
    expect(one.items.map((l) => l.seq)).toEqual([1, 2, 3]);
    expect(one.items.every((l) => l.attempt === 1)).toBe(true);
    const two = page(await t.owner.agent.call('get', logsPath(id, '?attempt=2&afterSeq=4')));
    expect(two.items.map((l) => l.seq)).toEqual([5, 6]);
    const none = page(await t.owner.agent.call('get', logsPath(id, '?attempt=3')));
    expect(none.items).toEqual([]);
  });

  it('rejects out-of-range parameters with 400 VALIDATION_FAILED', async () => {
    const id = await operationWithLogs(2);
    for (const q of ['?limit=0', '?limit=501', '?afterSeq=-1', '?attempt=0', '?limit=abc', '?afterSeq=1.5']) {
      const res = await t.owner.agent.call('get', logsPath(id, q));
      expect(res.status, q).toBe(400);
      expect(errorCode(res)).toBe('VALIDATION_FAILED');
    }
    expect((await t.owner.agent.call('get', logsPath(id, '?limit=500'))).status).toBe(200);
  });

  it('answers 404 for an unknown operation', async () => {
    const res = await t.owner.agent.call('get', logsPath(newId()));
    expect(res.status).toBe(404);
    expect(errorCode(res)).toBe('NOT_FOUND');
  });

  it('T-SEC-01: a guessed operation id of another organization gives 404, and no line is returned', async () => {
    const id = await operationWithLogs(3);
    // The stranger is the owner of another organization and asks there for this operation id.
    const res = await t.stranger.agent.call('get', `/v1/orgs/${t.otherOrg.id}/operations/${id}/logs`);
    expect(res.status).toBe(404);
    expect(errorCode(res)).toBe('NOT_FOUND');
    expect(JSON.stringify(res.body)).not.toContain('line 1');
    // And the other organization's path is closed to members of this one.
    const closed = await t.owner.agent.call('get', `/v1/orgs/${t.otherOrg.id}/operations/${id}/logs`);
    expect(closed.status).toBe(404);
  });

  it('is readable with an API key (read scope) and refused without credentials', async () => {
    const id = await operationWithLogs(2);
    const secret = await t.apiKeySecret();
    const ok = await request(r.h.app).get(logsPath(id)).set('Authorization', `Bearer ${secret}`);
    expect(ok.status).toBe(200);
    expect(page(ok).items).toHaveLength(2);
    const anonymous = await request(r.h.app).get(logsPath(id));
    expect(anonymous.status).toBe(401);
  });
});
