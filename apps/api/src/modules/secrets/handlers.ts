import type { SecretService } from '@cloudforge/application';
import { SecretNameSchema } from '@cloudforge/contracts';
import type { PutSecretRequest } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { Response } from 'express';
import { noContent, respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { toSecretDto } from './mappers.js';

function orgId(req: TypedRequest<unknown, unknown>): string {
  const org = req.ctx.org;
  if (org === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
  return org.id;
}

function secretName(value: string | string[] | undefined): string {
  const parsed = SecretNameSchema.safeParse(value);
  if (!parsed.success) {
    throw new AppError('VALIDATION_FAILED', 'The request is invalid.', {
      details: [{ path: '/name', code: 'invalid_name', message: 'Must match ^[a-z][a-z0-9-]{1,62}$.' }],
    });
  }
  return parsed.data;
}

/** `GET /v1/orgs/{orgId}/secrets`. Names only. */
export function listSecrets(secrets: SecretService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    respond(res, 200, (await secrets.list(orgId(req), await authz.subject(req))).map(toSecretDto));
  };
}

/** `PUT /v1/orgs/{orgId}/secrets/{name}`. */
export function putSecret(secrets: SecretService, authz: Authorizer) {
  return async (req: TypedRequest<PutSecretRequest, unknown>, res: Response): Promise<void> => {
    const name = secretName(req.params['name']);
    const saved = await authz.guard(req, 'secrets.write', async () =>
      secrets.put(orgId(req), await authz.subject(req), name, req.body.value, {
        requestId: req.ctx.requestId,
      }),
    );
    respond(res, 200, toSecretDto(saved));
  };
}

/** `DELETE /v1/orgs/{orgId}/secrets/{name}`. */
export function deleteSecret(secrets: SecretService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const name = secretName(req.params['name']);
    await authz.guard(req, 'secrets.write', async () =>
      secrets.delete(orgId(req), await authz.subject(req), name, { requestId: req.ctx.requestId }),
    );
    noContent(res);
  };
}
