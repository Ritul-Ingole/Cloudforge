import { readFileSync } from 'node:fs';
import path from 'node:path';
import { CostEstimateSchema } from '@cloudforge/contracts';
import type { PricingCatalog, TargetKind } from '@cloudforge/contracts';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { Dec } from '../../src/cost/decimal.js';
import { estimateCost } from '../../src/cost/estimate.js';
import { pricingFor } from '../../src/cost/pricing.js';
import { PLANNING_PROFILES } from '../../src/profiles.js';
import { buildCandidateShell } from '../../src/stages/candidates.js';
import { compileInput, expandIr } from '../stages/inputs.js';
import { assertProperty, component, fixtureSpec, specOf } from '../stages/helpers.js';
import { estimateFor } from './helpers.js';

const goldenDir = path.resolve(import.meta.dirname, '../golden/cost');
const golden = (name: string): unknown => JSON.parse(readFileSync(path.join(goldenDir, name), 'utf8'));
const AWS_CATALOG = (): PricingCatalog => {
  const catalog = pricingFor('aws', 'ap-south-1');
  if (catalog === null) throw new Error('missing aws catalog');
  return structuredClone(catalog);
};
const notesAws = () => fixtureSpec('notes-aws.yaml');
const dims = (e: { lineItems: { dimension: string }[] }) => e.lineItems.map((l) => l.dimension);

describe('estimateCost: local targets', () => {
  it('T-COST-01: local targets are exact zero with no line items', () => {
    for (const kind of ['simulated', 'local_docker'] as const) {
      for (const profile of ['minimal-cost', 'balanced'] as const) {
        const estimate = estimateFor(fixtureSpec('notes-local.yaml'), kind, profile);
        expect(estimate).toEqual({
          status: 'exact',
          hourlyUsd: '0',
          totalUsd: '0',
          oneTimeUsd: '0',
          lineItems: [],
          assumptions: ['Local targets incur no cloud charges.'],
          pricingVersion: 'local.2026-12-09',
        });
      }
    }
  });

  it('T-COST-01: local without a catalog is still exact zero, with pricingVersion "none"', () => {
    const estimate = estimateFor(fixtureSpec('notes-local.yaml'), 'local_docker', 'minimal-cost', null);
    expect(estimate.status).toBe('exact');
    expect(estimate.totalUsd).toBe('0');
    expect(estimate.pricingVersion).toBe('none');
  });

  it('matches the notes-local golden', () => {
    expect(estimateFor(fixtureSpec('notes-local.yaml'), 'local_docker', 'minimal-cost')).toEqual(
      golden('notes-local.json'),
    );
  });
});

describe('estimateCost: aws worked example', () => {
  it('T-COST-02: minimal-cost gives hourly 0.043698, one-time 0.072, total 0.1594, provisional', () => {
    const estimate = estimateFor(notesAws(), 'aws', 'minimal-cost');
    expect(estimate.status).toBe('provisional');
    expect(estimate.hourlyUsd).toBe('0.043698');
    expect(estimate.oneTimeUsd).toBe('0.072');
    expect(estimate.totalUsd).toBe('0.1594');
    expect(estimate.pricingVersion).toBe('aws-ap-south-1.2026-12-09');
    expect(notesAws().ttlHours).toBe(2);
  });

  it('T-COST-02: balanced gives hourly 0.132566 and total 0.3371', () => {
    const estimate = estimateFor(notesAws(), 'aws', 'balanced');
    expect(estimate.hourlyUsd).toBe('0.132566');
    expect(estimate.totalUsd).toBe('0.3371');
    expect(estimate.status).toBe('provisional');
  });

  it('T-COST-02: line items are in pseudocode order, the one-time item last, each with its rate and verified flag', () => {
    const estimate = estimateFor(notesAws(), 'aws', 'minimal-cost');
    expect(estimate.lineItems).toEqual([
      {
        resource: 'fargate',
        dimension: 'vcpu',
        quantity: '1',
        unit: 'vCPU-hour',
        rateUsd: '0.024288',
        hourlyUsd: '0.024288',
        verified: false,
      },
      {
        resource: 'fargate',
        dimension: 'memory',
        quantity: '2',
        unit: 'GB-hour',
        rateUsd: '0.002668',
        hourlyUsd: '0.005336',
        verified: false,
      },
      {
        resource: 'public_ipv4',
        dimension: 'address',
        quantity: '1',
        unit: 'hour',
        rateUsd: '0.005',
        hourlyUsd: '0.005',
        verified: true,
      },
      {
        resource: 'cloudwatch_logs',
        dimension: 'ingestion',
        quantity: '0.015',
        unit: 'GB-hour',
        rateUsd: '0.6',
        hourlyUsd: '0.009',
        verified: false,
      },
      {
        resource: 'ecr',
        dimension: 'storage',
        quantity: '0.45',
        unit: 'GB-hour',
        rateUsd: '0.000164',
        hourlyUsd: '0.000074',
        verified: false,
      },
      {
        resource: 'codebuild',
        dimension: 'build',
        quantity: '12',
        unit: 'minute',
        rateUsd: '0.006',
        hourlyUsd: '0',
        verified: false,
      },
    ]);
  });

  it('balanced uses on-demand Fargate rates and the 2 vCPU / 4 GB task', () => {
    const [vcpu, memory] = estimateFor(notesAws(), 'aws', 'balanced').lineItems;
    expect([vcpu?.quantity, vcpu?.rateUsd, memory?.quantity, memory?.rateUsd]).toEqual([
      '2',
      '0.048576',
      '4',
      '0.005335',
    ]);
  });

  it('only the public IPv4 line is verified', () => {
    const verified = estimateFor(notesAws(), 'aws', 'minimal-cost')
      .lineItems.filter((l) => l.verified)
      .map((l) => l.resource);
    expect(verified).toEqual(['public_ipv4']);
  });

  it('both results satisfy CostEstimateSchema', () => {
    for (const profile of ['minimal-cost', 'balanced'] as const) {
      expect(CostEstimateSchema.safeParse(estimateFor(notesAws(), 'aws', profile)).success).toBe(true);
    }
  });

  it('matches the goldens', () => {
    expect(estimateFor(notesAws(), 'aws', 'minimal-cost')).toEqual(golden('notes-aws.minimal-cost.json'));
    expect(estimateFor(notesAws(), 'aws', 'balanced')).toEqual(golden('notes-aws.balanced.json'));
  });

  it('is estimated (not provisional) when every used rate is verified', () => {
    const catalog = AWS_CATALOG();
    for (const rate of Object.values(catalog.rates)) rate.verified = true;
    const estimate = estimateFor(notesAws(), 'aws', 'minimal-cost', catalog);
    expect(estimate.status).toBe('estimated');
    expect(estimate.lineItems.every((l) => l.verified)).toBe(true);
  });

  it('the one-time line rounds the total at full precision, not from the rounded hourly', () => {
    // Full precision: 0.0436979726 x 10000 + 0.072 = 437.0517. From the rounded hourly it would be 437.052.
    const spec = { ...notesAws(), ttlHours: 10_000 };
    expect(estimateFor(spec, 'aws', 'minimal-cost').totalUsd).toBe('437.0517');
  });
});

describe('estimateCost: missing pricing', () => {
  it('T-COST-03: no catalog on aws gives unknown with null amounts, never zero', () => {
    const estimate = estimateFor(notesAws(), 'aws', 'minimal-cost', null);
    expect(estimate).toMatchObject({
      status: 'unknown',
      hourlyUsd: null,
      totalUsd: null,
      oneTimeUsd: null,
      lineItems: [],
      pricingVersion: 'none',
    });
    expect(CostEstimateSchema.safeParse(estimate).success).toBe(true);
  });

  it('T-COST-03: a missing Fargate rate gives partial, a null rate on that line, and the note', () => {
    const catalog = AWS_CATALOG();
    delete catalog.rates['fargate_spot.vcpu_hour'];
    const estimate = estimateFor(notesAws(), 'aws', 'minimal-cost', catalog);
    expect(estimate.status).toBe('partial');
    expect(estimate.lineItems[0]).toMatchObject({
      dimension: 'vcpu',
      rateUsd: null,
      hourlyUsd: null,
      verified: false,
    });
    expect(estimate.hourlyUsd).toBe('0.01941');
    expect(estimate.oneTimeUsd).toBe('0.072');
    expect(estimate.totalUsd).toBe('0.1108');
    expect(estimate.assumptions.at(-1)).toBe('Total excludes items with missing rates: vcpu.');
  });

  it('T-COST-03: a missing build rate gives a null one-time amount and a null total, with hourly kept', () => {
    const catalog = AWS_CATALOG();
    delete catalog.rates['codebuild.small_minute'];
    const estimate = estimateFor(notesAws(), 'aws', 'minimal-cost', catalog);
    expect(estimate).toMatchObject({
      status: 'partial',
      hourlyUsd: '0.043698',
      oneTimeUsd: null,
      totalUsd: null,
    });
    expect(estimate.lineItems.at(-1)).toMatchObject({ dimension: 'build', rateUsd: null, hourlyUsd: null });
    expect(estimate.assumptions.at(-1)).toBe('Total excludes items with missing rates: build.');
  });

  it('T-COST-03: no known hourly line gives a null hourly and a null total', () => {
    const catalog = AWS_CATALOG();
    catalog.rates = {};
    const estimate = estimateFor(notesAws(), 'aws', 'minimal-cost', catalog);
    expect(estimate).toMatchObject({ status: 'partial', hourlyUsd: null, oneTimeUsd: null, totalUsd: null });
    expect(dims(estimate)).toHaveLength(6);
    expect(estimate.lineItems.every((l) => l.rateUsd === null && l.hourlyUsd === null && !l.verified)).toBe(
      true,
    );
    expect(estimate.assumptions.at(-1)).toBe(
      'Total excludes items with missing rates: vcpu, memory, address, ingestion, storage, build.',
    );
  });

  it('T-COST-03: a missing assumption key makes its line unknown and the status partial', () => {
    const catalog = AWS_CATALOG();
    delete catalog.assumptions['image_gb'];
    const estimate = estimateFor(notesAws(), 'aws', 'minimal-cost', catalog);
    expect(estimate.status).toBe('partial');
    expect(estimate.lineItems[4]).toMatchObject({
      dimension: 'storage',
      quantity: 'unknown',
      hourlyUsd: null,
    });
    expect(estimate.assumptions.at(-1)).toBe('Total excludes items with missing rates: storage.');
  });

  it('T-COST-03: a missing hours_per_month makes the ECR rate unknown', () => {
    const catalog = AWS_CATALOG();
    delete catalog.assumptions['hours_per_month'];
    const estimate = estimateFor(notesAws(), 'aws', 'minimal-cost', catalog);
    expect(estimate.status).toBe('partial');
    expect(estimate.lineItems[4]).toMatchObject({ dimension: 'storage', rateUsd: null, hourlyUsd: null });
  });

  it('T-COST-03: no committed catalog exists for another region', () => {
    expect(pricingFor('aws', 'us-east-1')).toBeNull();
  });
});

describe('estimateCost: property tests', () => {
  const SIZES = ['xs', 's', 'm'] as const;
  const NEXT = { xs: 's', s: 'm', m: 'm' } as const;

  /** An aws estimate for explicit sizes, or `null` when no Fargate task fits. */
  function awsHourly(sizes: ('xs' | 's' | 'm')[]): Dec | null {
    const spec = specOf(
      sizes.map((size, i) => ({ ...component(`c${String(i)}`), size })),
      { target: 'aws-sandbox', region: 'ap-south-1' },
    );
    const profile = PLANNING_PROFILES.find((p) => p.id === 'minimal-cost');
    if (profile === undefined) throw new Error('missing profile');
    const shell = buildCandidateShell(profile, spec, 'aws');
    if ('issues' in shell) return null;
    const ir = expandIr(compileInput(spec, 'aws'), 'minimal-cost');
    const estimate = estimateCost({
      targetKind: 'aws',
      candidate: { ...shell, ir },
      spec,
      pricing: pricingFor('aws', 'ap-south-1'),
      ttlHours: 1,
    });
    return Dec.parse(estimate.hourlyUsd ?? 'x');
  }

  it('T-COST-04: hourly cost never decreases when a component size increases (property, fixed seed, 200 runs)', () => {
    assertProperty(
      fc.property(
        fc.array(fc.constantFrom(...SIZES), { minLength: 1, maxLength: 8 }),
        fc.nat({ max: 7 }),
        (sizes, pick) => {
          const index = pick % sizes.length;
          const bigger = sizes.map((s, i) => (i === index ? NEXT[s] : s));
          const before = awsHourly(sizes);
          const after = awsHourly(bigger);
          if (before === null || after === null) {
            fc.pre(false);
            return true;
          }
          return after.cmp(before) >= 0;
        },
      ),
    );
  });

  it('T-COST-01: local cost is always the exact string "0" (property, fixed seed, 200 runs)', () => {
    const kinds: TargetKind[] = ['simulated', 'local_docker'];
    assertProperty(
      fc.property(
        fc.array(fc.constantFrom(...SIZES), { minLength: 1, maxLength: 8 }),
        fc.constantFrom(...kinds),
        fc.constantFrom('minimal-cost' as const, 'balanced' as const),
        fc.integer({ min: 1, max: 720 }),
        (sizes, kind, profile, ttl) => {
          const spec = {
            ...specOf(sizes.map((size, i) => ({ ...component(`c${String(i)}`), size }))),
            ttlHours: ttl,
          };
          const estimate = estimateFor(spec, kind, profile);
          return (
            estimate.status === 'exact' &&
            estimate.hourlyUsd === '0' &&
            estimate.totalUsd === '0' &&
            estimate.oneTimeUsd === '0' &&
            estimate.lineItems.length === 0
          );
        },
      ),
    );
  });

  it('T-COST-02: every aws line item takes verified from its rate (property over TTL and profile)', () => {
    const catalog = pricingFor('aws', 'ap-south-1');
    assertProperty(
      fc.property(
        fc.integer({ min: 1, max: 168 }),
        fc.constantFrom('minimal-cost' as const, 'balanced' as const),
        (ttl, profile) => {
          const estimate = estimateFor({ ...notesAws(), ttlHours: ttl }, 'aws', profile);
          const flags = estimate.lineItems.map((l) => l.verified);
          const fargate = profile === 'minimal-cost' ? 'fargate_spot' : 'fargate';
          const keys = [
            `${fargate}.vcpu_hour`,
            `${fargate}.gb_hour`,
            'public_ipv4.hour',
            'cloudwatch_logs.ingest_gb',
            'ecr.storage_gb_month',
            'codebuild.small_minute',
          ];
          return keys.every((key, i) => flags[i] === catalog?.rates[key]?.verified);
        },
      ),
    );
  });
});
