import type { ReactNode } from 'react';

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center gap-2 px-4 py-8 text-center">
      <p className="text-md font-semibold">{title}</p>
      {description === undefined ? null : <p className="max-w-prose text-text-muted">{description}</p>}
      {action}
    </div>
  );
}
