import type { Clock } from '@cloudforge/core';

/** Installation tokens are refreshed this long before they expire. */
export const REFRESH_BEFORE_MS = 5 * 60 * 1000;

export type MintedToken = { token: string; expiresAt: Date };

/**
 * In-memory cache of installation tokens, keyed by installation id. A token is reused until five
 * minutes before it expires (by the injected clock). Concurrent callers share one mint. Tokens are
 * never written anywhere else.
 */
export function createInstallationTokens(opts: {
  mint(installationId: number): Promise<MintedToken>;
  clock: Clock;
}): { get(installationId: number): Promise<string> } {
  const cache = new Map<number, MintedToken>();
  const pending = new Map<number, Promise<string>>();

  return {
    get(installationId) {
      const cached = cache.get(installationId);
      if (
        cached !== undefined &&
        opts.clock.now().getTime() < cached.expiresAt.getTime() - REFRESH_BEFORE_MS
      ) {
        return Promise.resolve(cached.token);
      }
      const inFlight = pending.get(installationId);
      if (inFlight !== undefined) return inFlight;
      const minted = opts
        .mint(installationId)
        .then((t) => {
          cache.set(installationId, t);
          return t.token;
        })
        .finally(() => {
          pending.delete(installationId);
        });
      pending.set(installationId, minted);
      return minted;
    },
  };
}
