import { fromNodeProviderChain } from '@aws-sdk/credential-providers';
import { describe, expect, it } from 'vitest';

/**
 * CF-084 owner rule 4: no test run reads AWS credentials. The Vitest config sets these values for every project
 * (vitest.config.ts, AWS_TEST_ENV). The first test checks them in the worker. The second checks what the SDK can
 * actually find: the default credential chain must produce no credentials.
 */

// The one place that reads the variables the Vitest config sets. Reads only; nothing here writes them.
// eslint-disable-next-line no-restricted-properties -- test-only read of the Vitest-set AWS isolation variables
const envOf = (name: string): string | undefined => process.env[name];

describe('AWS isolation of test runs', () => {
  it('T-SEC-13 test runs point the AWS config and credential files at /dev/null and turn instance metadata off', () => {
    expect(envOf('AWS_CONFIG_FILE')).toBe('/dev/null');
    expect(envOf('AWS_SHARED_CREDENTIALS_FILE')).toBe('/dev/null');
    expect(envOf('AWS_EC2_METADATA_DISABLED')).toBe('true');
  });

  it('T-SEC-13 every credential variable the default chain reads is blank in test runs', () => {
    for (const name of [
      'AWS_PROFILE',
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
      'AWS_SESSION_TOKEN',
      'AWS_CREDENTIAL_EXPIRATION',
      'AWS_ROLE_ARN',
      'AWS_WEB_IDENTITY_TOKEN_FILE',
      'AWS_CONTAINER_CREDENTIALS_FULL_URI',
      'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
    ]) {
      expect(envOf(name) ?? '', name).toBe('');
    }
  });

  it('T-SEC-13 the default AWS credential chain finds no credentials in a test run', async () => {
    await expect(fromNodeProviderChain()()).rejects.toThrow();
  });
});
