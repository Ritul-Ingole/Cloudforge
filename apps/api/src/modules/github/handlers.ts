import type { GithubInstallationService } from '@cloudforge/application';
import type { ListCandidatesQuery } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { Response } from 'express';
import type { ApiDeps } from '../../deps.js';
import { respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';
import { pathUuid } from '../../http/validate.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { toGithubInstallationDto } from './mappers.js';

function orgId(req: TypedRequest<unknown, unknown>): string {
  const org = req.ctx.org;
  if (org === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
  return org.id;
}

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/** `GET /v1/github/app`: whether GitHub is enabled and the app slug. Never any credential. */
export function getGithubApp(deps: ApiDeps) {
  return (_req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const { github } = deps.config;
    respond(res, 200, { enabled: github.enabled, appSlug: github.enabled ? github.slug : null });
    return Promise.resolve();
  };
}

/** `POST /v1/orgs/{orgId}/github/install-links`. */
export function createInstallLink(installs: GithubInstallationService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const link = await authz.guard(req, 'github.manage', async () =>
      installs.createInstallLink(orgId(req), await authz.subject(req)),
    );
    respond(res, 200, link);
  };
}

/**
 * `GET /v1/github/setup`: GitHub sends the browser here after an install. Every outcome is a
 * redirect built from fixed paths and, after the state and session checks, the slug read from the
 * database. Nothing from the query string reaches a redirect.
 */
export function completeGithubInstall(deps: ApiDeps, installs: GithubInstallationService) {
  const { webOrigin } = deps.config.http;
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const query = req.query as Record<string, unknown>;
    const { principal } = req.ctx;
    const outcome = await installs.complete({
      state: text(query['state']),
      installationId: text(query['installation_id']),
      setupAction: text(query['setup_action']),
      sessionUserId: principal.kind === 'user' ? principal.userId : null,
    });
    switch (outcome.kind) {
      case 'sign_in':
        res.redirect(302, `${webOrigin}/sign-in`);
        return;
      case 'linked':
        res.redirect(
          302,
          `${webOrigin}/o/${encodeURIComponent(outcome.orgSlug)}/settings/github?installed=1`,
        );
        return;
      case 'error':
        res.redirect(
          302,
          `${webOrigin}/o/${encodeURIComponent(outcome.orgSlug)}/settings/github?error=${outcome.code}`,
        );
        return;
    }
  };
}

/** `GET /v1/orgs/{orgId}/github/installations`. */
export function listGithubInstallations(installs: GithubInstallationService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const rows = await installs.list(orgId(req), await authz.subject(req));
    respond(res, 200, rows.map(toGithubInstallationDto));
  };
}

/** `GET /v1/orgs/{orgId}/github/installations/{installationRecordId}/repositories`. */
export function listInstallationRepositories(installs: GithubInstallationService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, ListCandidatesQuery>, res: Response): Promise<void> => {
    const { limit, cursor } = req.query;
    const page = await installs.listCandidates(
      orgId(req),
      await authz.subject(req),
      pathUuid(req.params['installationRecordId'], 'installationRecordId'),
      { limit, ...(cursor === undefined ? {} : { cursor }) },
    );
    respond(res, 200, page);
  };
}
