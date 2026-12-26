import { PERMISSIONS } from '@cloudforge/application';
import { afterAll, describe, expect, it } from 'vitest';
import { registeredRoutes } from '../../src/http/route.js';
import { createHarness } from '../helpers/harness.js';

const h = await createHarness();
afterAll(() => h.close());

type Layer = {
  name: string;
  route?: { path: string; methods: Record<string, boolean> };
  handle: { stack?: Layer[] };
};

/** Every route Express actually serves, and how many routers hang below the app. */
function mounted(): { routes: string[]; routers: number } {
  const routes: string[] = [];
  let routers = 0;
  const walk = (stack: Layer[]): void => {
    for (const layer of stack) {
      if (layer.route !== undefined) {
        for (const method of Object.keys(layer.route.methods)) routes.push(`${method} ${layer.route.path}`);
      } else if (layer.handle.stack !== undefined) {
        routers += 1;
        walk(layer.handle.stack);
      }
    }
  };
  walk((h.app as unknown as { router: { stack: Layer[] } }).router.stack);
  return { routes, routers };
}

describe('T-SEC-15 route registry', () => {
  it('T-SEC-15: every /v1/orgs/* route declares a known permission other than public', () => {
    const org = registeredRoutes().filter((r) => r.path.startsWith('/v1/orgs/'));
    expect(org.length).toBeGreaterThan(50);
    const known = new Set<string>([...PERMISSIONS, 'authenticated']);
    expect(org.filter((r) => !known.has(r.permission))).toEqual([]);
  });

  it('T-SEC-15: the Express router serves no /v1/orgs/* route that is not registered', () => {
    const { routes, routers } = mounted();
    // One router: a second one could serve paths under a prefix that this walk cannot see.
    expect(routers).toBe(1);
    const registered = new Set(registeredRoutes().map((r) => `${r.method} ${r.path}`));
    expect(routes.length).toBeGreaterThanOrEqual(registered.size);
    expect(routes.filter((r) => r.includes(' /v1/orgs') && !registered.has(r))).toEqual([]);
  });
});
