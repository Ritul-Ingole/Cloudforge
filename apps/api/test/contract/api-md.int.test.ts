import '@cloudforge/contracts/openapi';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildDocument, collectRouteDefs } from '../../scripts/openapi.js';
import { PACK_API_MD, parseApiMd } from './api-md.js';

/** GitHub CI has no Instructions/ (git-ignored). Only the comparison with API.md is skipped there. */
const hasPack = existsSync(PACK_API_MD);

/**
 * `GET /v1/openapi.json` is served from the committed file. It has no route in the registry, so it has no owner in
 * the code and is not an operation of the generated document.
 */
const SERVED_FROM_FILE = new Set(['getOpenApi']);

/**
 * Operations whose API.md table row and route disagree on purpose. Each has a reason; nothing else may differ.
 *
 * - completeGithubInstall: the table says `github.manage` "in state org". The route is not under an org path, so the
 *   permission is checked in the handler against the org in the signed state, and the route itself only needs a session.
 * - removeMember: the table says `members.manage` or self-leave. The route needs only `org.read`, because a member may
 *   leave; the handler checks `members.manage` for anyone else. The table also lists S only; both agree on that.
 */
const PERMISSION_EXCEPTIONS: Readonly<
  Record<string, { permission: string; reason: string; keyScopes?: string[]; session?: boolean }>
> = {
  completeGithubInstall: {
    // The route is public: the handler reads the session itself and redirects to sign-in when there is none, because
    // GitHub sends the browser here. The document therefore lists no security for it, although API.md lists S.
    permission: 'public',
    session: false,
    reason: 'the handler reads the session and checks github.manage in the state org',
  },
  removeMember: {
    permission: 'org.read',
    // The route permission is org.read, which the `read` key scope holds, so the document offers that scope although
    // API.md lists the row as S only. The handler still refuses a key that is not the member (see the handoff).
    keyScopes: ['read'],
    reason: 'a member may remove themselves; the handler checks members.manage for others',
  },
};

/**
 * Rows whose Auth column lists S only, while the route permission belongs to an API key scope in
 * `API_KEY_SCOPE_PERMISSIONS`. The authorizer lets such a key through, and AUTHZ_MATRIX (which that table is tested
 * against) agrees, so the document offers the key. The API.md table is the one that is behind. Reported in the
 * handoff for a documentation fix; nothing else may differ.
 */
const KEY_SCOPE_BEHIND_TABLE: Readonly<Record<string, string[]>> = {
  archiveProject: ['environments:write'],
  archiveSpec: ['environments:write'],
  getArchitectProposal: ['read'],
  listDiagnoses: ['read'],
  putComponentOverrides: ['environments:write'],
  updateProject: ['environments:write'],
};

const pending: string[] = JSON.parse(
  readFileSync(path.join(import.meta.dirname, 'pending-operations.json'), 'utf8'),
) as string[];

const defs = collectRouteDefs();
const doc = buildDocument(defs);

describe.skipIf(!hasPack)('T-API-06: the document against API.md sections 4 to 13', () => {
  const rows = hasPack ? parseApiMd() : [];
  const byId = new Map(rows.map((r) => [r.operationId, r]));
  const defById = new Map(defs.map((d) => [d.operationId, d]));

  it('T-API-06: the parser finds the operation tables (100 rows)', () => {
    expect(rows.length, 'the parser found no rows in API.md').toBeGreaterThan(0);
    expect(rows).toHaveLength(100);
    expect(byId.size).toBe(rows.length);
  });

  it('T-API-06: every operationId of the tables is a route, a named later operation, or served from the file', () => {
    const missing = rows
      .map((r) => r.operationId)
      .filter((id) => !defById.has(id) && !pending.includes(id) && !SERVED_FROM_FILE.has(id));
    expect(missing, 'documented in API.md but not in the code').toEqual([]);
  });

  it('T-API-06: every route has a row in the tables', () => {
    const extra = defs.map((d) => d.operationId ?? '').filter((id) => !byId.has(id));
    expect(extra, 'in the code but not in API.md').toEqual([]);
  });

  it('T-API-06: pending-operations.json holds exactly the eight webhook subscription operations', () => {
    expect([...pending].sort()).toEqual(
      [
        'createWebhookSubscription',
        'deleteWebhookSubscription',
        'getWebhookSubscription',
        'listWebhookDeliveries',
        'listWebhookSubscriptions',
        'rotateWebhookSecret',
        'testWebhookSubscription',
        'updateWebhookSubscription',
      ].sort(),
    );
  });

  it('T-API-06: a pending entry that has a route, or is not in API.md, fails', () => {
    for (const id of pending) {
      expect(defById.has(id), `${id} is implemented, so remove it from pending-operations.json`).toBe(false);
      expect(byId.has(id), `${id} is not in API.md`).toBe(true);
    }
  });

  it('T-API-06: method, path, idempotency, permission and auth agree with the tables', () => {
    for (const row of rows) {
      const def = defById.get(row.operationId);
      if (def === undefined) continue;
      const where = `${row.operationId} (${row.method.toUpperCase()} ${row.path})`;
      expect(`${def.method} ${def.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}')}`, where).toBe(
        `${row.method} ${row.path}`,
      );
      expect(def.idempotent === true, `${where}: the (I) marker`).toBe(row.idempotent);

      const exception = PERMISSION_EXCEPTIONS[row.operationId];
      if (exception === undefined) {
        const expected = row.permission ?? (row.auth.none || row.auth.github ? 'public' : 'authenticated');
        // A row with a permission cell that has no backticked name (revokeApproval: "approver or admin") is checked below.
        if (row.operationId !== 'revokeApproval')
          expect(def.permission, `${where}: permission`).toBe(expected);
      } else {
        expect(def.permission, `${where}: ${exception.reason}`).toBe(exception.permission);
      }

      const op = Object.values(doc.paths?.[row.path.replace('{orgId}', '{orgId}')] ?? {}).find(
        (o) => (o as { operationId?: string }).operationId === row.operationId,
      ) as { security: Record<string, string[]>[] } | undefined;
      expect(op, `${where}: not in the document`).toBeDefined();
      const security = op?.security ?? [];
      const session = security.some((s) => 'sessionCookie' in s);
      const scopes = security.flatMap((s) => s['bearerApiKey'] ?? []).sort();
      expect(session, `${where}: session auth`).toBe(exception?.session ?? row.auth.session);
      expect(scopes, `${where}: key scopes`).toEqual(
        (exception?.keyScopes ?? KEY_SCOPE_BEHIND_TABLE[row.operationId] ?? [...row.auth.scopes]).sort(),
      );
    }
  });

  it('T-API-06: the six rows where the table is behind the authorizer are exactly those named', () => {
    const rows = parseApiMd();
    for (const id of Object.keys(KEY_SCOPE_BEHIND_TABLE)) {
      const row = rows.find((r) => r.operationId === id);
      expect(row?.auth.key, `${id}: the table lists no key, which is why it is named`).toBe(false);
    }
  });

  it('T-API-06: the permission of revokeApproval is the one that API.md describes in words', () => {
    // "approver or plans.approve_* admin": the route needs a session; the handler decides between the two.
    expect(defById.get('revokeApproval')?.permission).toBe('authenticated');
  });

  it('T-API-06: declared success statuses and error statuses cover the tables', () => {
    for (const row of rows) {
      const def = defById.get(row.operationId);
      if (def === undefined) continue;
      const success = Object.keys(def.responses ?? {}).map(Number);
      const named = [...row.success.matchAll(/`(\d{3})\b/g)].map((m) => Number(m[1]));
      for (const status of named.filter((s) => s < 400)) {
        expect(success, `${row.operationId}: success ${String(status)} of the table`).toContain(status);
      }
      for (const status of row.errorStatuses) {
        const operation = Object.values(doc.paths?.[row.path] ?? {}).find(
          (o) => (o as { operationId?: string }).operationId === row.operationId,
        ) as { responses?: Record<string, unknown> } | undefined;
        const documented = Object.keys(operation?.responses ?? {}).map(Number);
        expect(documented, `${row.operationId}: error ${String(status)} of the table`).toContain(status);
      }
    }
  });
});

describe('T-API-06: the later-task list', () => {
  it('T-API-06: no pending operation is in the document yet', () => {
    const ids = new Set<string>();
    for (const item of Object.values(doc.paths ?? {})) {
      for (const op of Object.values(item)) ids.add((op as { operationId: string }).operationId);
    }
    for (const id of pending) expect(ids.has(id), id).toBe(false);
  });
});
