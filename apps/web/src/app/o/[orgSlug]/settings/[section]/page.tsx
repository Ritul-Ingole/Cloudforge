'use client';

import { notFound, useParams } from 'next/navigation';
import { ApiKeysSettings } from '../../../../../components/settings/ApiKeysSettings';
import { GeneralSettings } from '../../../../../components/settings/GeneralSettings';
import { GithubSection } from '../../../../../components/settings/GithubSection';
import { MembersSettings } from '../../../../../components/settings/MembersSettings';
import { PlaceholderSettings } from '../../../../../components/settings/PlaceholderSettings';
import { PolicySettings } from '../../../../../components/settings/PolicySettings';
import { SecretsSettings } from '../../../../../components/settings/SecretsSettings';
import { ForbiddenState } from '../../../../../components/settings/SectionState';
import { SETTINGS_SECTIONS, SettingsNav } from '../../../../../components/settings/SettingsNav';
import { TargetsSettings } from '../../../../../components/settings/TargetsSettings';
import { roleCan, useOrg } from '../../../../../lib/org-context';

function Section({ id }: { id: (typeof SETTINGS_SECTIONS)[number]['id'] }) {
  switch (id) {
    case 'general':
      return <GeneralSettings />;
    case 'members':
      return <MembersSettings />;
    case 'api-keys':
      return <ApiKeysSettings />;
    case 'targets':
      return <TargetsSettings />;
    case 'policy':
      return <PolicySettings />;
    case 'secrets':
      return <SecretsSettings />;
    case 'github':
      return <GithubSection />;
    case 'webhooks':
      return <PlaceholderSettings title="Webhooks" />;
  }
}

/**
 * S-16. A section the role may not read shows the forbidden state and its data is never requested
 * (the API would answer 403 anyway).
 */
export default function SettingsSectionPage() {
  const org = useOrg();
  const params = useParams<{ section: string }>();
  const entry = SETTINGS_SECTIONS.find((s) => s.id === params.section);
  if (entry === undefined) notFound();
  return (
    <div className="flex flex-col gap-4">
      <h1 className="text-2xl font-semibold">Settings</h1>
      <div className="flex flex-col gap-6 md:flex-row">
        <div className="md:w-48 md:shrink-0">
          <SettingsNav current={entry.id} />
        </div>
        <div className="min-w-0 flex-1">
          {roleCan(org.role, entry.permission) ? <Section id={entry.id} /> : <ForbiddenState />}
        </div>
      </div>
    </div>
  );
}
