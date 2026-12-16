'use client';

import { createContext, useCallback, useContext, useMemo, useState } from 'react';
import type { ReactNode } from 'react';

const LiveRegionContext = createContext<((message: string) => void) | null>(null);

/**
 * The page's single `aria-live="polite"` region (NFR-A11Y-01). Status changes are announced by
 * calling `useAnnounce()`; failures use `role="alert"` on their own element instead.
 */
export function LiveRegionProvider({ children }: { children: ReactNode }) {
  const [message, setMessage] = useState('');
  const announce = useCallback((next: string) => {
    // Alternate a trailing space so announcing the same text twice still changes the DOM.
    setMessage((current) => (current === next ? `${next} ` : next));
  }, []);
  const value = useMemo(() => announce, [announce]);
  return (
    <LiveRegionContext.Provider value={value}>
      {children}
      <div aria-live="polite" role="status" className="sr-only" data-testid="live-region">
        {message}
      </div>
    </LiveRegionContext.Provider>
  );
}

export function useAnnounce(): (message: string) => void {
  const announce = useContext(LiveRegionContext);
  if (announce === null) throw new Error('useAnnounce must be used inside <LiveRegionProvider>');
  return announce;
}
