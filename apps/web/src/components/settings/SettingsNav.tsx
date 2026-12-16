'use client';

import Link from 'next/link';
import { cn } from '../ui/cn';
import { roleCan, useOrg } from '../../lib/org-context';
import type { UiPermission } from '../../lib/org-context';

export const SETTINGS_SECTIONS = [
  { id: 'general', label: 'General', permission: 'org.read' },
  { id: 'members', label: 'Members', permission: 'members.read' },
  { id: 'api-keys', label: 'API keys', permission: 'api_keys.manage' },
  { id: 'targets', label: 'Targets', permission: 'targets.read' },
  { id: 'policy', label: 'Policy', permission: 'policy.read' },
  { id: 'secrets', label: 'Secrets', permission: 'secrets.read_names' },
  { id: 'github', label: 'GitHub', permission: 'github.manage' },
  { id: 'webhooks', label: 'Webhooks', permission: 'webhooks.manage' },
] as const satisfies readonly { id: string; label: string; permission: UiPermission }[];

export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]['id'];

/** Left sub-navigation of the settings screens. Sections the role cannot read are not listed. */
export function SettingsNav({ current }: { current: string }) {
  const org = useOrg();
  return (
    <nav aria-label="Settings sections">
      <ul className="flex flex-row flex-wrap gap-1 md:flex-col">
        {SETTINGS_SECTIONS.filter((s) => roleCan(org.role, s.permission)).map((section) => (
          <li key={section.id}>
            <Link
              href={`/o/${org.slug}/settings/${section.id}`}
              aria-current={section.id === current ? 'page' : undefined}
              className={cn(
                'block rounded-md px-3 py-1.5 hover:bg-surface-2',
                section.id === current && 'bg-surface-2 font-medium',
              )}
            >
              {section.label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
