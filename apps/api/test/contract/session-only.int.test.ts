import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/** CF-078: the OpenAPI document offers API keys exactly on the routes that accept them (API.md Auth column). */
const read = (file: string): unknown =>
  JSON.parse(readFileSync(path.join(import.meta.dirname, file), 'utf8'));
const doc = read('../../openapi/openapi.json') as {
  paths: Record<string, Record<string, { security: Record<string, string[]>[] }>>;
};
const table = read('../security/permission-requests.json') as { routes: Record<string, string> };

describe('T-SEC-15 OpenAPI security', () => {
  it('T-SEC-15: session-only routes list only sessionCookie and K[scope] routes list their bearer scope', () => {
    const entries = Object.entries(table.routes);
    expect(entries.length).toBeGreaterThan(80);
    for (const [key, auth] of entries) {
      const [method = '', route = ''] = key.split(' ');
      const security = doc.paths[route.replace(/:(\w+)/g, '{$1}')]?.[method]?.security;
      expect(security, key).toBeDefined();
      // completeGithubInstall is a public route (GitHub sends the browser there), so it may list nothing.
      if (auth === 'session-redirect') expect(security, key).toEqual([]);
      else if (auth.startsWith('session')) expect(security, key).toEqual([{ sessionCookie: [] }]);
      else expect(security, key).toEqual([{ sessionCookie: [] }, { bearerApiKey: [auth] }]);
    }
  });
});
