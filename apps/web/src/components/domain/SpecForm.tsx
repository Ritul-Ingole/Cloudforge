'use client';

import { useId } from 'react';
import type { ReactNode } from 'react';
import { Input } from '../ui/input';
import { Select } from '../ui/select';
import type { SpecFormPatch, SpecFormValues } from '../../lib/yaml-positions';

const PROFILES = ['minimal-cost', 'balanced'] as const;
const EXPOSE = ['public', 'internal'] as const;
const SIZES = ['auto', 'xs', 's', 'm'] as const;

function Field({
  id,
  label,
  error,
  hint,
  children,
}: {
  id: string;
  label: string;
  error: string | undefined;
  hint?: string;
  children: (describedBy: string | undefined) => ReactNode;
}) {
  const errorId = `${id}-error`;
  const hintId = `${id}-hint`;
  const describedBy = [error === undefined ? null : errorId, hint === undefined ? null : hintId]
    .filter((part): part is string => part !== null)
    .join(' ');
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="font-medium">
        {label}
      </label>
      {children(describedBy === '' ? undefined : describedBy)}
      {hint === undefined ? null : (
        <p id={hintId} className="text-sm text-text-muted">
          {hint}
        </p>
      )}
      {error === undefined ? null : (
        <p id={errorId} className="text-sm text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * The structured form of S-09: ttl, profile, constraints and per-component port, expose, size and
 * health path. It never holds its own state: every value is read from the YAML text and every edit
 * is a patch the page applies to that text. `errors` maps a JSON Pointer to the issue messages.
 */
export function SpecForm({
  values,
  errors,
  disabled,
  onPatch,
}: {
  values: SpecFormValues;
  errors: ReadonlyMap<string, string>;
  disabled: boolean;
  onPatch: (patch: SpecFormPatch) => void;
}) {
  const uid = useId();
  const ttlPointer = '/spec/ttl/hours';
  const text = (value: string | number | null) => (value === null ? '' : String(value));
  const wholeNumber = (raw: string): number | null | undefined => {
    if (raw.trim() === '') return null;
    const number = Number(raw);
    return Number.isInteger(number) ? number : undefined;
  };
  return (
    <form
      className="flex flex-col gap-6"
      onSubmit={(event) => {
        event.preventDefault();
      }}
      aria-label="Spec form"
    >
      <fieldset className="grid gap-4 sm:grid-cols-2" disabled={disabled}>
        <legend className="mb-2 text-lg font-semibold">Environment</legend>
        <Field
          id={`${uid}-ttl`}
          label="Time to live (hours)"
          error={errors.get(ttlPointer)}
          hint="1 to 168 hours."
        >
          {(describedBy) => (
            <Input
              id={`${uid}-ttl`}
              type="number"
              inputMode="numeric"
              value={text(values.ttlHours)}
              aria-invalid={errors.has(ttlPointer)}
              aria-describedby={describedBy}
              onChange={(event) => {
                const next = wholeNumber(event.target.value);
                if (next !== undefined) onPatch({ ttlHours: next });
              }}
            />
          )}
        </Field>
        <Field id={`${uid}-profile`} label="Planning profile" error={errors.get('/spec/planningProfile')}>
          {(describedBy) => (
            <Select
              id={`${uid}-profile`}
              value={values.planningProfile ?? ''}
              aria-invalid={errors.has('/spec/planningProfile')}
              aria-describedby={describedBy}
              onChange={(event) => {
                onPatch({ planningProfile: event.target.value === '' ? null : event.target.value });
              }}
            >
              <option value="">Default</option>
              {PROFILES.map((profile) => (
                <option key={profile} value={profile}>
                  {profile}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field
          id={`${uid}-hourly`}
          label="Max hourly cost (USD)"
          error={errors.get('/spec/constraints/maxHourlyCostUsd')}
          hint='A decimal such as "0.10".'
        >
          {(describedBy) => (
            <Input
              id={`${uid}-hourly`}
              value={text(values.maxHourlyCostUsd)}
              aria-invalid={errors.has('/spec/constraints/maxHourlyCostUsd')}
              aria-describedby={describedBy}
              onChange={(event) => {
                onPatch({ maxHourlyCostUsd: event.target.value.trim() });
              }}
            />
          )}
        </Field>
        <Field
          id={`${uid}-total`}
          label="Max total cost (USD)"
          error={errors.get('/spec/constraints/maxTotalCostUsd')}
        >
          {(describedBy) => (
            <Input
              id={`${uid}-total`}
              value={text(values.maxTotalCostUsd)}
              aria-invalid={errors.has('/spec/constraints/maxTotalCostUsd')}
              aria-describedby={describedBy}
              onChange={(event) => {
                onPatch({ maxTotalCostUsd: event.target.value.trim() });
              }}
            />
          )}
        </Field>
      </fieldset>

      {values.components.map((component, index) => {
        const base = `/spec/components/${String(index)}`;
        const isService = component.type === 'container-service';
        const id = `${uid}-c${String(index)}`;
        const patch = (change: NonNullable<SpecFormPatch['components']>[string]) => {
          onPatch({ components: { [component.name]: change } });
        };
        return (
          <fieldset
            key={`${component.name}-${String(index)}`}
            className="grid gap-4 sm:grid-cols-2"
            disabled={disabled}
          >
            <legend className="mb-2 text-lg font-semibold">
              Component <code className="font-mono">{component.name}</code>
            </legend>
            {isService ? (
              <Field id={`${id}-port`} label={`Port of ${component.name}`} error={errors.get(`${base}/port`)}>
                {(describedBy) => (
                  <Input
                    id={`${id}-port`}
                    type="number"
                    inputMode="numeric"
                    value={text(component.port)}
                    aria-invalid={errors.has(`${base}/port`)}
                    aria-describedby={describedBy}
                    onChange={(event) => {
                      const next = wholeNumber(event.target.value);
                      if (next !== undefined) patch({ port: next });
                    }}
                  />
                )}
              </Field>
            ) : null}
            <Field
              id={`${id}-expose`}
              label={`Exposure of ${component.name}`}
              error={errors.get(`${base}/expose`)}
            >
              {(describedBy) => (
                <Select
                  id={`${id}-expose`}
                  value={component.expose ?? ''}
                  aria-invalid={errors.has(`${base}/expose`)}
                  aria-describedby={describedBy}
                  onChange={(event) => {
                    patch({ expose: event.target.value === '' ? null : event.target.value });
                  }}
                >
                  <option value="">Default</option>
                  {(isService ? EXPOSE : EXPOSE.filter((e) => e === 'internal')).map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field id={`${id}-size`} label={`Size of ${component.name}`} error={errors.get(`${base}/size`)}>
              {(describedBy) => (
                <Select
                  id={`${id}-size`}
                  value={component.size ?? ''}
                  aria-invalid={errors.has(`${base}/size`)}
                  aria-describedby={describedBy}
                  onChange={(event) => {
                    patch({ size: event.target.value === '' ? null : event.target.value });
                  }}
                >
                  <option value="">Default</option>
                  {SIZES.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            {isService ? (
              <Field
                id={`${id}-health`}
                label={`Health check path of ${component.name}`}
                error={errors.get(`${base}/healthCheck/path`)}
                hint="Starts with /. Empty removes the path."
              >
                {(describedBy) => (
                  <Input
                    id={`${id}-health`}
                    value={text(component.healthPath)}
                    aria-invalid={errors.has(`${base}/healthCheck/path`)}
                    aria-describedby={describedBy}
                    onChange={(event) => {
                      patch({ healthPath: event.target.value });
                    }}
                  />
                )}
              </Field>
            ) : null}
          </fieldset>
        );
      })}
    </form>
  );
}
