import type { EnvironmentService } from '@cloudforge/application';
import type { StreamQuery } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { Response } from 'express';
import type { TypedRequest } from '../../http/route.js';
import type { Authorizer } from '../../middleware/authorize.js';
import type { SseHub } from '../../sse/hub.js';
import { loadReplay, parseLastEventId } from '../../sse/replay.js';

/**
 * `GET /v1/orgs/{orgId}/stream`: the organization's domain events as Server-Sent Events.
 *
 * Order: authorization and the environment check, then the connection limits (each answers with a normal JSON
 * error, before any header). Then the subscription is registered so live events are buffered, the headers go
 * out, the replay for `Last-Event-ID` is sent, and the buffered live events follow. Credentials are checked at
 * connect only.
 *
 * @see docs/specs/API.md#10-operations-logs-and-streaming
 * @see docs/specs/EVENTS.md#5-sse-consumption
 */
export function streamEvents(
  hub: SseHub,
  environments: EnvironmentService,
  authz: Authorizer,
  db: Parameters<typeof loadReplay>[0],
  logger: { error(obj: unknown, msg: string): void },
) {
  return async (req: TypedRequest<unknown, StreamQuery>, res: Response): Promise<void> => {
    const org = req.ctx.org;
    if (org === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
    const subject = await authz.subject(req);
    const { principal } = subject;
    if (principal.kind === 'anonymous') throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
    const environmentId = req.query.environmentId ?? null;
    // `get` checks environments.read and answers NOT_FOUND for an unknown or foreign environment.
    if (environmentId !== null) await environments.get(org.id, subject, environmentId);

    const conn = hub.createConnection({
      sink: res,
      organizationId: org.id,
      principalKey: principal.kind === 'user' ? `user:${principal.userId}` : `key:${principal.apiKeyId}`,
      environmentId,
    });
    hub.subscribe(conn); // throws RATE_LIMITED (429) before anything was written
    conn.open();
    try {
      const lastSeq = parseLastEventId(req.header('last-event-id'));
      if (lastSeq !== null) {
        const replay = await loadReplay(db, { organizationId: org.id, environmentId, lastSeq });
        if (replay.kind === 'resync') conn.resync();
        else conn.replay(replay.events);
      }
      conn.markReady();
    } catch (err) {
      // The headers are out: nothing can be answered any more, so log and end the stream.
      logger.error({ err }, 'sse: replay failed');
      conn.close('destroy');
    }
  };
}
