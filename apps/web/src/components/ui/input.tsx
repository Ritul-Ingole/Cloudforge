import type { ComponentProps } from 'react';
import { cn } from './cn';

const field =
  'h-9 w-full rounded-md border border-border bg-surface px-3 text-base text-text placeholder:text-text-muted aria-[invalid=true]:border-danger';

export function Input({ className, ...props }: ComponentProps<'input'>) {
  return <input className={cn(field, className)} {...props} />;
}
