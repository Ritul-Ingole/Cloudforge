import { createModelProvider } from '@cloudforge/ai';
import { loadConfig } from '@cloudforge/config';
import { newId, systemClock } from '@cloudforge/core';
import http from 'node:http';
import https from 'node:https';
import { testConfig } from '@cloudforge/test-utils';
import { describe, expect, it, vi } from 'vitest';
import { setupLifecycle, specYaml } from '../helpers/lifecycle.js';

/**
 * CF-078: default configuration cannot reach live AWS or Bedrock. Only the half of T-SEC-13 that exists today is
 * asserted. The `TARGET_GUARD_BLOCKED` half belongs to CF-084, which must update this test.
 */

const built = vi.hoisted(() => ({ sqs: [] as unknown[], bedrock: [] as unknown[] }));
// Resolved through the packages that own the SDK dependencies, so the mocks replace the modules they import.
vi.mock('../../../../packages/queue/node_modules/@aws-sdk/client-sqs', async (importOriginal) => {
  const real = await importOriginal<Record<string, new (config: unknown) => object>>();
  const Base = real['SQSClient'] as new (config: unknown) => object;
  return {
    ...real,
    SQSClient: class extends Base {
      constructor(config: unknown) {
        super(config);
        built.sqs.push(config);
      }
    },
  };
});
vi.mock('../../../../packages/ai/node_modules/@aws-sdk/client-bedrock-runtime', async (importOriginal) => {
  const real = await importOriginal<Record<string, new (config: unknown) => object>>();
  const Base = real['BedrockRuntimeClient'] as new (config: unknown) => object;
  return {
    ...real,
    BedrockRuntimeClient: class extends Base {
      constructor(config: unknown) {
        super(config);
        built.bedrock.push(config);
      }
    },
  };
});

describe('T-SEC-13 default configuration has no live cloud clients', () => {
  it('T-SEC-13: the default AI provider is the mock, never bedrock', () => {
    const config = loadConfig('api', testConfig());
    expect(config.ai.provider).toBe('mock');
    expect(config.ai.liveCallsEnabled).toBe(false);
    const provider = createModelProvider(
      {
        provider: config.ai.provider,
        liveCallsEnabled: config.ai.liveCallsEnabled,
        bedrock: config.ai.bedrock,
      },
      { clock: systemClock, mockResponses: {} },
    );
    expect(provider?.id).toBe('mock');
    expect(built.bedrock).toEqual([]);
  });

  it('T-SEC-13: the spy sees a Bedrock client once a bedrock call is made (the check is not vacuous)', async () => {
    const provider = createModelProvider(
      {
        provider: 'bedrock',
        liveCallsEnabled: true,
        bedrock: { region: 'ap-south-1', modelId: 'test-model' },
      },
      { clock: systemClock, mockResponses: {} },
    );
    // The client is created on the first call. No credentials, no metadata service and no socket are available.
    for (const name of [
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
      'AWS_SESSION_TOKEN',
      'AWS_PROFILE',
      'AWS_WEB_IDENTITY_TOKEN_FILE',
      'AWS_ROLE_ARN',
      'AWS_CONTAINER_CREDENTIALS_FULL_URI',
      'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
      'AWS_BEARER_TOKEN_BEDROCK',
    ]) {
      vi.stubEnv(name, undefined);
    }
    vi.stubEnv('AWS_EC2_METADATA_DISABLED', 'true');
    vi.stubEnv('AWS_SHARED_CREDENTIALS_FILE', '/dev/null');
    vi.stubEnv('AWS_CONFIG_FILE', '/dev/null');
    const refuse = (): never => {
      throw new Error('no network in this test');
    };
    const spies = [
      vi.spyOn(https, 'request').mockImplementation(refuse),
      vi.spyOn(http, 'request').mockImplementation(refuse),
    ];
    try {
      await expect(
        provider?.generateStructured({
          system: 's',
          messages: [{ role: 'user', content: 'u' }],
          toolName: 'submit_environment_proposal',
          jsonSchema: { type: 'object' },
          maxOutputTokens: 1,
          temperature: 0,
          timeoutMs: 2000,
          metadata: { feature: 'architect', templateVersion: 'v', organizationId: newId(), caseKey: 'k' },
        }),
      ).rejects.toThrow();
      expect(built.bedrock).toHaveLength(1);
    } finally {
      for (const spy of spies) spy.mockRestore();
      vi.unstubAllEnvs();
      built.bedrock.length = 0;
    }
  });

  it('T-SEC-13: the API refuses an aws target until it is live enabled, and then builds no cloud client', async () => {
    const lc = await setupLifecycle('live');
    try {
      const { r, t, db } = lc;
      const yaml = specYaml('notes-sim.yaml').replace(
        'target: sim',
        'target: aws-sandbox\n  region: ap-south-1',
      );
      const spec = await t.developer.agent
        .call('post', r.orgPath(`/projects/${lc.project.id}/specs`), { name: 'on-aws', contentYaml: yaml })
        .set('Idempotency-Key', newId());
      expect(spec.status).toBe(201);
      const create = () =>
        t.developer.agent
          .call('post', r.orgPath('/environments'), {
            projectId: lc.project.id,
            name: 'on-aws',
            specId: (spec.body as { spec: { id: string } }).spec.id,
            ref: { type: 'branch', name: 'main' },
          })
          .set('Idempotency-Key', newId());

      const refused = await create();
      expect(refused.status).toBe(422);
      expect((refused.body as { error: { code: string } }).error.code).toBe('TARGET_NOT_ENABLED');

      const on = await t.owner.agent
        .call('patch', r.orgPath(`/targets/${lc.aws.id}`), { liveEnabled: true })
        .set('If-Match', '"1"');
      expect(on.status).toBe(200);
      const target = await t.owner.agent.call('get', r.orgPath(`/targets/${lc.aws.id}`));
      expect((target.body as { availability: unknown }).availability).toMatchObject({
        status: 'unavailable',
        reason: 'live AWS not enabled',
      });
      // The API accepts the work today and queues it; the worker's aws adapter is what refuses (CF-084 adds the
      // API and worker guard, and must update this test).
      const env = await create();
      expect(env.status).toBe(201);
      const plan = await t.developer.agent
        .call('post', r.orgPath(`/environments/${(env.body as { id: string }).id}/plans`), {})
        .set('Idempotency-Key', newId());
      expect(plan.status).toBe(201);
      expect((plan.body as { status: string }).status).toBe('preparing');
      const operations = await db.operation.findMany({ where: { organizationId: t.org.id } });
      expect(operations.map((o) => [o.type, o.status])).toEqual([['prepare', 'queued']]);

      expect(built.bedrock).toEqual([]);
      // The only SDK client of the whole run is the queue client, pointed at the local emulator.
      expect(built.sqs.length).toBeGreaterThan(0);
      for (const config of built.sqs) {
        expect((config as { endpoint?: string }).endpoint).toMatch(/^http:\/\/(localhost|127\.0\.0\.1):/);
      }
    } finally {
      await lc.r.close();
    }
  });
});
