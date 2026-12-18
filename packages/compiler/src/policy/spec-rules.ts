import { pCostHourlyMax } from './rules/p-cost-hourly-max.js';
import { pCostKnown } from './rules/p-cost-known.js';
import { pCostProvisional } from './rules/p-cost-provisional.js';
import { pCostTotalMax } from './rules/p-cost-total-max.js';
import { pDbNotPublic } from './rules/p-db-not-public.js';
import { pImageAllowlist } from './rules/p-image-allowlist.js';
import { pPublicExposure } from './rules/p-public-exposure.js';
import { pPublicIngress } from './rules/p-public-ingress.js';
import { pRegionAllowed } from './rules/p-region-allowed.js';
import { pSecretLiteral } from './rules/p-secret-literal.js';
import { pSizeMax } from './rules/p-size-max.js';
import { pSpotInterruption } from './rules/p-spot-interruption.js';
import { pTargetKindAllowed } from './rules/p-target-kind-allowed.js';
import { pTrustedBuild } from './rules/p-trusted-build.js';
import { pTtlMax } from './rules/p-ttl-max.js';
import type { SpecRule } from './types.js';

/** The fifteen spec rules of POLICY_AND_COST section 3, sorted by ID. */
export const SPEC_RULES: readonly SpecRule[] = [
  pCostHourlyMax,
  pCostKnown,
  pCostProvisional,
  pCostTotalMax,
  pDbNotPublic,
  pImageAllowlist,
  pPublicExposure,
  pPublicIngress,
  pRegionAllowed,
  pSecretLiteral,
  pSizeMax,
  pSpotInterruption,
  pTargetKindAllowed,
  pTrustedBuild,
  pTtlMax,
];
