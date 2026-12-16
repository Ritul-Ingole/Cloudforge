import type { AuditEventsQuery } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { AuditEventRow } from '@cloudforge/db';
import type { Response } from 'express';
import type { ApiDeps } from '../../deps.js';
import { paginate } from '../../http/paginate.js';
import { respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';
import { toAuditEventDto } from './mappers.js';

/** `GET /v1/orgs/{orgId}/audit-events`: filtered, newest first, cursor-paginated. */
export function listAuditEvents(deps: ApiDeps) {
  return async (req: TypedRequest<unknown, AuditEventsQuery>, res: Response): Promise<void> => {
    const org = req.ctx.org;
    if (org === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
    const { limit, cursor, action, actorId, from, to } = req.query;
    const orgId = org.id;
    const repo = deps.db.forOrg(orgId).audit;
    const filter = {
      ...(action === undefined ? {} : { action }),
      ...(actorId === undefined ? {} : { actorId }),
      ...(from === undefined ? {} : { from: new Date(from) }),
      ...(to === undefined ? {} : { to: new Date(to) }),
    };

    const page = await paginate<AuditEventRow>({
      limit,
      cursor,
      sort: { field: 'occurredAt', dir: 'desc' },
      keyKind: 'iso-date',
      fetch: (after, take) =>
        repo.listPage(filter, {
          after: after === null ? null : { occurredAt: new Date(after.k), id: after.id },
          take,
        }),
      keyOf: (row) => row.occurredAt.toISOString(),
      idOf: (row) => row.id,
    });

    // shortcut: one lookup per distinct actor on the page; pages hold at most 100 rows.
    const names = new Map<string, string>();
    async function nameOf(row: AuditEventRow): Promise<string> {
      if (row.actorType === 'system') return 'system';
      if (row.actorType === 'github') return 'GitHub';
      if (row.actorId === null) return 'unknown';
      const cacheKey = `${row.actorType}:${row.actorId}`;
      const cached = names.get(cacheKey);
      if (cached !== undefined) return cached;
      const found =
        row.actorType === 'user'
          ? (await deps.db.global.users.findById(row.actorId))?.displayName
          : (await deps.db.forOrg(orgId).apiKeys.get(row.actorId))?.name;
      const name = found ?? 'unknown';
      names.set(cacheKey, name);
      return name;
    }

    const items = [];
    for (const row of page.items) items.push(toAuditEventDto(row, await nameOf(row)));
    respond(res, 200, { items, nextCursor: page.nextCursor });
  };
}
