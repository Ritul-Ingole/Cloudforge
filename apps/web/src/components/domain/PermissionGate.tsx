'use client';

import type { ReactNode } from 'react';
import { roleCan, useOrg } from '../../lib/org-context';
import type { UiPermission } from '../../lib/org-context';

/**
 * Shows `children` only when the signed-in role holds `permission`, else `fallback`. This is
 * cosmetic: the API still checks every request.
 */
export function PermissionGate({
  permission,
  children,
  fallback = null,
}: {
  permission: UiPermission;
  children: ReactNode;
  fallback?: ReactNode;
}) {
  const org = useOrg();
  return roleCan(org.role, permission) ? <>{children}</> : <>{fallback}</>;
}
