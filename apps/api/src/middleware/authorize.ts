import { assertCan } from '@cloudforge/application';
import type { AuthzSubject, Permission } from '@cloudforge/application';
import { DEFAULT_ORG_POLICY, OrgPolicySettingsSchema } from '@cloudforge/contracts';
import type { OrgPolicySettings } from '@cloudforge/contracts';
import { AppError, isAppError } from '@cloudforge/core';
import { appendAudit } from '@cloudforge/db';
import type { RequestContext } from '../context.js';
import type { ApiDeps } from '../deps.js';
import type { RouteAuthorizer } from '../http/route.js';

/** The parts of a request the authorizer needs; a `TypedRequest` satisfies it. */
export type AuthzRequest = { method: string; ctx: RequestContext };

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
/** At most one `authz.denied` row per principal and permission in this window. */
const SAMPLE_WINDOW_MS = 60_000;
const SAMPLER_MAX_ENTRIES = 1000;

export type Authorizer = RouteAuthorizer & {
  /** The subject of the current request. Available to handlers of routes that declared a permission. */
  subject(req: AuthzRequest): Promise<AuthzSubject>;
  /**
   * Runs `fn`. When it fails with `FORBIDDEN` or `SCOPE_INSUFFICIENT` on an unsafe method, records a
   * sampled `authz.denied` audit row (same path as the route-level check) and rethrows.
   */
  guard<T>(req: AuthzRequest, permission: Permission, fn: () => Promise<T>): Promise<T>;
};

/**
 * Builds the request's authorization subject (role from the membership, org policy loaded once per
 * request) and enforces the route's declared permission.
 *
 * @see docs/specs/AUTH_AND_TENANCY.md#6-authorization
 */
export function createAuthorizer(deps: ApiDeps): Authorizer {
  const subjects = new WeakMap<AuthzRequest, Promise<AuthzSubject>>();
  const lastDenied = new Map<string, number>();

  async function loadPolicy(orgId: string): Promise<OrgPolicySettings> {
    const row = await deps.db.forOrg(orgId).orgPolicies.get();
    return row === null ? DEFAULT_ORG_POLICY : OrgPolicySettingsSchema.parse(row.settings);
  }

  function subject(req: AuthzRequest): Promise<AuthzSubject> {
    let pending = subjects.get(req);
    if (pending === undefined) {
      const { ctx } = req;
      pending = (async () => ({
        principal: ctx.principal,
        role: ctx.org?.role ?? null,
        orgPolicy: ctx.org === undefined ? DEFAULT_ORG_POLICY : await loadPolicy(ctx.org.id),
      }))();
      subjects.set(req, pending);
    }
    return pending;
  }

  async function recordDenied(req: AuthzRequest, permission: Permission): Promise<void> {
    if (!UNSAFE_METHODS.has(req.method)) return;
    const { ctx } = req;
    const { principal } = ctx;
    if (principal.kind === 'anonymous') return;
    const principalId = principal.kind === 'user' ? principal.userId : principal.apiKeyId;
    const key = `${principal.kind}:${principalId}:${permission}`;
    const now = deps.clock.now().getTime();
    const last = lastDenied.get(key);
    if (last !== undefined && now - last < SAMPLE_WINDOW_MS) return;
    if (lastDenied.size >= SAMPLER_MAX_ENTRIES) {
      for (const [k, at] of lastDenied) if (now - at >= SAMPLE_WINDOW_MS) lastDenied.delete(k);
    }
    lastDenied.set(key, now);
    await appendAudit(deps.db, {
      organizationId: ctx.org?.id ?? null,
      actor: { type: principal.kind, id: principalId },
      action: 'authz.denied',
      outcome: 'denied',
      requestId: ctx.requestId,
      metadata: { permission },
    });
  }

  function isDenial(err: unknown): boolean {
    return isAppError(err) && (err.code === 'FORBIDDEN' || err.code === 'SCOPE_INSUFFICIENT');
  }

  return {
    subject,
    async check(req, permission) {
      try {
        assertCan(await subject(req), permission);
      } catch (err) {
        if (isDenial(err)) await recordDenied(req, permission);
        throw err;
      }
    },
    async guard(req, permission, fn) {
      try {
        return await fn();
      } catch (err) {
        if (isDenial(err)) await recordDenied(req, permission);
        throw err;
      }
    },
  };
}

/** Error for handlers that need an organization the middleware did not resolve. */
export function orgNotFound(): AppError {
  return new AppError('NOT_FOUND', 'Organization not found.');
}
