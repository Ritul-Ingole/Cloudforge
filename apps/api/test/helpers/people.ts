import { CreateApiKeyResponseSchema } from '@cloudforge/contracts';
import { createHarness } from './harness.js';
import type { Agent, Harness } from './harness.js';

export type Person = { id: string; agent: Agent };

/** One org with an owner, admin, developer and viewer, plus a stranger in another org. */
export async function setupOrg(h: Harness, tag: string) {
  async function person(name: string): Promise<Person> {
    const email = `${name}@${tag}.test`;
    const id = await h.createUser(email, name);
    return { id, agent: await h.login(email) };
  }
  const owner = await person('owner');
  const admin = await person('admin');
  const developer = await person('developer');
  const viewer = await person('viewer');
  const stranger = await person('stranger');
  const org = await h.seedOrg(`${tag}-org`, [
    { userId: owner.id, role: 'owner' },
    { userId: admin.id, role: 'admin' },
    { userId: developer.id, role: 'developer' },
    { userId: viewer.id, role: 'viewer' },
  ]);
  const otherOrg = await h.seedOrg(`${tag}-other`, [{ userId: stranger.id, role: 'owner' }]);

  /** An API key with every scope, created by the owner. */
  async function apiKeySecret(): Promise<string> {
    const res = await owner.agent.call('post', `/v1/orgs/${org.id}/api-keys`, {
      name: 'all',
      scopes: ['read', 'environments:write', 'plans:approve-local', 'webhooks:manage'],
    });
    return CreateApiKeyResponseSchema.parse(res.body).secret;
  }

  async function audit(action: string): Promise<{ metadata: Record<string, unknown> }[]> {
    return await h.deps.db.raw.query<{ metadata: Record<string, unknown> }>(
      'SELECT metadata FROM audit_events WHERE organization_id = $1::uuid AND action = $2 ORDER BY occurred_at',
      [org.id, action],
    );
  }

  return { owner, admin, developer, viewer, stranger, org, otherOrg, apiKeySecret, audit };
}

export { createHarness };
