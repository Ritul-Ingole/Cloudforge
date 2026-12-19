import type { AnalysisService, ComponentOverridesService } from '@cloudforge/application';
import type {
  CreateAnalysisRequest,
  ListAnalysesQuery,
  PutComponentOverridesRequest,
} from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { Response } from 'express';
import { paginate } from '../../http/paginate.js';
import { respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';
import { pathUuid } from '../../http/validate.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { toOperationDto } from '../operations/mappers.js';
import { etagOf, parseIfMatch } from '../policy/mappers.js';
import { toAnalysisDto, toOverridesDto } from './mappers.js';

function orgId(req: TypedRequest<unknown, unknown>): string {
  const org = req.ctx.org;
  if (org === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
  return org.id;
}

const projectId = (req: TypedRequest<unknown, unknown>): string =>
  pathUuid(req.params['projectId'], 'projectId');

/** `POST /v1/orgs/{orgId}/projects/{projectId}/analyses`. */
export function createAnalysis(analyses: AnalysisService, authz: Authorizer) {
  return async (req: TypedRequest<CreateAnalysisRequest, unknown>, res: Response): Promise<void> => {
    const id = projectId(req);
    const created = await authz.guard(req, 'analyses.create', async () =>
      analyses.create(orgId(req), await authz.subject(req), id, req.body, { requestId: req.ctx.requestId }),
    );
    res.setHeader('Location', `/v1/orgs/${orgId(req)}/operations/${created.operation.row.id}`);
    respond(res, 202, {
      analysis: toAnalysisDto(created.analysis),
      operation: toOperationDto(created.operation),
    });
  };
}

/** `GET /v1/orgs/{orgId}/projects/{projectId}/analyses`, newest first. */
export function listAnalyses(analyses: AnalysisService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, ListAnalysesQuery>, res: Response): Promise<void> => {
    const id = projectId(req);
    const subject = await authz.subject(req);
    const page = await paginate({
      limit: req.query.limit,
      cursor: req.query.cursor,
      sort: { field: 'createdAt', dir: 'desc' },
      keyKind: 'iso-date',
      fetch: (after, take) =>
        analyses.list(
          orgId(req),
          subject,
          id,
          after === null ? null : { k: String(after.k), id: after.id },
          take,
        ),
      keyOf: (view) => view.row.createdAt.toISOString(),
      idOf: (view) => view.row.id,
    });
    respond(res, 200, { items: page.items.map(toAnalysisDto), nextCursor: page.nextCursor });
  };
}

/** `GET /v1/orgs/{orgId}/analyses/{analysisId}`. */
export function getAnalysis(analyses: AnalysisService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const id = pathUuid(req.params['analysisId'], 'analysisId');
    respond(res, 200, toAnalysisDto(await analyses.get(orgId(req), await authz.subject(req), id)));
  };
}

/** `GET /v1/orgs/{orgId}/projects/{projectId}/component-overrides`. */
export function getComponentOverrides(overrides: ComponentOverridesService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const view = await overrides.get(orgId(req), await authz.subject(req), projectId(req));
    res.setHeader('ETag', etagOf(view.version));
    respond(res, 200, toOverridesDto(view));
  };
}

/** `PUT /v1/orgs/{orgId}/projects/{projectId}/component-overrides`. Needs `If-Match`. */
export function putComponentOverrides(overrides: ComponentOverridesService, authz: Authorizer) {
  return async (req: TypedRequest<PutComponentOverridesRequest, unknown>, res: Response): Promise<void> => {
    const ifMatch = parseIfMatch(req.header('if-match'));
    const id = projectId(req);
    const view = await authz.guard(req, 'projects.write', async () =>
      overrides.put(orgId(req), await authz.subject(req), id, req.body.overrides, ifMatch),
    );
    res.setHeader('ETag', etagOf(view.version));
    respond(res, 200, toOverridesDto(view));
  };
}
