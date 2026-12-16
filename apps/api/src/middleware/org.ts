import { AppError } from '@cloudforge/core';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { ApiDeps } from '../deps.js';
import { getContext } from '../context.js';
import { pathUuid } from '../http/validate.js';

/**
 * Tenant resolution for `/v1/orgs/:orgId/*`. The `orgId` must be a UUID. A signed-in user who is
 * not a member gets `NOT_FOUND`, the same answer as for an organization that does not exist.
 * An API key is bound to one organization: any other organization is `NOT_FOUND` too. Anonymous
 * requests pass through so the route answers `UNAUTHENTICATED` (and unknown paths stay 404).
 *
 * @see docs/specs/AUTH_AND_TENANCY.md#7-tenant-resolution
 */
export function resolveOrg(deps: ApiDeps): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    const run = async (): Promise<void> => {
      const orgId = pathUuid(req.params['orgId'], 'orgId');
      const ctx = getContext(req);
      const { principal } = ctx;
      if (principal.kind === 'anonymous') return;
      const notFound = new AppError('NOT_FOUND', 'Organization not found.');
      if (principal.kind === 'api_key') {
        if (principal.organizationId !== orgId) throw notFound;
        const keyOrg = await deps.db.global.organizations.findById(orgId);
        if (keyOrg === null) throw notFound;
        ctx.org = { id: keyOrg.id, slug: keyOrg.slug, role: null };
        return;
      }
      const membership = await deps.db.forOrg(orgId).memberships.get(principal.userId);
      if (membership === null) throw notFound;
      const org = await deps.db.global.organizations.findById(orgId);
      if (org === null) throw notFound;
      ctx.org = { id: org.id, slug: org.slug, role: membership.role };
    };
    run().then(() => {
      next();
    }, next);
  };
}
