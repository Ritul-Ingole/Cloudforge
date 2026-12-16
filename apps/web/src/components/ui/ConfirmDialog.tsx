'use client';

import { useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Button } from './button';
import { Dialog, DialogContent } from './dialog';
import { Input } from './input';

/**
 * Asks before a destructive or sensitive action (FRONTEND.md section 7). With `requireText` the
 * confirm button stays off until the exact text is typed. Initial focus is on Cancel, and Esc is
 * ignored while the request runs.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  onConfirm,
  busy = false,
  destructive = true,
  requireText,
  error,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmLabel: string;
  onConfirm: () => void;
  busy?: boolean;
  destructive?: boolean;
  requireText?: { label: string; value: string };
  error?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      {/* Mounted only while open, so the typed text is gone when the dialog closes. */}
      {open ? (
        <ConfirmBody
          title={title}
          description={description}
          confirmLabel={confirmLabel}
          onConfirm={onConfirm}
          onCancel={() => {
            onOpenChange(false);
          }}
          busy={busy}
          destructive={destructive}
          requireText={requireText}
          error={error}
        >
          {children}
        </ConfirmBody>
      ) : null}
    </Dialog>
  );
}

function ConfirmBody({
  title,
  description,
  confirmLabel,
  onConfirm,
  onCancel,
  busy,
  destructive,
  requireText,
  error,
  children,
}: {
  title: string;
  description: string;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  busy: boolean;
  destructive: boolean;
  requireText: { label: string; value: string } | undefined;
  error: ReactNode;
  children: ReactNode;
}) {
  const [typed, setTyped] = useState('');
  const cancelRef = useRef<HTMLButtonElement>(null);
  const inputId = useId();
  const matches = requireText === undefined || typed === requireText.value;
  return (
    <DialogContent
      title={title}
      description={description}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        cancelRef.current?.focus();
      }}
      onEscapeKeyDown={(event) => {
        if (busy) event.preventDefault();
      }}
    >
      <div className="mt-2 flex flex-col gap-3">
        <p className="text-text-muted">{description}</p>
        {children}
        {requireText === undefined ? null : (
          <div className="flex flex-col gap-1">
            <label htmlFor={inputId}>{requireText.label}</label>
            <Input
              id={inputId}
              value={typed}
              autoComplete="off"
              onChange={(e) => {
                setTyped(e.target.value);
              }}
            />
          </div>
        )}
        {error}
        <div className="flex justify-end gap-2">
          <Button ref={cancelRef} variant="secondary" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant={destructive ? 'danger' : 'primary'}
            disabled={!matches || busy}
            onClick={onConfirm}
          >
            {busy ? 'Working…' : confirmLabel}
          </Button>
        </div>
      </div>
    </DialogContent>
  );
}
