import type { SessionService, UserService } from '@cloudforge/application';
import { AppError, randomToken } from '@cloudforge/core';
import { appendAudit } from '@cloudforge/db';
import { parseCookie, stringifySetCookie } from 'cookie';
import type { Response } from 'express';
import { z } from 'zod';
import type { ApiDeps } from '../../deps.js';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import { setSessionCookie } from '../../middleware/authenticate.js';
import { constantTimeEqual, safeReturnTo, signState, verifyState } from './github-state.js';

const OAUTH_COOKIE = 'cf_oauth_state';
const OAUTH_COOKIE_PATH = '/v1/auth/github';
const STATE_TTL_SECONDS = 600;

type FailureCode = 'state_invalid' | 'github_unavailable' | 'github_not_configured';

// Values are read as `unknown` and narrowed by hand: GitHub adds parameters and a repeated key must
// become a `state_invalid` redirect, not a JSON 400.
const StartQuery = z.object({ returnTo: z.unknown().optional() });
const CallbackQuery = z.object({ code: z.unknown().optional(), state: z.unknown().optional() });

function oauthCookie(deps: ApiDeps, value: string, maxAge: number): string {
  return stringifySetCookie({
    name: OAUTH_COOKIE,
    value,
    httpOnly: true,
    sameSite: 'lax',
    path: OAUTH_COOKIE_PATH,
    maxAge,
    secure: deps.config.http.cookieSecure,
  });
}

/**
 * `GET /v1/auth/github/start` and `/callback`: GitHub App user authorization with a signed state, a
 * nonce cookie and a safe `returnTo`. GitHub is only an identity provider here.
 *
 * @see docs/specs/AUTH_AND_TENANCY.md#4-github-sign-in
 */
export function githubRoutes(
  deps: ApiDeps,
  sessions: SessionService,
  users: UserService,
): RouteDef<unknown, unknown>[] {
  const secret = deps.config.secrets.sessionSecret;
  const { webOrigin, publicUrl } = deps.config.http;
  const nowSeconds = (): number => Math.floor(deps.clock.now().getTime() / 1000);

  async function fail(res: Response, requestId: string, code: FailureCode): Promise<void> {
    await appendAudit(deps.db, {
      organizationId: null,
      actor: { type: 'system', id: null },
      action: 'auth.login_failed',
      outcome: 'failure',
      requestId,
      metadata: { reason: code },
    });
    res.redirect(302, `${webOrigin}/sign-in?error=${code}`);
  }

  return [
    route({
      method: 'get',
      path: '/v1/auth/github/start',
      operationId: 'startGithubLogin',
      summary: 'Start github login',
      responses: { 302: null },
      errors: [503],
      permission: 'public',
      rateLimit: 'auth',
      query: StartQuery,
      handler: (req, res) => {
        const oauth = deps.githubOAuth;
        if (!deps.config.github.enabled || oauth === null) {
          throw new AppError('GITHUB_NOT_CONFIGURED', 'GitHub sign-in is not configured.');
        }
        const nonce = randomToken(16);
        const state = signState(secret, {
          nonce,
          returnTo: safeReturnTo(req.query.returnTo),
          exp: nowSeconds() + STATE_TTL_SECONDS,
        });
        res.append('Set-Cookie', oauthCookie(deps, nonce, STATE_TTL_SECONDS));
        res.redirect(302, oauth.authorizeUrl({ state, redirectUri: `${publicUrl}/v1/auth/github/callback` }));
        return Promise.resolve();
      },
    }),
    route({
      method: 'get',
      path: '/v1/auth/github/callback',
      operationId: 'completeGithubLogin',
      summary: 'Complete github login',
      responses: { 302: null },
      errors: [302],
      permission: 'public',
      rateLimit: 'auth',
      query: CallbackQuery,
      handler: async (req, res) => {
        const { requestId } = req.ctx;
        // The nonce cookie is single use: cleared on success and on every failure.
        res.append('Set-Cookie', oauthCookie(deps, '', 0));

        const oauth = deps.githubOAuth;
        if (!deps.config.github.enabled || oauth === null)
          return fail(res, requestId, 'github_not_configured');

        const { code, state } = req.query;
        if (typeof code !== 'string' || code === '' || typeof state !== 'string' || state === '') {
          return fail(res, requestId, 'state_invalid');
        }
        const verified = verifyState(secret, state, nowSeconds());
        const cookieNonce = parseCookie(req.headers.cookie ?? '')[OAUTH_COOKIE];
        if (
          verified === null ||
          cookieNonce === undefined ||
          !constantTimeEqual(verified.nonce, cookieNonce)
        ) {
          return fail(res, requestId, 'state_invalid');
        }

        let identity;
        try {
          identity = await oauth.exchangeUserCode(code);
        } catch {
          deps.logger.warn({ requestId, reason: 'github_unavailable' }, 'github code exchange failed');
          return fail(res, requestId, 'github_unavailable');
        }

        const user = await users.upsertFromGithub(identity);
        const session = await sessions.create(user.id, { ip: req.ctx.ip, userAgent: req.ctx.userAgent });
        await appendAudit(deps.db, {
          organizationId: null,
          actor: { type: 'user', id: user.id },
          action: 'auth.login',
          target: { kind: 'user', id: user.id },
          outcome: 'success',
          requestId,
        });
        setSessionCookie(res, session.token, deps.config.http.cookieSecure);
        res.redirect(302, `${webOrigin}${verified.returnTo}`);
        return undefined;
      },
    }),
  ];
}
