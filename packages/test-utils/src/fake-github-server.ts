import { createServer } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export type RecordedRequest = {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingHttpHeaders;
  body: string;
};
export type FakeResponse = {
  status?: number;
  headers?: Record<string, string>;
  json?: unknown;
  body?: string | Uint8Array;
  /** Delay before answering, in milliseconds (timeout tests). */
  delayMs?: number;
};
type Handler =
  FakeResponse | ((req: RecordedRequest, match: RegExpMatchArray) => FakeResponse | Promise<FakeResponse>);

export type FakeRepo = {
  id: number;
  full_name: string;
  private: boolean;
  default_branch: string;
  archived: boolean;
};
export type FakeUser = {
  id: number;
  login: string;
  name: string | null;
  avatar_url: string | null;
  email: string | null;
};

export type FakeGithub = {
  /** Base URL, e.g. http://127.0.0.1:41234 (API and OAuth are served from the same origin). */
  url: string;
  requests: RecordedRequest[];
  state: {
    tokenTtlMs: number;
    tokensIssued: number;
    repositories: FakeRepo[];
    branches: Record<string, { name: string; sha: string }[]>;
    pulls: Record<string, { number: number; title: string; headSha: string; headRef: string }[]>;
    /** Gzipped tarball bytes by commit SHA. */
    tarballs: Record<string, Uint8Array>;
    /** OAuth code to the user it signs in. */
    oauthCodes: Record<string, FakeUser>;
  };
  /** Overrides are checked before the built-in routes; the first match wins. */
  route(method: string, pattern: RegExp | string, handler: Handler): void;
  clearRoutes(): void;
  close(): Promise<void>;
};

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' };

/**
 * A local stand-in for the GitHub endpoints the client calls. Programmable through `state` and
 * `route()`. It records every request (including headers) in `requests`. Tokens it hands out are
 * obviously fake and expire according to `now()`.
 */
export async function createFakeGithubServer(opts: { now?: () => Date } = {}): Promise<FakeGithub> {
  const now = opts.now ?? (() => new Date());
  const overrides: { method: string; pattern: RegExp; handler: Handler }[] = [];
  const installationTokens = new Map<string, number>();
  const requests: RecordedRequest[] = [];
  let origin = '';

  const state: FakeGithub['state'] = {
    tokenTtlMs: 60 * 60 * 1000,
    tokensIssued: 0,
    repositories: [],
    branches: {},
    pulls: {},
    tarballs: {},
    oauthCodes: {},
  };

  const unauthorized = (): FakeResponse => ({ status: 401, json: { message: 'Bad credentials' } });
  const bearer = (req: RecordedRequest): string =>
    /^(?:bearer|token) (.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '';
  const appJwtOk = (req: RecordedRequest): boolean => bearer(req).split('.').length === 3;
  const installationOk = (req: RecordedRequest): boolean => {
    const expires = installationTokens.get(bearer(req));
    return expires !== undefined && expires > now().getTime();
  };
  const userOk = (req: RecordedRequest): FakeUser | null => {
    const m = /^gho_fake_(.+)$/.exec(bearer(req));
    return m?.[1] === undefined
      ? null
      : (Object.values(state.oauthCodes).find((u) => String(u.id) === m[1]) ?? null);
  };

  function page<T>(req: RecordedRequest, all: T[]): { items: T[]; link: string | null } {
    const perPage = Number(req.query.get('per_page') ?? 30);
    const current = Number(req.query.get('page') ?? 1);
    const items = all.slice((current - 1) * perPage, current * perPage);
    const hasNext = current * perPage < all.length;
    const next = new URL(req.path, origin);
    for (const [k, v] of req.query) next.searchParams.set(k, v);
    next.searchParams.set('page', String(current + 1));
    return { items, link: hasNext ? `<${next.toString()}>; rel="next"` : null };
  }
  const list = (items: unknown, link: string | null): FakeResponse => ({
    json: items,
    ...(link === null ? {} : { headers: { link } }),
  });

  function builtIn(req: RecordedRequest): FakeResponse {
    const { method, path } = req;
    let m: RegExpMatchArray | null;

    if (method === 'POST' && (m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path))) {
      if (!appJwtOk(req)) return unauthorized();
      state.tokensIssued += 1;
      const expires = now().getTime() + state.tokenTtlMs;
      const token = `ghs_fake_${String(state.tokensIssued)}`;
      installationTokens.set(token, expires);
      return {
        status: 201,
        json: { token, expires_at: new Date(expires).toISOString(), permissions: { contents: 'read' } },
      };
    }
    if (method === 'GET' && (m = /^\/app\/installations\/(\d+)$/.exec(path))) {
      if (!appJwtOk(req)) return unauthorized();
      return {
        json: {
          id: Number(m[1]),
          account: { login: 'octo-org', type: 'Organization' },
          repository_selection: 'selected',
          permissions: { contents: 'read', metadata: 'read' },
          suspended_at: null,
        },
      };
    }
    if (method === 'POST' && path === '/login/oauth/access_token') {
      const code = (JSON.parse(req.body || '{}') as { code?: string }).code ?? '';
      const user = Object.hasOwn(state.oauthCodes, code) ? state.oauthCodes[code] : undefined;
      return user === undefined
        ? { json: { error: 'bad_verification_code' } }
        : { json: { access_token: `gho_fake_${String(user.id)}`, token_type: 'bearer' } };
    }
    if (method === 'GET' && path === '/user') {
      const user = userOk(req);
      return user === null
        ? unauthorized()
        : { json: { id: user.id, login: user.login, name: user.name, avatar_url: user.avatar_url } };
    }
    if (method === 'GET' && path === '/user/emails') {
      const user = userOk(req);
      if (user === null) return unauthorized();
      return {
        json:
          user.email === null ? [] : [{ email: user.email, primary: true, verified: true, visibility: null }],
      };
    }

    // The real codeload host authenticates through the URL, not a header, so it is checked first.
    if (method === 'GET' && (m = /^\/codeload\/([^/]+)\/([^/]+)\/([0-9a-f]{40})$/.exec(path))) {
      const bytes = state.tarballs[m[3] ?? ''];
      return bytes === undefined
        ? { status: 404, json: { message: 'Not Found' } }
        : { headers: { 'content-type': 'application/x-gzip' }, body: bytes };
    }
    if (!installationOk(req)) return unauthorized();

    if (method === 'GET' && path === '/installation/repositories') {
      const p = page(req, state.repositories);
      return list({ total_count: state.repositories.length, repositories: p.items }, p.link);
    }
    if (method === 'GET' && (m = /^\/repositories\/(\d+)$/.exec(path))) {
      const repo = state.repositories.find((r) => r.id === Number(m?.[1]));
      return repo === undefined ? { status: 404, json: { message: 'Not Found' } } : { json: repo };
    }
    if (method === 'GET' && (m = /^\/repos\/([^/]+)\/([^/]+)\/branches$/.exec(path))) {
      const p = page(req, state.branches[`${m[1] ?? ''}/${m[2] ?? ''}`] ?? []);
      return list(
        p.items.map((b) => ({ name: b.name, commit: { sha: b.sha } })),
        p.link,
      );
    }
    if (method === 'GET' && (m = /^\/repos\/([^/]+)\/([^/]+)\/branches\/(.+)$/.exec(path))) {
      const branch = (state.branches[`${m[1] ?? ''}/${m[2] ?? ''}`] ?? []).find(
        (b) => b.name === decodeURIComponent(m?.[3] ?? ''),
      );
      return branch === undefined
        ? { status: 404, json: { message: 'Branch not found' } }
        : { json: { name: branch.name, commit: { sha: branch.sha } } };
    }
    if (method === 'GET' && (m = /^\/repos\/([^/]+)\/([^/]+)\/pulls$/.exec(path))) {
      const p = page(req, state.pulls[`${m[1] ?? ''}/${m[2] ?? ''}`] ?? []);
      return list(
        p.items.map((x) => ({ number: x.number, title: x.title, head: { sha: x.headSha, ref: x.headRef } })),
        p.link,
      );
    }
    if (method === 'GET' && (m = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/.exec(path))) {
      const pr = (state.pulls[`${m[1] ?? ''}/${m[2] ?? ''}`] ?? []).find((x) => x.number === Number(m?.[3]));
      return pr === undefined
        ? { status: 404, json: { message: 'Not Found' } }
        : { json: { number: pr.number, title: pr.title, head: { sha: pr.headSha, ref: pr.headRef } } };
    }
    if (method === 'GET' && (m = /^\/repos\/([^/]+)\/([^/]+)\/commits\/([0-9a-f]{40})$/.exec(path))) {
      return Object.hasOwn(state.tarballs, m[3] ?? '')
        ? { json: { sha: m[3] } }
        : { status: 404, json: { message: 'No commit found' } };
    }
    if (method === 'GET' && (m = /^\/repos\/([^/]+)\/([^/]+)\/tarball\/([0-9a-f]{40})$/.exec(path))) {
      return {
        status: 302,
        headers: { location: `${origin}/codeload/${m[1] ?? ''}/${m[2] ?? ''}/${m[3] ?? ''}` },
      };
    }
    return { status: 404, json: { message: 'Not Found' } };
  }

  const server: Server = createServer((incoming, outgoing) => {
    const chunks: Buffer[] = [];
    incoming.on('data', (c: Buffer) => chunks.push(c));
    incoming.on('end', () => {
      const url = new URL(incoming.url ?? '/', origin);
      const req: RecordedRequest = {
        method: incoming.method ?? 'GET',
        path: url.pathname,
        query: url.searchParams,
        headers: incoming.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(req);
      void (async () => {
        let res: FakeResponse | undefined;
        for (const o of overrides) {
          const match = o.method === req.method ? o.pattern.exec(req.path) : null;
          if (match !== null) {
            res = typeof o.handler === 'function' ? await o.handler(req, match) : o.handler;
            break;
          }
        }
        res ??= builtIn(req);
        if (res.delayMs !== undefined) await new Promise((r) => setTimeout(r, res.delayMs));
        const isJson = res.json !== undefined;
        outgoing.writeHead(res.status ?? 200, { ...(isJson ? JSON_HEADERS : {}), ...(res.headers ?? {}) });
        outgoing.end(isJson ? JSON.stringify(res.json) : (res.body ?? ''));
      })().catch(() => {
        outgoing.destroy();
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;

  return {
    url: origin,
    requests,
    state,
    route(method, pattern, handler) {
      const regex =
        typeof pattern === 'string'
          ? new RegExp(`^${pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`)
          : pattern;
      overrides.push({ method: method.toUpperCase(), pattern: regex, handler });
    },
    clearRoutes() {
      overrides.length = 0;
    },
    close() {
      server.closeAllConnections();
      return new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err === undefined) resolve();
          else reject(err);
        });
      });
    },
  };
}
