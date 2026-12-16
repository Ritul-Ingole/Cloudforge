'use client';

import { AuditLog } from '../../../../components/settings/AuditLog';
import { ForbiddenState } from '../../../../components/settings/SectionState';
import { roleCan, useOrg } from '../../../../lib/org-context';

/** S-17. Without `audit.read` the screen shows the forbidden state and requests nothing. */
export default function AuditPage() {
  const org = useOrg();
  return roleCan(org.role, 'audit.read') ? <AuditLog /> : <ForbiddenState />;
}
