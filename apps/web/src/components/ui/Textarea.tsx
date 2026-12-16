import type { ComponentProps } from 'react';
import { cn } from './cn';

export function Textarea({ className, ...props }: ComponentProps<'textarea'>) {
  return (
    <textarea
      className={cn(
        'min-h-20 w-full rounded-md border border-border bg-surface px-3 py-2 text-base text-text placeholder:text-text-muted aria-[invalid=true]:border-danger',
        className,
      )}
      {...props}
    />
  );
}
