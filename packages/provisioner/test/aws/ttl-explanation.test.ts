import { readFileSync } from 'node:fs';
import path from 'node:path';
import { MODULE_CATALOG, compile, pricingFor } from '@cloudforge/compiler';
import { DEFAULT_ORG_POLICY } from '@cloudforge/contracts';
import { normalizeSpec, parseSpecYaml } from '@cloudforge/spec';
import { describe, expect, it } from 'vitest';
import { AWS_ENV, AWS_ORG, awsTargetConfig } from './helpers.js';

/**
 * CF-085 AC-3: an AWS plan with a TTL above 8 hours carries the `aws.ttl` explanation (COMPILER section 8, built since
 * CF-039). This test only checks the compiler's output. It changes nothing in the compiler.
 */

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');

function explanationsAt(ttlHours: number) {
  const parsed = parseSpecYaml(readFileSync(path.join(REPO_ROOT, 'fixtures/specs/notes-aws.yaml'), 'utf8'));
  if (!parsed.ok) throw new Error('notes-aws is invalid');
  const spec = {
    ...normalizeSpec(parsed.spec),
    ttlHours,
    constraints: { maxHourlyCostUsd: null, maxTotalCostUsd: null },
  };
  const config = awsTargetConfig();
  const result = compile({
    organizationId: AWS_ORG,
    environment: { id: AWS_ENV, name: 'notes-preview' },
    action: 'create',
    spec,
    specDigest: 'a'.repeat(64),
    commitSha: 'b'.repeat(40),
    target: {
      id: '0193f6a2-0000-7000-8000-0000000000f3',
      name: spec.target,
      kind: 'aws',
      enabled: true,
      configVersion: 1,
      config,
    },
    orgPolicy: { version: 1, settings: DEFAULT_ORG_POLICY },
    availableSecretNames: [],
    repositoryTrustedForBuild: true,
    requestedProfile: 'minimal-cost',
    catalog: MODULE_CATALOG,
    pricing: pricingFor('aws', spec.region),
  });
  if (!result.ok) throw new Error(`compile failed: ${JSON.stringify(result.issues)}`);
  return result.document.explanations;
}

describe('CF-085 AC-3: aws.ttl explanation', () => {
  it('a TTL of 24 hours produces the aws.ttl explanation', () => {
    const found = explanationsAt(24).find((e) => e.code === 'aws.ttl');
    expect(found?.text).toBe(
      'AWS previews cost money while running; this TTL is 24 h — consider 8 h or less.',
    );
  });

  it('a TTL of 8 hours does not produce it', () => {
    expect(explanationsAt(8).some((e) => e.code === 'aws.ttl')).toBe(false);
  });
});
