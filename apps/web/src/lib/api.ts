'use client';

import { createApiClient } from '@cloudforge/api-client';
import type { ApiClient } from '@cloudforge/api-client';
import type { SessionDto } from '@cloudforge/contracts';
import { createContext, useContext } from 'react';

/** Holds the CSRF token in memory only. It is never written to storage or cookies. */
export type CsrfStore = { get(): string | null; set(token: string | null): void };

export function createCsrfStore(): CsrfStore {
  let token: string | null = null;
  return {
    get: () => token,
    set: (next) => {
      token = next;
    },
  };
}

/** The API client plus the session calls that keep the in-memory CSRF token current. */
export type WebApi = {
  client: ApiClient;
  csrf: CsrfStore;
  fetchSession(): Promise<SessionDto>;
  signInDev(email: string): Promise<SessionDto>;
  signOut(): Promise<void>;
};

export function createWebApi(baseUrl: string, fetchImpl?: typeof fetch): WebApi {
  const csrf = createCsrfStore();
  const client = createApiClient({
    baseUrl,
    getCsrfToken: () => csrf.get(),
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
  });
  return {
    client,
    csrf,
    async fetchSession() {
      const session = await client.getSession();
      csrf.set(session.csrfToken);
      return session;
    },
    async signInDev(email) {
      const session = await client.devLogin({ email });
      csrf.set(session.csrfToken);
      return session;
    },
    async signOut() {
      try {
        await client.logout();
      } finally {
        csrf.set(null);
      }
    },
  };
}

/**
 * The only browser-visible setting (CONFIGURATION section 1). Next.js replaces this expression at
 * build time, so no other environment variable can reach the bundle through this file.
 */
export function defaultApiUrl(): string {
  return process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';
}

export const ApiContext = createContext<WebApi | null>(null);

export function useApi(): WebApi {
  const api = useContext(ApiContext);
  if (api === null) throw new Error('useApi must be used inside <Providers>');
  return api;
}
