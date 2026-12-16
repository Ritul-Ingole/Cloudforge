'use client';

import { X } from 'lucide-react';
import { createContext, useCallback, useContext, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useAnnounce } from '../shell/live-region';
import { cn } from './cn';

type ToastItem = { id: number; message: string; variant: 'info' | 'danger' };
type ToastApi = { push(message: string, variant?: 'info' | 'danger'): void };

const ToastContext = createContext<ToastApi | null>(null);

/**
 * Short messages in the corner. Text is also sent to the page's single polite live region, so
 * screen readers hear it once; failures render with `role="alert"`.
 */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const announce = useAnnounce();
  const push = useCallback(
    (message: string, variant: 'info' | 'danger' = 'info') => {
      const id = Date.now() + Math.random();
      setItems((current) => [...current, { id, message, variant }]);
      if (variant === 'info') announce(message);
      setTimeout(() => {
        setItems((current) => current.filter((item) => item.id !== id));
      }, 6000);
    },
    [announce],
  );
  const api = useMemo(() => ({ push }), [push]);
  return (
    <ToastContext.Provider value={api}>
      {children}
      <div className="fixed right-4 bottom-4 z-50 flex w-80 flex-col gap-2">
        {items.map((item) => (
          <div
            key={item.id}
            role={item.variant === 'danger' ? 'alert' : undefined}
            className={cn(
              'flex items-start gap-2 rounded-md border bg-surface p-3 shadow-lg',
              item.variant === 'danger' ? 'border-danger' : 'border-border',
            )}
          >
            <p className="flex-1">{item.message}</p>
            <button
              type="button"
              aria-label="Dismiss"
              className="rounded-md p-0.5 hover:bg-surface-2"
              onClick={() => {
                setItems((current) => current.filter((x) => x.id !== item.id));
              }}
            >
              <X aria-hidden="true" className="size-4" />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const api = useContext(ToastContext);
  if (api === null) throw new Error('useToast must be used inside <ToastProvider>');
  return api;
}
