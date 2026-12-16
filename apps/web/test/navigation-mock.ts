import { vi } from 'vitest';

/** Test double for `next/navigation`. Use with `vi.mock('next/navigation', () => import('./navigation-mock'))`. */
export const router = {
  push: vi.fn<(href: string) => void>(),
  replace: vi.fn<(href: string) => void>(),
  back: vi.fn<() => void>(),
  refresh: vi.fn<() => void>(),
  prefetch: vi.fn<() => void>(),
};

const state = { pathname: '/', search: '', params: {} as Record<string, string> };

export function setLocation(pathname: string, search = ''): void {
  state.pathname = pathname;
  state.search = search;
  window.history.replaceState(null, '', `${pathname}${search}`);
}

export function setParams(params: Record<string, string>): void {
  state.params = params;
}

export function resetNavigation(): void {
  state.params = {};
  for (const fn of Object.values(router)) fn.mockReset();
  setLocation('/');
}

export const useRouter = () => router;
export const usePathname = () => state.pathname;
export const useParams = () => state.params;
export const useSearchParams = () => new URLSearchParams(state.search);

export class NotFoundSignal extends Error {
  constructor() {
    super('NEXT_NOT_FOUND');
  }
}
export function notFound(): never {
  throw new NotFoundSignal();
}
