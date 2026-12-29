import { describe, expect, it } from 'vitest';
import { createAwsClients, createBaseStsClient } from '../../src/index.js';
import type { AssumedCredentials } from '../../src/index.js';

const CREDS: AssumedCredentials = {
  accessKeyId: 'ASIAROLE',
  secretAccessKey: 'role-secret',
  sessionToken: 'role-token',
  expiration: new Date('2030-01-01T00:00:00Z'),
};

describe('AWS clients of one operation (CF-084)', () => {
  it('T-SEC-13 every client of an operation carries the temporary role credentials explicitly', async () => {
    const clients = createAwsClients(CREDS, 'ap-south-1');
    for (const [name, client] of Object.entries(clients)) {
      const resolved = await (
        client as { config: { credentials: () => Promise<AssumedCredentials> } }
      ).config.credentials();
      expect(resolved.accessKeyId, name).toBe(CREDS.accessKeyId);
      expect(resolved.secretAccessKey, name).toBe(CREDS.secretAccessKey);
      expect(resolved.sessionToken, name).toBe(CREDS.sessionToken);
    }
  });

  it('T-SEC-13 the clients of an operation use the target region', async () => {
    const clients = createAwsClients(CREDS, 'ap-south-1');
    expect(await clients.s3.config.region()).toBe('ap-south-1');
    expect(await clients.tagging.config.region()).toBe('ap-south-1');
  });

  it('T-SEC-13 only the base STS client is built without explicit credentials (it calls AssumeRole)', async () => {
    const base = createBaseStsClient('ap-south-1');
    expect(await base.config.region()).toBe('ap-south-1');
    // The base client may use the default chain; the test runs with it disabled (test-env.test.ts).
    expect(typeof base.config.credentials).toBe('function');
  });
});
