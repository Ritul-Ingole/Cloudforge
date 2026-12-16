import type { ApiKeyService } from '@cloudforge/application';
import { actorOf } from '@cloudforge/application';
import type { CreateApiKeyRequest } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { Response } from 'express';
import { noContent, respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';
import { pathUuid } from '../../http/validate.js';
import { toApiKeyDto } from './mappers.js';

function orgId(req: TypedRequest<unknown, unknown>): string {
  const org = req.ctx.org;
  if (org === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
  return org.id;
}

function actor(req: TypedRequest<unknown, unknown>) {
  const found = actorOf(req.ctx.principal);
  if (found === null) throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
  return found;
}

/** `POST /v1/orgs/{orgId}/api-keys`. The full key is in this response only. */
export function createApiKey(keys: ApiKeyService) {
  return async (req: TypedRequest<CreateApiKeyRequest, unknown>, res: Response): Promise<void> => {
    const created = await keys.create(orgId(req), actor(req), req.body, { requestId: req.ctx.requestId });
    respond(res, 201, { apiKey: toApiKeyDto(created.apiKey), secret: created.secret });
  };
}

/** `GET /v1/orgs/{orgId}/api-keys`. */
export function listApiKeys(keys: ApiKeyService) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    respond(res, 200, (await keys.list(orgId(req))).map(toApiKeyDto));
  };
}

/** `DELETE /v1/orgs/{orgId}/api-keys/{keyId}`. */
export function revokeApiKey(keys: ApiKeyService) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const keyId = pathUuid(req.params['keyId'], 'keyId');
    await keys.revoke(orgId(req), actor(req), keyId, { requestId: req.ctx.requestId });
    noContent(res);
  };
}
