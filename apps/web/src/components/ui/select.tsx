import type { ComponentProps } from 'react';
import { cn } from './cn';

/** A styled native `<select>`: keyboard and screen reader support come from the browser. */
export function Select({ className, ...props }: ComponentProps<'select'>) {
  return (
    <select
      className={cn(
        'h-9 w-full rounded-md border border-border bg-surface px-3 text-base text-text aria-[invalid=true]:border-danger',
        className,
      )}
      {...props}
    />
  );
}
