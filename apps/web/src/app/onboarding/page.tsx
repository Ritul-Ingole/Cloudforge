'use client';

import { OrgSlugSchema } from '@cloudforge/contracts';
import { ApiError } from '@cloudforge/api-client';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import type { SyntheticEvent } from 'react';
import { SessionGate } from '../../components/shell/session-gate';
import { Banner } from '../../components/ui/banner';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { useApi } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { STORAGE_KEYS, slugify, writeStorage } from '../../lib/org-context';
import { qk } from '../../lib/query-keys';

type FieldErrors = { name?: string; slug?: string };

function validate(name: string, slug: string): FieldErrors {
  const errors: FieldErrors = {};
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > 100) errors.name = 'Enter a name of 1 to 100 characters.';
  if (!OrgSlugSchema.safeParse(slug).success) {
    errors.slug = 'Use 3 to 40 lowercase letters, digits or hyphens, not starting or ending with a hyphen.';
  }
  return errors;
}

function OnboardingForm() {
  const api = useApi();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugEdited, setSlugEdited] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});
  const summaryRef = useRef<HTMLDivElement>(null);

  const create = useMutation({
    mutationFn: (input: { name: string; slug: string }) => api.client.createOrganization(input),
    onSuccess: async (org) => {
      // The new membership must be in the session before the organization page resolves its slug.
      await queryClient.refetchQueries({ queryKey: qk.session });
      writeStorage(STORAGE_KEYS.lastOrg, org.slug);
      router.push(`/o/${org.slug}`);
    },
    onError: (error) => {
      if (error instanceof ApiError && error.status === 409) {
        setErrors({ slug: 'This slug is already taken. Choose another one.' });
      }
      queueMicrotask(() => summaryRef.current?.focus());
    },
  });

  function onSubmit(event: SyntheticEvent) {
    event.preventDefault();
    const found = validate(name, slug);
    setErrors(found);
    if (Object.keys(found).length > 0) {
      queueMicrotask(() => summaryRef.current?.focus());
      return;
    }
    create.mutate({ name: name.trim(), slug });
  }

  const apiError =
    create.error !== null && !(create.error instanceof ApiError && create.error.status === 409)
      ? describeError(create.error)
      : null;
  const listed = Object.entries(errors) as [keyof FieldErrors, string][];

  return (
    <main id="main-content" tabIndex={-1} className="mx-auto flex min-h-screen max-w-md items-center p-4">
      <div className="flex w-full flex-col gap-4 rounded-md border border-border bg-surface p-6">
        <h1 className="text-xl font-semibold">Create your organization</h1>
        <div ref={summaryRef} tabIndex={-1} className="focus:outline-none">
          {listed.length > 0 ? (
            <Banner variant="danger" title="Fix these fields">
              <ul className="list-disc pl-4">
                {listed.map(([field, message]) => (
                  <li key={field}>
                    <a href={`#${field}`} className="underline">
                      {message}
                    </a>
                  </li>
                ))}
              </ul>
            </Banner>
          ) : null}
          {apiError === null ? null : (
            <Banner variant="danger" title={apiError.title}>
              <p>{apiError.message}</p>
              {apiError.requestId === null ? null : (
                <p className="text-sm text-text-muted">
                  Request ID: <code className="font-mono">{apiError.requestId}</code>
                </p>
              )}
            </Banner>
          )}
        </div>
        <form onSubmit={onSubmit} noValidate className="flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <label htmlFor="name">Organization name</label>
            <Input
              id="name"
              value={name}
              maxLength={100}
              aria-invalid={errors.name !== undefined}
              aria-describedby={errors.name === undefined ? undefined : 'name-error'}
              onChange={(e) => {
                setName(e.target.value);
                if (!slugEdited) setSlug(slugify(e.target.value));
              }}
            />
            {errors.name === undefined ? null : (
              <p id="name-error" className="text-sm text-danger">
                {errors.name}
              </p>
            )}
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="slug">Slug</label>
            <Input
              id="slug"
              value={slug}
              maxLength={40}
              aria-invalid={errors.slug !== undefined}
              aria-describedby={errors.slug === undefined ? 'slug-help' : 'slug-help slug-error'}
              onChange={(e) => {
                setSlug(e.target.value);
                setSlugEdited(true);
              }}
            />
            <p id="slug-help" className="text-sm text-text-muted">
              3 to 40 characters: lowercase letters, digits and hyphens. It appears in the page address.
            </p>
            {errors.slug === undefined ? null : (
              <p id="slug-error" className="text-sm text-danger">
                {errors.slug}
              </p>
            )}
          </div>
          <Button type="submit" disabled={create.isPending}>
            {create.isPending ? 'Creating…' : 'Create organization'}
          </Button>
        </form>
        <p className="text-sm text-text-muted">Have an invitation? Open the invitation link you received.</p>
      </div>
    </main>
  );
}

export default function OnboardingPage() {
  return (
    <SessionGate mode="no-member">
      <OnboardingForm />
    </SessionGate>
  );
}
