import type { CostEstimate, PricingCatalog, TargetKind } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { NormalizedSpec } from '@cloudforge/spec';
import type { CandidateShell, EnvironmentIR } from '../types.js';
import { Dec } from './decimal.js';

type LineItem = CostEstimate['lineItems'][number];

const HOURLY_DP = 6;
const TOTAL_DP = 4;
const MISSING = 'unknown';

/** A line item plus its full-precision hourly value (`null` when the rate or a quantity is unknown). */
type Line = { item: LineItem; hourly: Dec | null };

/**
 * Estimates the cost of one candidate with fixed-point decimals (see `Dec`). Local targets are `exact`
 * zero. On aws, no catalog gives `unknown`; a missing rate gives `partial`; otherwise any unverified
 * used rate gives `provisional`, else `estimated`.
 *
 * `hourlyUsd` sums the lines with known rates (`null` if none). `oneTimeUsd` is `null` when the build
 * rate is missing. `totalUsd` is `null` when either is `null`. Money is summed at full precision and
 * rounded once, to 6 decimals (hourly) and 4 decimals (total).
 *
 * @see docs/specs/POLICY_AND_COST.md#5-cost-estimation-algorithm
 */
export function estimateCost(input: {
  targetKind: TargetKind;
  candidate: CandidateShell & { ir: EnvironmentIR };
  spec: NormalizedSpec;
  pricing: PricingCatalog | null;
  ttlHours: number;
}): CostEstimate {
  const { targetKind, candidate, spec, pricing, ttlHours } = input;
  const pricingVersion = pricing === null ? 'none' : pricing.version;

  if (targetKind !== 'aws') {
    return {
      status: 'exact',
      hourlyUsd: '0',
      totalUsd: '0',
      oneTimeUsd: '0',
      lineItems: [],
      assumptions: ['Local targets incur no cloud charges.'],
      pricingVersion,
    };
  }
  if (pricing === null) {
    return {
      status: 'unknown',
      hourlyUsd: null,
      totalUsd: null,
      oneTimeUsd: null,
      lineItems: [],
      assumptions: ['No pricing catalog matches this target and region, so the cost is unknown.'],
      pricingVersion,
    };
  }
  if (candidate.aws === null)
    throw new AppError('INTERNAL', 'estimateCost: an aws candidate has no task size');

  const spot = candidate.aws.capacityProvider === 'FARGATE_SPOT';
  const vcpu = Dec.parse(String(candidate.aws.taskCpu)).div(Dec.parse('1024'));
  const gb = Dec.parse(String(candidate.aws.taskMemory)).div(Dec.parse('1024'));
  const containers = Dec.parse(String(spec.components.length));
  const builtImages = Dec.parse(
    String(spec.components.filter((c) => c.type === 'postgres' || c.build !== null).length),
  );

  const rate = (key: string) => pricing.rates[key];
  const assumption = (key: string): Dec | null => {
    const value = pricing.assumptions[key];
    return value === undefined ? null : Dec.parse(value);
  };
  const usedAssumptions: string[] = [];
  const useAssumption = (key: string): Dec | null => {
    const value = assumption(key);
    if (value !== null) usedAssumptions.push(`${key} = ${pricing.assumptions[key] ?? ''}`);
    return value;
  };

  const logsPerContainer = useAssumption('logs_gb_per_container_hour');
  const imageGb = useAssumption('image_gb');
  const buildMinutes = useAssumption('build_minutes_per_image');
  const hoursPerMonth = useAssumption('hours_per_month');

  const ecrMonthly = rate('ecr.storage_gb_month');
  const ecrHourlyRate =
    ecrMonthly === undefined || hoursPerMonth === null ? null : Dec.parse(ecrMonthly.usd).div(hoursPerMonth);

  const lines: Line[] = [
    line(
      'fargate',
      'vcpu',
      'vCPU-hour',
      vcpu,
      pricedRate(rate(spot ? 'fargate_spot.vcpu_hour' : 'fargate.vcpu_hour')),
    ),
    line(
      'fargate',
      'memory',
      'GB-hour',
      gb,
      pricedRate(rate(spot ? 'fargate_spot.gb_hour' : 'fargate.gb_hour')),
    ),
    line('public_ipv4', 'address', 'hour', Dec.parse('1'), pricedRate(rate('public_ipv4.hour'))),
    line(
      'cloudwatch_logs',
      'ingestion',
      'GB-hour',
      logsPerContainer === null ? null : logsPerContainer.mul(containers),
      pricedRate(rate('cloudwatch_logs.ingest_gb')),
    ),
    line(
      'ecr',
      'storage',
      'GB-hour',
      imageGb === null ? null : imageGb.mul(builtImages),
      ecrHourlyRate === null || ecrMonthly === undefined
        ? null
        : { dec: ecrHourlyRate, verified: ecrMonthly.verified },
    ),
  ];

  const oneTime = line(
    'codebuild',
    'build',
    'minute',
    buildMinutes === null ? null : buildMinutes.mul(builtImages),
    pricedRate(rate('codebuild.small_minute')),
  );
  // A one-time line has no hourly cost. Its hourly value is "0" when the rate exists.
  oneTime.item.hourlyUsd = oneTime.item.rateUsd === null ? null : '0';
  const oneTimeAmount = oneTime.hourly;

  const known = lines.flatMap((l) => (l.hourly === null ? [] : [l.hourly]));
  const hourly = known.length === 0 ? null : known.reduce((sum, v) => sum.add(v), Dec.ZERO);
  const total =
    hourly === null || oneTimeAmount === null
      ? null
      : hourly.mul(Dec.parse(String(ttlHours))).add(oneTimeAmount);

  const all = [...lines, oneTime];
  const items = all.map((l) => l.item);
  // A line is missing when its rate or its quantity is unknown.
  const missing = all.filter((l) => l.hourly === null).map((l) => l.item.dimension);
  const status: CostEstimate['status'] =
    missing.length > 0 ? 'partial' : items.some((i) => !i.verified) ? 'provisional' : 'estimated';

  const assumptions = [
    `Task size ${vcpu.toFixedTrim(3)} vCPU and ${gb.toFixedTrim(3)} GB on ${candidate.aws.capacityProvider}.`,
    `Containers: ${containers.toFixedTrim(0)}. Built images: ${builtImages.toFixedTrim(0)}.`,
    ...usedAssumptions.map((a) => `Assumption ${a}.`),
    'Estimates are not bills. Rates marked unverified are provisional.',
  ];
  if (status === 'partial')
    assumptions.push(`Total excludes items with missing rates: ${missing.join(', ')}.`);

  return {
    status,
    hourlyUsd: hourly === null ? null : hourly.toFixedTrim(HOURLY_DP),
    totalUsd: total === null ? null : total.toFixedTrim(TOTAL_DP),
    oneTimeUsd: oneTimeAmount === null ? null : oneTimeAmount.toFixedTrim(HOURLY_DP),
    lineItems: items,
    assumptions,
    pricingVersion,
  };
}

type PricedRate = { dec: Dec; verified: boolean };

function pricedRate(rate: { usd: string; verified: boolean } | undefined): PricedRate | null {
  return rate === undefined ? null : { dec: Dec.parse(rate.usd), verified: rate.verified };
}

/** Builds one line. The amount (`quantity` x `rate`) is `null` when the quantity or the rate is unknown. */
function line(
  resource: string,
  dimension: string,
  unit: string,
  quantity: Dec | null,
  rate: PricedRate | null,
): Line {
  const amount = quantity === null || rate === null ? null : quantity.mul(rate.dec);
  return {
    hourly: amount,
    item: {
      resource,
      dimension,
      quantity: quantity === null ? MISSING : quantity.toFixedTrim(9),
      unit,
      rateUsd: rate === null ? null : rate.dec.toFixedTrim(HOURLY_DP),
      hourlyUsd: amount === null ? null : amount.toFixedTrim(HOURLY_DP),
      verified: rate === null ? false : rate.verified,
    },
  };
}
