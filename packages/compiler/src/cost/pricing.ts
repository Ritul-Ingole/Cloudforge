import type { PricingCatalog, TargetKind } from '@cloudforge/contracts';
import { PricingCatalogSchema } from '@cloudforge/contracts';
import { compareUtf8 } from '../stages/resolve.js';
import awsCatalogJson from '../../pricing/aws-ap-south-1.2026-12-09.json' with { type: 'json' };
import localCatalogJson from '../../pricing/local.2026-12-09.json' with { type: 'json' };

/** The committed catalogs, validated when the module loads. A bad file fails fast. */
export const PRICING_CATALOGS: readonly PricingCatalog[] = [
  PricingCatalogSchema.parse(localCatalogJson),
  PricingCatalogSchema.parse(awsCatalogJson),
];

/**
 * Picks the newest catalog for a target. `simulated` and `local_docker` use a `local` catalog for any
 * region. `aws` needs a catalog whose region equals `region`; a null region matches nothing. Newest is
 * the highest `retrievedAt`, ties broken by the larger `version` (UTF-8 byte order).
 */
export function selectPricing(
  catalogs: readonly PricingCatalog[],
  kind: TargetKind,
  region: string | null,
): PricingCatalog | null {
  let best: PricingCatalog | null = null;
  for (const catalog of catalogs) {
    const matches =
      kind === 'aws'
        ? catalog.targetKind === 'aws' && region !== null && catalog.region === region
        : catalog.targetKind === 'local';
    if (!matches) continue;
    if (best === null || isNewer(catalog, best)) best = catalog;
  }
  return best;
}

function isNewer(a: PricingCatalog, b: PricingCatalog): boolean {
  const byDate = compareUtf8(a.retrievedAt, b.retrievedAt);
  return byDate === 0 ? compareUtf8(a.version, b.version) > 0 : byDate > 0;
}

export function pricingFor(kind: TargetKind, region: string | null): PricingCatalog | null {
  return selectPricing(PRICING_CATALOGS, kind, region);
}
