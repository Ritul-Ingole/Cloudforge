import '@cloudforge/contracts/openapi';
import { readFileSync } from 'node:fs';
import Ajv2020Module from 'ajv/dist/2020.js';
import type { ValidateFunction } from 'ajv/dist/2020.js';
import { collectRouteDefs, OPENAPI_FILE } from '../../scripts/openapi.js';
import type { RouteDef } from '../../src/http/route.js';

/**
 * Validates live responses against the committed document. The validator is Ajv 2020 (JSON Schema 2020-12, which
 * OpenAPI 3.1 uses). `validateFormats` is off, so `format` keywords (uuid, date-time) are NOT checked; the value shapes
 * are. The route's own Zod schema checks the formats in the unit tests of the contracts.
 */

type Doc = {
  paths: Record<string, Record<string, { operationId: string; responses: Record<string, unknown> }>>;
};

export const document = JSON.parse(readFileSync(OPENAPI_FILE, 'utf8')) as Doc;

// The package is CommonJS: the class is the default export of the module, and also its `default` property.
const Ajv2020 = Ajv2020Module.default;
const ajv = new Ajv2020({ strict: false, validateFormats: false, allErrors: true });
ajv.addSchema(document, 'openapi');

const pointer = (parts: string[]): string =>
  `openapi#/${parts.map((p) => encodeURIComponent(p.replaceAll('~', '~0').replaceAll('/', '~1'))).join('/')}`;

const defs: RouteDef<unknown, unknown>[] = collectRouteDefs();
const matchers = defs.map((def) => ({
  def,
  regex: new RegExp(`^${def.path.replace(/:[A-Za-z0-9_]+/g, '[^/]+')}$`),
}));

export type Resolved = { operationId: string; method: string; template: string };

/** The operation that serves a request: the route definition whose method and path pattern match. */
export function resolve(method: string, urlPath: string): Resolved | null {
  const clean = urlPath.split('?')[0] ?? urlPath;
  const found = matchers.find((m) => m.def.method === method.toLowerCase() && m.regex.test(clean));
  if (found === undefined) return null;
  return {
    operationId: found.def.operationId ?? '',
    method: found.def.method,
    template: found.def.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}'),
  };
}

const compiled = new Map<string, ValidateFunction>();

export type Verdict = { ok: true } | { ok: false; reason: string };

/**
 * Checks one response: the status is declared for the operation, and a JSON body matches the declared schema. A status
 * without a declared body (204, a redirect) must have an empty body.
 */
export function verify(r: Resolved, status: number, body: unknown, contentType: string): Verdict {
  const responses = document.paths[r.template]?.[r.method]?.responses ?? {};
  const declared = responses[String(status)] as
    { content?: Record<string, { schema?: unknown }> } | undefined;
  if (declared === undefined) {
    return { ok: false, reason: `${r.operationId}: status ${String(status)} is not declared` };
  }
  // A redirect carries a short text body that clients ignore; only its status and Location matter.
  if (status >= 300 && status < 400) return { ok: true };
  const media = Object.keys(declared.content ?? {});
  if (media.length === 0) {
    const empty =
      body === undefined || body === '' || (typeof body === 'object' && Object.keys(body ?? {}).length === 0);
    return empty
      ? { ok: true }
      : { ok: false, reason: `${r.operationId}: status ${String(status)} declares no body` };
  }
  if (!media.includes('application/json')) return { ok: true };
  if (!contentType.includes('application/json')) {
    return { ok: false, reason: `${r.operationId}: expected JSON, got ${contentType}` };
  }
  const key = `${r.template} ${r.method} ${String(status)}`;
  let validate = compiled.get(key);
  if (validate === undefined) {
    validate = ajv.compile({
      $ref: pointer([
        'paths',
        r.template,
        r.method,
        'responses',
        String(status),
        'content',
        'application/json',
        'schema',
      ]),
    });
    compiled.set(key, validate);
  }
  if (validate(body)) return { ok: true };
  return {
    ok: false,
    reason: `${r.operationId} ${String(status)}: ${ajv.errorsText(validate.errors, { dataVar: 'body' })}`,
  };
}
