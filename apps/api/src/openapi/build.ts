// First on purpose: this subpath adds `.openapi()` to Zod before any contract schema is created.
import { registerComponents } from '@cloudforge/contracts/openapi';
import { OpenAPIRegistry, OpenApiGeneratorV31 } from '@asteasolutions/zod-to-openapi';
import type { RouteConfig } from '@asteasolutions/zod-to-openapi';
import { API_KEY_SCOPE_PERMISSIONS } from '@cloudforge/application';
import { ErrorEnvelopeSchema, EventEnvelopeSchema, WebhookPingEnvelopeSchema } from '@cloudforge/contracts';
import { z } from 'zod';
import type { ResponseSpec, RouteDef } from '../http/route.js';

/**
 * Builds the OpenAPI 3.1 document from the route definitions and the contracts (ADR-0006). The output is deterministic:
 * routes are registered sorted by path and method, and every object key is sorted by code point.
 *
 * @see docs/specs/API.md#1-conventions
 */

/** The document type, taken from the generator so this package needs no direct `openapi3-ts` import. */
export type OpenApiDocument = ReturnType<OpenApiGeneratorV31['generateDocument']>;

const SESSION_COOKIE = 'cf_session';

/** Operations that need `If-Match` and answer with an `ETag` (API.md section 1.3). */
const IF_MATCH_OPERATIONS = new Set(['putComponentOverrides', 'updateOrgPolicy', 'updateTarget']);
const ETAG_OPERATIONS = new Set([
  ...IF_MATCH_OPERATIONS,
  'getComponentOverrides',
  'getOrgPolicy',
  'getTarget',
]);

/** The GitHub webhook is public in the permission sense and signed instead (API.md section 2). */
const GITHUB_SIGNATURE_OPERATION = 'receiveGithubWebhook';

const PHRASES: Readonly<Record<number, string>> = {
  200: 'OK',
  201: 'Created',
  202: 'Accepted',
  204: 'No Content',
  302: 'Found',
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  410: 'Gone',
  413: 'Payload Too Large',
  415: 'Unsupported Media Type',
  422: 'Unprocessable Content',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
};

export class OpenApiBuildError extends Error {
  override readonly name = 'OpenApiBuildError';
}

const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Express `:param` to OpenAPI `{param}`. */
export function toOpenApiPath(path: string): string {
  return path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

function pathParams(path: string): string[] {
  return [...path.matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => m[1] ?? '');
}

function paramSchema(name: string): z.ZodType {
  if (name === 'revision') return z.string().regex(/^[1-9]\d*$/);
  if (name === 'name') return z.string().min(1);
  return z.uuid();
}

function describe(status: number): string {
  return PHRASES[status] ?? `Status ${String(status)}`;
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The converter writes a nullable reference as `allOf: [{ $ref }, { type: [T, 'null'] }]`. That is wrong for OpenAPI 3.1:
 * `allOf` needs both parts to hold, so the value must be an object and `null` is refused. A nullable reference is
 * `oneOf: [{ $ref }, { type: 'null' }]`. The live contract test found this on `activeApproval` and `operation`.
 */
export function repairNullableRefs<T>(node: T): T {
  if (Array.isArray(node)) return node.map(repairNullableRefs) as T;
  if (!isObject(node)) return node;
  const { allOf, ...rest } = node;
  if (Array.isArray(allOf) && allOf.length === 2) {
    const [ref, extra] = allOf as unknown[];
    const onlyType = isObject(extra) && Object.keys(extra).length === 1 && Array.isArray(extra['type']);
    if (isObject(ref) && typeof ref['$ref'] === 'string' && Object.keys(ref).length === 1 && onlyType) {
      const nullable = (extra as { type: unknown[] }).type.includes('null');
      if (nullable) {
        const repaired: Json = { ...rest, oneOf: [ref, { type: 'null' }] };
        return repairNullableRefs(repaired) as T;
      }
    }
  }
  const out: Json = {};
  for (const [key, value] of Object.entries(node)) out[key] = repairNullableRefs(value);
  return out as T;
}

function sortedKeys<T>(value: T): T {
  if (Array.isArray(value)) return value.map(sortedKeys) as T;
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort(byCodePoint)) {
      out[key] = sortedKeys((value as Record<string, unknown>)[key]);
    }
    return out as T;
  }
  return value;
}

/** The scopes of API keys that hold `permission`, derived from the same table the authorizer uses. */
function scopesFor(permission: RouteDef<unknown, unknown>['permission']): string[] {
  if (permission === 'public' || permission === 'authenticated') return [];
  return Object.entries(API_KEY_SCOPE_PERMISSIONS)
    .filter(([, permissions]) => (permissions as readonly string[]).includes(permission))
    .map(([scope]) => scope)
    .sort(byCodePoint);
}

function security(def: RouteDef<unknown, unknown>): NonNullable<RouteConfig['security']> {
  if (def.permission === 'public') return [];
  if (def.auth === 'session') return [{ sessionCookie: [] }];
  return [{ sessionCookie: [] }, ...scopesFor(def.permission).map((scope) => ({ bearerApiKey: [scope] }))];
}

/** Statuses every route can answer, plus those the route lists. */
function errorStatuses(def: RouteDef<unknown, unknown>, success: number[]): number[] {
  const set = new Set<number>([429, 500, ...(def.errors ?? [])]);
  const hasParams = pathParams(def.path).length > 0;
  if (def.body !== undefined || def.query !== undefined || hasParams) set.add(400);
  if (def.permission !== 'public') {
    set.add(401);
    set.add(403);
  }
  if (hasParams) set.add(404);
  if (def.body !== undefined) {
    set.add(413);
    set.add(415);
  }
  if (def.idempotent === true) {
    set.add(409);
    set.add(422);
  }
  return [...set].filter((s) => !success.includes(s)).sort((a, b) => a - b);
}

function successResponse(
  def: RouteDef<unknown, unknown>,
  status: number,
  spec: ResponseSpec,
): NonNullable<RouteConfig['responses']>[string] {
  const headers: Record<string, { schema: { type: 'string' }; description: string }> = {};
  if (status === 202 || status === 302) {
    headers['Location'] = {
      schema: { type: 'string' },
      description: 'Where to read the result or continue.',
    };
  }
  if (def.operationId !== undefined && ETAG_OPERATIONS.has(def.operationId) && status === 200) {
    headers['ETag'] = { schema: { type: 'string' }, description: 'The version to send in If-Match.' };
  }
  const withHeaders = Object.keys(headers).length > 0 ? { headers } : {};
  if (spec === null) return { description: describe(status), ...withHeaders };
  if ('stream' in spec) {
    return {
      description: describe(status),
      content: { [spec.stream]: { schema: { type: 'string' } } },
      ...withHeaders,
    };
  }
  return { description: describe(status), content: { 'application/json': { schema: spec } }, ...withHeaders };
}

function routeConfig(def: RouteDef<unknown, unknown>): RouteConfig {
  if (def.operationId === undefined || def.operationId === '') {
    throw new OpenApiBuildError(`Route ${def.method.toUpperCase()} ${def.path} has no operationId.`);
  }
  const responses: NonNullable<RouteConfig['responses']> = {};
  const success = Object.keys(def.responses ?? {}).map(Number);
  if (success.length === 0) {
    throw new OpenApiBuildError(`Route ${def.operationId} declares no success response.`);
  }
  for (const status of success.sort((a, b) => a - b)) {
    responses[String(status)] = successResponse(def, status, (def.responses ?? {})[status] ?? null);
  }
  for (const status of errorStatuses(def, success)) {
    responses[String(status)] = {
      description: describe(status),
      content: { 'application/json': { schema: ErrorEnvelopeSchema } },
    };
  }

  const params = pathParams(def.path);
  const headerShape: Record<string, z.ZodType> = {};
  if (def.idempotent === true) {
    headerShape['Idempotency-Key'] = z
      .string()
      .min(1)
      .max(100)
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional();
  }
  if (IF_MATCH_OPERATIONS.has(def.operationId)) headerShape['If-Match'] = z.string();
  if (def.operationId === GITHUB_SIGNATURE_OPERATION) headerShape['X-Hub-Signature-256'] = z.string();

  const request: NonNullable<RouteConfig['request']> = {};
  if (params.length > 0) {
    request.params = z.object(Object.fromEntries(params.map((p) => [p, paramSchema(p)])));
  }
  if (def.query !== undefined) request.query = def.query as z.ZodObject;
  if (Object.keys(headerShape).length > 0) request.headers = z.object(headerShape);
  if (def.body !== undefined) {
    request.body = { required: true, content: { 'application/json': { schema: def.body } } };
  } else if (def.operationId === GITHUB_SIGNATURE_OPERATION) {
    request.body = {
      required: true,
      description: 'The raw GitHub event payload. The signature covers these exact bytes.',
      content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } },
    };
  }

  return {
    method: def.method,
    path: toOpenApiPath(def.path),
    operationId: def.operationId,
    ...(def.summary === undefined ? {} : { summary: def.summary }),
    ...(Object.keys(request).length > 0 ? { request } : {}),
    responses,
    security: security(def),
    'x-cloudforge-permission': def.permission,
    'x-cloudforge-idempotent': def.idempotent === true,
  };
}

/**
 * @throws OpenApiBuildError for a route without an `operationId`, a repeated `operationId`, or a repeated method and path.
 */
export function buildOpenApiDocument(
  routes: readonly RouteDef<unknown, unknown>[],
  info: { version: string },
): OpenApiDocument {
  const ordered = [...routes].sort((a, b) => byCodePoint(a.path, b.path) || byCodePoint(a.method, b.method));
  const ids = new Set<string>();
  const slots = new Set<string>();
  const configs = ordered.map((def) => {
    const config = routeConfig(def);
    if (ids.has(config.operationId ?? '')) {
      throw new OpenApiBuildError(`The operationId ${config.operationId ?? ''} is used twice.`);
    }
    ids.add(config.operationId ?? '');
    const slot = `${def.method} ${def.path}`;
    if (slots.has(slot)) throw new OpenApiBuildError(`The route ${slot} is defined twice.`);
    slots.add(slot);
    return config;
  });

  const registry = new OpenAPIRegistry();
  registerComponents(registry);
  registry.registerComponent('securitySchemes', 'sessionCookie', {
    type: 'apiKey',
    in: 'cookie',
    name: SESSION_COOKIE,
    description: 'Dashboard session. Unsafe methods also need X-CSRF-Token and a matching Origin.',
  });
  registry.registerComponent('securitySchemes', 'bearerApiKey', {
    type: 'http',
    scheme: 'bearer',
    bearerFormat: 'cfk',
    description:
      'API key: Authorization: Bearer cfk_<keyId>_<secret>. The scope named in the requirement is needed.',
  });
  for (const config of configs) registry.registerPath(config);

  const deliveryHeaders = z.object({
    'CloudForge-Event-Id': z.uuid(),
    'CloudForge-Event-Type': z.string(),
    'CloudForge-Delivery-Id': z.uuid(),
    'CloudForge-Signature': z.string().regex(/^t=\d+,v1=[0-9a-f]+$/),
  });
  const signatureNote =
    'Verify CloudForge-Signature over "<t>.<raw body>" with HMAC-SHA256, using the whole subscription secret including the ' +
    'whsec_ prefix, and reject a timestamp more than 300 seconds old (EVENTS.md section 6).';
  registry.registerWebhook({
    method: 'post',
    path: 'domainEvent',
    operationId: 'domainEvent',
    summary: 'A domain event delivered to a webhook subscription',
    description: `CloudForge sends this request to the subscription URL. ${signatureNote}`,
    // The receiver is not CloudForge, so there is nothing to authenticate here; the signature header is the proof.
    security: [],
    request: {
      headers: deliveryHeaders,
      body: { required: true, content: { 'application/json': { schema: EventEnvelopeSchema } } },
    },
    responses: { '2XX': { description: 'The event was accepted. Any other status is retried.' } },
  });
  registry.registerWebhook({
    method: 'post',
    path: 'ping',
    operationId: 'ping',
    summary: 'The test event of a webhook subscription',
    description: `Sent by testWebhookSubscription. It is not a stored event and has sequence 0. ${signatureNote}`,
    security: [],
    request: {
      headers: deliveryHeaders,
      body: { required: true, content: { 'application/json': { schema: WebhookPingEnvelopeSchema } } },
    },
    responses: { '2XX': { description: 'The test event was accepted. Any other status is retried.' } },
  });

  const generated = new OpenApiGeneratorV31(registry.definitions).generateDocument({
    openapi: '3.1.0',
    info: {
      title: 'CloudForge API',
      version: info.version,
      description:
        'Ephemeral environments from repositories. Generated from the contracts; do not edit by hand.',
    },
    servers: [{ url: 'http://localhost:4000' }],
  });

  const sorted = sortedKeys(repairNullableRefs(generated)) as unknown as Record<string, unknown>;
  const order = ['openapi', 'info', 'servers', 'paths', 'webhooks', 'components'];
  const out: Record<string, unknown> = {};
  for (const key of order) if (key in sorted) out[key] = sorted[key];
  for (const key of Object.keys(sorted)) if (!(key in out)) out[key] = sorted[key];
  return out as unknown as OpenApiDocument;
}
