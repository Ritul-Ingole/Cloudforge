import { AlertTriangle, CircleAlert, Info } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from './cn';

const STYLES = {
  info: { box: 'border-info', icon: Info, role: 'status' },
  warning: { box: 'border-warning', icon: AlertTriangle, role: 'status' },
  danger: { box: 'border-danger', icon: CircleAlert, role: 'alert' },
} as const;

/** Inline message with an icon and text. Danger banners use `role="alert"`. */
export function Banner({
  variant = 'info',
  title,
  children,
  className,
}: {
  variant?: keyof typeof STYLES;
  title?: string;
  children?: ReactNode;
  className?: string;
}) {
  const { box, icon: Icon, role } = STYLES[variant];
  return (
    <div role={role} className={cn('flex gap-2 rounded-md border bg-surface p-3', box, className)}>
      <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0">
        {title === undefined ? null : <p className="font-semibold">{title}</p>}
        {children}
      </div>
    </div>
  );
}
