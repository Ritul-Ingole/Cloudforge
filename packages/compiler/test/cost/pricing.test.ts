import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { PricingCatalogSchema } from '@cloudforge/contracts';
import type { PricingCatalog } from '@cloudforge/contracts';
import { describe, expect, it } from 'vitest';
import { PRICING_CATALOGS, pricingFor, selectPricing } from '../../src/cost/pricing.js';

const pricingDir = path.resolve(import.meta.dirname, '../../pricing');
const readJson = (file: string): unknown => JSON.parse(readFileSync(path.join(pricingDir, file), 'utf8'));

/** A copy of POLICY_AND_COST section 4. The committed file must equal it exactly. */
const EXPECTED_AWS = {
  version: 'aws-ap-south-1.2026-12-09',
  currency: 'USD',
  targetKind: 'aws',
  region: 'ap-south-1',
  retrievedAt: '2026-12-09',
  source: 'See per-rate basis. Refresh: docs/operations/COST_MODEL.md §6',
  rates: {
    'fargate.vcpu_hour': {
      usd: '0.048576',
      verified: false,
      basis: 'us-east-1 Linux/x86 0.04048 ×1.20 contingency (ap-south-1 not verified)',
    },
    'fargate.gb_hour': { usd: '0.005335', verified: false, basis: 'us-east-1 0.004445 ×1.20' },
    'fargate_spot.vcpu_hour': {
      usd: '0.024288',
      verified: false,
      basis: 'assumes 50% Spot discount on the provisional on-demand rate',
    },
    'fargate_spot.gb_hour': { usd: '0.002668', verified: false, basis: 'assumes 50% Spot discount' },
    'public_ipv4.hour': {
      usd: '0.005',
      verified: true,
      basis: 'AWS public IPv4 charge, all regions, effective 2024-02-01',
    },
    'cloudwatch_logs.ingest_gb': { usd: '0.60', verified: false, basis: 'us-east-1 0.50 ×1.20' },
    'ecr.storage_gb_month': { usd: '0.12', verified: false, basis: 'us-east-1 0.10 ×1.20' },
    'codebuild.small_minute': {
      usd: '0.006',
      verified: false,
      basis: 'us-east-1 general1.small 0.005 ×1.20; free tier (100 min/month) not deducted',
    },
  },
  assumptions: {
    logs_gb_per_container_hour: '0.005',
    image_gb: '0.15',
    build_minutes_per_image: '4',
    hours_per_month: '730',
  },
};

const EXPECTED_LOCAL = {
  version: 'local.2026-12-09',
  currency: 'USD',
  targetKind: 'local',
  region: null,
  retrievedAt: '2026-12-09',
  source: 'Local targets have no cloud charges.',
  rates: {},
  assumptions: {},
};

describe('committed pricing catalogs', () => {
  it('the AWS file equals POLICY_AND_COST section 4', () => {
    expect(readJson('aws-ap-south-1.2026-12-09.json')).toEqual(EXPECTED_AWS);
  });

  it('the local file equals the task contract', () => {
    expect(readJson('local.2026-12-09.json')).toEqual(EXPECTED_LOCAL);
  });

  it('only these two files exist and both pass the strict schema', () => {
    expect(readdirSync(pricingDir).sort()).toEqual([
      'aws-ap-south-1.2026-12-09.json',
      'local.2026-12-09.json',
    ]);
    expect(PRICING_CATALOGS.map((c) => c.version)).toEqual(['local.2026-12-09', 'aws-ap-south-1.2026-12-09']);
  });

  it('only public_ipv4.hour is verified', () => {
    const verified = Object.entries(EXPECTED_AWS.rates)
      .filter(([, r]) => r.verified)
      .map(([k]) => k);
    expect(verified).toEqual(['public_ipv4.hour']);
  });
});

describe('PricingCatalogSchema rejects invalid catalogs', () => {
  type Mutable = {
    rates: Record<string, Record<string, unknown>>;
    assumptions: Record<string, unknown>;
    [key: string]: unknown;
  };
  const rejects = (change: (c: Mutable) => void) => {
    const copy = structuredClone(EXPECTED_AWS) as unknown as Mutable;
    change(copy);
    expect(PricingCatalogSchema.safeParse(copy).success).toBe(false);
  };
  const setRate = (c: Mutable, field: string, value: unknown) => {
    const rate = c.rates['fargate.gb_hour'];
    if (rate === undefined) throw new Error('missing rate');
    rate[field] = value;
  };

  it('accepts the expected catalog', () => {
    expect(PricingCatalogSchema.safeParse(EXPECTED_AWS).success).toBe(true);
  });
  it('rejects an unknown field', () => {
    rejects((c) => {
      c['extra'] = 1;
    });
  });
  it('rejects an unknown field inside a rate', () => {
    rejects((c) => {
      setRate(c, 'extra', 1);
    });
  });
  it('rejects a bad date format', () => {
    rejects((c) => {
      c['retrievedAt'] = '09-12-2026';
    });
  });
  it('rejects a negative rate', () => {
    rejects((c) => {
      setRate(c, 'usd', '-0.1');
    });
  });
  it('rejects a non-decimal rate', () => {
    rejects((c) => {
      setRate(c, 'usd', '1e-3');
    });
  });
  it('rejects a numeric rate', () => {
    rejects((c) => {
      setRate(c, 'usd', 0.5);
    });
  });
  it('rejects a non-decimal assumption', () => {
    rejects((c) => {
      c.assumptions['image_gb'] = 'big';
    });
  });
  it('rejects a wrong targetKind', () => {
    rejects((c) => {
      c['targetKind'] = 'azure';
    });
  });
  it('rejects a wrong currency', () => {
    rejects((c) => {
      c['currency'] = 'EUR';
    });
  });
});

describe('selectPricing', () => {
  const make = (over: Partial<PricingCatalog>): PricingCatalog => ({
    ...(EXPECTED_AWS as PricingCatalog),
    ...over,
  });
  const localOld = make({
    version: 'local.2026-01-01',
    targetKind: 'local',
    region: null,
    retrievedAt: '2026-01-01',
    rates: {},
    assumptions: {},
  });
  const localNew = make({
    version: 'local.2026-06-01',
    targetKind: 'local',
    region: null,
    retrievedAt: '2026-06-01',
    rates: {},
    assumptions: {},
  });
  const awsOld = make({ version: 'aws-ap-south-1.2026-01-01', retrievedAt: '2026-01-01' });
  const awsNew = make({ version: 'aws-ap-south-1.2026-08-01', retrievedAt: '2026-08-01' });
  const awsTieA = make({ version: 'aws-ap-south-1.a', retrievedAt: '2026-09-01' });
  const awsTieB = make({ version: 'aws-ap-south-1.b', retrievedAt: '2026-09-01' });
  const awsOther = make({
    version: 'aws-us-east-1.2026-12-31',
    region: 'us-east-1',
    retrievedAt: '2026-12-31',
  });
  const all = [localOld, awsNew, awsOther, localNew, awsOld];

  it('local kinds get the newest local catalog for any region', () => {
    expect(selectPricing(all, 'simulated', null)).toBe(localNew);
    expect(selectPricing(all, 'local_docker', 'ap-south-1')).toBe(localNew);
  });
  it('aws gets the newest catalog of the exact region', () => {
    expect(selectPricing(all, 'aws', 'ap-south-1')).toBe(awsNew);
    expect(selectPricing(all, 'aws', 'us-east-1')).toBe(awsOther);
  });
  it('aws gets null for an unknown region or a null region', () => {
    expect(selectPricing(all, 'aws', 'eu-west-1')).toBeNull();
    expect(selectPricing(all, 'aws', null)).toBeNull();
  });
  it('breaks a date tie by the larger version, whatever the input order', () => {
    expect(selectPricing([awsTieA, awsTieB], 'aws', 'ap-south-1')).toBe(awsTieB);
    expect(selectPricing([awsTieB, awsTieA], 'aws', 'ap-south-1')).toBe(awsTieB);
  });
  it('returns null for an empty list and does not change its input', () => {
    expect(selectPricing([], 'simulated', null)).toBeNull();
    const copy = [...all];
    selectPricing(all, 'aws', 'ap-south-1');
    expect(all).toEqual(copy);
  });
  it('pricingFor uses the committed catalogs', () => {
    expect(pricingFor('local_docker', null)?.version).toBe('local.2026-12-09');
    expect(pricingFor('simulated', 'ap-south-1')?.version).toBe('local.2026-12-09');
    expect(pricingFor('aws', 'ap-south-1')?.version).toBe('aws-ap-south-1.2026-12-09');
    expect(pricingFor('aws', 'us-east-1')).toBeNull();
    expect(pricingFor('aws', null)).toBeNull();
  });
});
