import { cva } from 'class-variance-authority';
import type { VariantProps } from 'class-variance-authority';
import type { ComponentProps } from 'react';
import { cn } from './cn';

/** Class names for a button; also used to style links that look like buttons. */
export const buttonVariants = cva(
  'inline-flex items-center justify-center gap-2 rounded-md border text-base font-medium transition-colors disabled:pointer-events-none disabled:opacity-50',
  {
    variants: {
      variant: {
        primary: 'border-transparent bg-accent text-white hover:opacity-90 dark:text-bg',
        secondary: 'border-border bg-surface text-text hover:bg-surface-2',
        ghost: 'border-transparent bg-transparent text-text hover:bg-surface-2',
        danger: 'border-transparent bg-danger text-white hover:opacity-90 dark:text-bg',
      },
      size: { md: 'h-9 px-3', sm: 'h-8 px-2.5 text-sm', icon: 'h-9 w-9' },
    },
    defaultVariants: { variant: 'primary', size: 'md' },
  },
);

export type ButtonProps = ComponentProps<'button'> & VariantProps<typeof buttonVariants>;

export function Button({ className, variant, size, type = 'button', ...props }: ButtonProps) {
  return <button type={type} className={cn(buttonVariants({ variant, size }), className)} {...props} />;
}
