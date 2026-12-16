import { DEFAULT_ORG_POLICY, ErrorEnvelopeSchema, OrgPolicyDtoSchema } from '@cloudforge/contracts';
import request from 'supertest';
import type { Response } from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';
import { setupOrg } from './helpers/people.js';

const h = await createHarness();
afterAll(async () => {
  await h.close();
});
const t = await setupOrg(h, 'policy');
const url = `/v1/orgs/${t.org.id}/policy`;
const settings = (maxTtlHours: number) => ({ ...DEFAULT_ORG_POLICY, maxTtlHours });
const errorOf = (res: Response) => ErrorEnvelopeSchema.parse(res.body).error;

async function currentEtag(): Promise<string> {
  const res = await t.owner.agent.call('get', url);
  return String(res.headers['etag']);
}

describe('GET /policy', () => {
  it('returns the policy with its version as the ETag', async () => {
    const res = await t.viewer.agent.call('get', url);
    expect(res.status).toBe(200);
    expect(res.headers['etag']).toMatch(/^"\d+"$/);
    const dto = OrgPolicyDtoSchema.parse(res.body);
    expect(`"${String(dto.version)}"`).toBe(res.headers['etag']);
    expect(dto.settings).toEqual(DEFAULT_ORG_POLICY);
  });

  it('reads as 404 for a user of another organization', async () => {
    expect((await t.stranger.agent.call('get', url)).status).toBe(404);
  });

  it('is readable with an API key that has the read scope', async () => {
    const key = await t.apiKeySecret();
    const res = await request(h.app).get(url).set('Authorization', `Bearer ${key}`);
    expect(res.status).toBe(200);
  });
});

describe('PUT /policy authorization', () => {
  it('allows owner and admin', async () => {
    for (const who of [t.owner, t.admin]) {
      const res = await who.agent
        .call('put', url, { settings: settings(60) })
        .set('If-Match', await currentEtag());
      expect(res.status, who.id).toBe(200);
    }
  });

  it('returns 403 for developer and viewer', async () => {
    for (const who of [t.developer, t.viewer]) {
      const res = await who.agent
        .call('put', url, { settings: settings(50) })
        .set('If-Match', await currentEtag());
      expect(res.status, who.id).toBe(403);
    }
  });

  it('returns 403 SCOPE_INSUFFICIENT for an API key with every scope', async () => {
    const key = await t.apiKeySecret();
    const res = await request(h.app)
      .put(url)
      .set('Authorization', `Bearer ${key}`)
      .set('If-Match', await currentEtag())
      .send({ settings: settings(51) });
    expect(res.status).toBe(403);
    expect(errorOf(res).code).toBe('SCOPE_INSUFFICIENT');
  });

  it('returns 404 for a user of another organization', async () => {
    const res = await t.stranger.agent.call('put', url, { settings: settings(52) }).set('If-Match', '"1"');
    expect(res.status).toBe(404);
  });
});

describe('PUT /policy versioning', () => {
  it('T-API-07 returns 400 if_match_required when If-Match is missing', async () => {
    const res = await t.owner.agent.call('put', url, { settings: settings(40) });
    expect(res.status).toBe(400);
    expect(errorOf(res).code).toBe('VALIDATION_FAILED');
    expect(errorOf(res).details?.[0]?.code).toBe('if_match_required');
  });

  it('T-API-07 returns 400 if_match_invalid when If-Match is not a quoted version', async () => {
    const res = await t.owner.agent.call('put', url, { settings: settings(40) }).set('If-Match', 'abc');
    expect(res.status).toBe(400);
    expect(errorOf(res).details?.[0]?.code).toBe('if_match_invalid');
  });

  it('T-API-07 returns 409 VERSION_CONFLICT for a stale ETag and changes nothing', async () => {
    const etag = await currentEtag();
    const stale = `"${String(Number(etag.replaceAll('"', '')) - 1)}"`;
    const res = await t.owner.agent.call('put', url, { settings: settings(41) }).set('If-Match', stale);
    expect(res.status).toBe(409);
    expect(errorOf(res).code).toBe('VERSION_CONFLICT');
    expect(await currentEtag()).toBe(etag);
  });

  it('T-API-07 bumps the version and returns the new ETag on success', async () => {
    const before = Number((await currentEtag()).replaceAll('"', ''));
    const res = await t.owner.agent
      .call('put', url, { settings: settings(42) })
      .set('If-Match', `"${String(before)}"`);
    expect(res.status).toBe(200);
    expect(res.headers['etag']).toBe(`"${String(before + 1)}"`);
    expect(OrgPolicyDtoSchema.parse(res.body).settings.maxTtlHours).toBe(42);
  });

  it('lets exactly one of two concurrent updates with the same ETag win, in every one of 12 rounds', async () => {
    for (let round = 0; round < 12; round += 1) {
      const etag = await currentEtag();
      const [a, b] = await Promise.all([
        t.owner.agent.call('put', url, { settings: settings(100 + round) }).set('If-Match', etag),
        t.admin.agent.call('put', url, { settings: settings(130 + round) }).set('If-Match', etag),
      ]);
      expect([a.status, b.status].sort(), `round ${String(round)}`).toEqual([200, 409]);
      const loser = a.status === 409 ? a : b;
      expect(errorOf(loser).code).toBe('VERSION_CONFLICT');
      const winnerEtag = (a.status === 200 ? a : b).headers['etag'];
      expect(await currentEtag()).toBe(winnerEtag);
    }
  });

  it('rejects invalid settings and unknown fields with 400 and keeps the version', async () => {
    const etag = await currentEtag();
    const bad = await t.owner.agent.call('put', url, { settings: settings(0) }).set('If-Match', etag);
    expect(bad.status).toBe(400);
    const unknown = await t.owner.agent
      .call('put', url, { settings: { ...settings(10), extra: true } })
      .set('If-Match', etag);
    expect(unknown.status).toBe(400);
    expect(await currentEtag()).toBe(etag);
  });
});

describe('policy audit', () => {
  it('records policy.updated with the changed keys only', async () => {
    const etag = await currentEtag();
    const current = OrgPolicyDtoSchema.parse((await t.owner.agent.call('get', url)).body).settings;
    const next = { ...current, maxTtlHours: 77, failOnUnknownCost: false };
    await t.owner.agent.call('put', url, { settings: next }).set('If-Match', etag).expect(200);
    const rows = await t.audit('policy.updated');
    const last = rows.at(-1)?.metadata;
    expect(last?.['changedKeys']).toEqual(['maxTtlHours', 'failOnUnknownCost']);
    expect(JSON.stringify(last)).not.toContain('allowedImages');
  });
});
