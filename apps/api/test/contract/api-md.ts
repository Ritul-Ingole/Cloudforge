import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Reads the operation tables of API.md sections 4 to 13. The pack is the source of the operationIds (they are
 * normative), so the contract tests compare the code with it. The pack is git-ignored: callers skip when it is absent.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..', '..', '..');
export const PACK_API_MD = path.join(REPO_ROOT, 'Instructions', 'docs', 'specs', 'API.md');

export type ApiMdRow = {
  section: number;
  method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  /** Absolute, with `{param}` placeholders. */
  path: string;
  operationId: string;
  idempotent: boolean;
  /** `S` and `K` marks of the Auth column. `scopes` lists the key scopes in brackets. */
  auth: { session: boolean; key: boolean; scopes: string[]; none: boolean; github: boolean };
  /** The first permission name in the Permission column, or null. */
  permission: string | null;
  /** The raw Success cell. */
  success: string;
  /** Statuses named in the Errors column. */
  errorStatuses: number[];
};

const ORG_BASE = '/v1/orgs/{orgId}';

function cells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.trim());
}

function absolutePath(raw: string): string {
  if (raw.startsWith('/v1/') || raw === '/healthz' || raw === '/readyz') return raw;
  return raw === '/' ? ORG_BASE : `${ORG_BASE}${raw}`;
}

function parseAuth(cell: string): ApiMdRow['auth'] {
  const scopes = [...cell.matchAll(/K\[([^\]]+)\]/g)].map((m) => m[1] ?? '');
  return {
    session: /(^|[ ,])S([ ,]|$)/.test(cell),
    key: /\bK\b/.test(cell),
    scopes,
    none: cell === '—',
    github: cell === 'GH',
  };
}

/** Every operation row of sections 4 to 13, in document order. */
export function parseApiMd(text: string = readFileSync(PACK_API_MD, 'utf8')): ApiMdRow[] {
  const rows: ApiMdRow[] = [];
  let section = 0;
  let header: string[] = [];
  for (const line of text.split('\n')) {
    const heading = /^## (\d+)\./.exec(line);
    if (heading !== null) section = Number(heading[1]);
    if (section < 4 || section > 13 || !line.startsWith('|')) continue;
    const parts = cells(line);
    if (parts[0] === 'Method & path') {
      header = parts;
      continue;
    }
    if (/^-+$/.test((parts[0] ?? '').replaceAll(':', ''))) continue;
    const at = (name: string): string => parts[header.indexOf(name)] ?? '';
    const methodPath = /^`(GET|POST|PUT|PATCH|DELETE) (\/[^`]*)`( \(I\))?$/.exec(at('Method & path'));
    const operationId = /^`([a-z][A-Za-z]+)`$/.exec(at('operationId'))?.[1];
    if (methodPath === null || operationId === undefined) continue;
    const permissionCell = header.includes('Permission') ? at('Permission') : '';
    const permission = /`([a-z_]+\.[a-z_]+)`/.exec(permissionCell)?.[1] ?? null;
    rows.push({
      section,
      method: (methodPath[1] ?? '').toLowerCase() as ApiMdRow['method'],
      path: absolutePath(methodPath[2] ?? ''),
      operationId,
      idempotent: methodPath[3] !== undefined,
      auth: parseAuth(at('Auth')),
      permission,
      success: at('Success'),
      errorStatuses: [...new Set([...at('Errors').matchAll(/`(\d{3})\b/g)].map((m) => Number(m[1])))].sort(
        (a, b) => a - b,
      ),
    });
  }
  return rows;
}
