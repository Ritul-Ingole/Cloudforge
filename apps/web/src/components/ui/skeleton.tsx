import type { ComponentProps } from 'react';
import { cn } from './cn';

/** Placeholder block shown while data loads. Hidden from assistive technology. */
export function Skeleton({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div aria-hidden="true" className={cn('animate-pulse rounded-md bg-surface-2', className)} {...props} />
  );
}
