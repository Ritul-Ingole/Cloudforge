'use client';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from 'next-themes';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { TooltipProvider } from '../ui/tooltip';
import { ToastProvider } from '../ui/toast';
import { ApiContext, createWebApi, defaultApiUrl } from '../../lib/api';
import type { WebApi } from '../../lib/api';
import { shouldRetry } from '../../lib/errors';
import { LiveRegionProvider } from './live-region';

/** Theme, data layer, API client and announcements for the whole app (FRONTEND.md section 4). */
export function Providers({ children, api }: { children: ReactNode; api?: WebApi }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { staleTime: 10_000, retry: shouldRetry, refetchOnWindowFocus: true },
        },
      }),
  );
  const [webApi] = useState(() => api ?? createWebApi(defaultApiUrl()));
  return (
    <ThemeProvider attribute="class" defaultTheme="system" enableSystem disableTransitionOnChange>
      <QueryClientProvider client={queryClient}>
        <ApiContext.Provider value={webApi}>
          <TooltipProvider delayDuration={200}>
            <LiveRegionProvider>
              <ToastProvider>{children}</ToastProvider>
            </LiveRegionProvider>
          </TooltipProvider>
        </ApiContext.Provider>
      </QueryClientProvider>
    </ThemeProvider>
  );
}
