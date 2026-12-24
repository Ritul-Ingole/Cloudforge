import '@cloudforge/contracts/openapi';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { route } from '../../src/http/route.js';
import { buildOpenApiDocument, OpenApiBuildError } from '../../src/openapi/build.js';
import {
  API_DIR,
  buildDocument,
  collectRouteDefs,
  OPENAPI_FILE,
  documentText,
} from '../../scripts/openapi.js';
import { z } from 'zod';

const defs = collectRouteDefs();
const doc = buildDocument(defs);
type Operation = {
  operationId: string;
  security: Record<string, string[]>[];
  responses: Record<string, unknown>;
  'x-cloudforge-permission': string;
  'x-cloudforge-idempotent': boolean;
};
const operations = new Map<string, Operation & { method: string; path: string }>();
for (const [path, item] of Object.entries(doc.paths ?? {})) {
  for (const [method, op] of Object.entries(item)) {
    operations.set(`${method} ${path}`, { ...(op as Operation), method, path });
  }
}
const toTemplate = (p: string): string => p.replace(/:([A-Za-z0-9_]+)/g, '{$1}');

describe('T-API-06: the route registry and the document', () => {
  it('T-API-06: every route definition is an operation of the document with its operationId, permission and idempotency', () => {
    expect(defs).toHaveLength(99);
    for (const def of defs) {
      const op = operations.get(`${def.method} ${toTemplate(def.path)}`);
      expect(op, `${def.method} ${def.path} is not in the document`).toBeDefined();
      expect(op?.operationId).toBe(def.operationId);
      expect(op?.['x-cloudforge-permission']).toBe(def.permission);
      expect(op?.['x-cloudforge-idempotent']).toBe(def.idempotent === true);
    }
    expect(operations.size).toBe(defs.length);
  });

  it('T-API-06: the document has 99 operations with unique operationIds, the 8 webhook operations of CF-075 included', () => {
    const ids = [...operations.values()].map((o) => o.operationId);
    expect(ids).toHaveLength(99);
    expect(new Set(ids).size).toBe(99);
    // getOpenApi is served from the committed file and has no route.
    expect(ids).not.toContain('getOpenApi');
    for (const id of [
      'createWebhookSubscription',
      'listWebhookSubscriptions',
      'getWebhookSubscription',
      'updateWebhookSubscription',
      'deleteWebhookSubscription',
      'rotateWebhookSecret',
      'testWebhookSubscription',
      'listWebhookDeliveries',
    ]) {
      expect(ids, id).toContain(id);
    }
  });

  it('T-API-06: dev login is in the document (the generator forces it on)', () => {
    const login = operations.get('post /v1/auth/dev-login');
    expect(login?.operationId).toBe('devLogin');
    expect(login?.security).toEqual([]);
  });

  it('T-API-06: no future endpoint of API section 14 is documented', () => {
    const paths = Object.keys(doc.paths ?? {});
    for (const future of ['/hibernate', '/restore', '/drift-checks', '/drift-reports']) {
      expect(
        paths.filter((p) => p.includes(future)),
        future,
      ).toEqual([]);
    }
  });

  it('T-API-06: public routes carry empty security and the others name the session cookie', () => {
    for (const op of operations.values()) {
      const permission = op['x-cloudforge-permission'];
      if (permission === 'public') expect(op.security, op.operationId).toEqual([]);
      else expect(op.security[0], op.operationId).toEqual({ sessionCookie: [] });
    }
  });

  it('T-API-06: a bearer key is offered exactly where an API key scope holds the permission', () => {
    const bearer = (id: string): string[] | undefined =>
      [...operations.values()]
        .find((o) => o.operationId === id)
        ?.security.filter((s) => 'bearerApiKey' in s)
        .flatMap((s) => s['bearerApiKey'] ?? []);
    expect(bearer('getOrganization')).toEqual(['read']);
    expect(bearer('createEnvironment')).toEqual(['environments:write']);
    expect(bearer('approvePlan')).toEqual(['plans:approve-local']);
    expect(bearer('getSession')).toEqual([]);
    expect(bearer('updateOrganization')).toEqual([]);
  });

  it('T-API-06: there is no default response and every error response is the error envelope', () => {
    for (const op of operations.values()) {
      expect(Object.keys(op.responses), op.operationId).not.toContain('default');
      for (const [status, response] of Object.entries(op.responses)) {
        if (Number(status) < 400) continue;
        const ref = (response as { content?: Record<string, { schema?: { $ref?: string } }> }).content?.[
          'application/json'
        ]?.schema?.$ref;
        expect(ref, `${op.operationId} ${status}`).toBe('#/components/schemas/ErrorEnvelope');
      }
    }
  });

  it('T-API-06: the webhooks section describes the event envelope and the signature header', () => {
    const hook = doc.webhooks?.['domainEvent'] as
      { post: { parameters: { name: string }[]; requestBody: unknown; security: unknown[] } } | undefined;
    expect(hook?.post.parameters.map((p) => p.name)).toContain('CloudForge-Signature');
    expect(JSON.stringify(hook?.post.requestBody)).toContain('#/components/schemas/EventEnvelope');
    expect(hook?.post.security).toEqual([]);
  });

  it('T-API-06: the generator throws for a documented route without an operationId', () => {
    const bad = route({
      method: 'get',
      path: '/v1/orgs/:orgId/nothing',
      permission: 'org.read',
      responses: { 200: z.strictObject({ ok: z.boolean() }) },
      handler: () => Promise.resolve(),
    });
    expect(() => buildOpenApiDocument([bad], { version: '0.0.0' })).toThrow(OpenApiBuildError);
    expect(() => buildOpenApiDocument([bad], { version: '0.0.0' })).toThrow(
      /GET \/v1\/orgs\/:orgId\/nothing has no operationId/,
    );
  });

  it('T-API-06: the generator throws for a repeated operationId and for a route without a success response', () => {
    const one = route({
      method: 'get',
      path: '/v1/a',
      permission: 'public',
      operationId: 'same',
      responses: { 200: null },
      handler: () => Promise.resolve(),
    });
    const two = route({ ...one, path: '/v1/b' });
    expect(() => buildOpenApiDocument([one, two], { version: '0.0.0' })).toThrow(/used twice/);
    const none = route({ ...one, operationId: 'none', responses: {} });
    expect(() => buildOpenApiDocument([none], { version: '0.0.0' })).toThrow(/no success response/);
  });

  it('T-API-06: the output is deterministic and the committed file is the generated text', () => {
    expect(documentText(buildDocument())).toBe(documentText(doc));
    expect(readFileSync(OPENAPI_FILE, 'utf8')).toBe(documentText(doc));
    expect(API_DIR.endsWith('apps/api')).toBe(true);
  });

  it('T-API-06: no response schema is empty at the top level', () => {
    for (const op of operations.values()) {
      for (const [status, response] of Object.entries(op.responses)) {
        const content = (response as { content?: Record<string, { schema?: object }> }).content;
        for (const media of Object.values(content ?? {})) {
          expect(Object.keys(media.schema ?? {}).length, `${op.operationId} ${status}`).toBeGreaterThan(0);
        }
      }
    }
  });
});
