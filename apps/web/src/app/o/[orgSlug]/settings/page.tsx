import { redirect } from 'next/navigation';

/** `/settings` opens the first section, which every member can read. */
export default async function SettingsIndexPage({ params }: { params: Promise<{ orgSlug: string }> }) {
  const { orgSlug } = await params;
  redirect(`/o/${orgSlug}/settings/general`);
}
