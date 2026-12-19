'use client';

import { ComponentOverridesDocSchema } from '@cloudforge/contracts';
import type { ComponentOverridesDoc } from '@cloudforge/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { SyntheticEvent } from 'react';
import { useApi } from '../../lib/api';
import { useOrg } from '../../lib/org-context';
import { qk } from '../../lib/query-keys';
import { ConflictBanner, MutationError, QueryBoundary, isVersionConflict } from '../settings/SectionState';
import { Banner } from '../ui/banner';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/Checkbox';
import { Dialog, DialogContent } from '../ui/dialog';
import { Input } from '../ui/input';
import { Select } from '../ui/select';
import { useToast } from '../ui/toast';

type EnvMode = 'value' | 'secretRef' | 'fromComponent' | 'remove';
type EnvRow = {
  key: number;
  name: string;
  mode: EnvMode;
  value: string;
  secretRef: string;
  fromName: string;
  fromOutput: string;
};
type ComponentForm = {
  exclude: boolean;
  type: '' | 'container-service' | 'postgres';
  port: string;
  expose: '' | 'public' | 'internal';
  healthPath: string;
  env: EnvRow[];
};
type EdgeRow = { key: number; from: string; to: string };
type FormState = { components: Record<string, ComponentForm>; add: EdgeRow[]; remove: EdgeRow[] };
type FieldError = { id: string; message: string };

let nextKey = 1;
const newKey = (): number => (nextKey += 1);

const emptyComponent = (): ComponentForm => ({
  exclude: false,
  type: '',
  port: '',
  expose: '',
  healthPath: '',
  env: [],
});

/** A DOM id for a field of a component (component names may contain characters that are not valid in ids). */
export function fieldId(component: string, field: string): string {
  return `ov-${component.replace(/[^A-Za-z0-9_-]/g, '_')}-${field}`;
}

function rowFromOverride(name: string, entry: unknown): EnvRow {
  const base: EnvRow = {
    key: newKey(),
    name,
    mode: 'value',
    value: '',
    secretRef: '',
    fromName: '',
    fromOutput: '',
  };
  const e = entry as Record<string, unknown>;
  if ('value' in e) return { ...base, mode: 'value', value: String(e['value']) };
  if ('secretRef' in e) return { ...base, mode: 'secretRef', secretRef: String(e['secretRef']) };
  if ('fromComponent' in e) {
    const from = e['fromComponent'] as { name: string; output: string };
    return { ...base, mode: 'fromComponent', fromName: from.name, fromOutput: from.output };
  }
  return { ...base, mode: 'remove' };
}

/** The form state for a stored document. Components of the analysis without an override start empty. */
export function formFromDoc(doc: ComponentOverridesDoc, componentNames: readonly string[]): FormState {
  const components: Record<string, ComponentForm> = {};
  const names = new Set([...componentNames, ...Object.keys(doc.components)]);
  for (const name of names) {
    const stored = doc.components[name];
    components[name] =
      stored === undefined
        ? emptyComponent()
        : {
            exclude: stored.exclude === true,
            type: stored.type ?? '',
            port: stored.port === undefined ? '' : String(stored.port),
            expose: stored.expose ?? '',
            healthPath: stored.healthPath ?? '',
            env: Object.entries(stored.env ?? {}).map(([n, v]) => rowFromOverride(n, v)),
          };
  }
  const edgeRows = (list: { from: string; to: string }[]): EdgeRow[] =>
    list.map((e) => ({ key: newKey(), from: e.from, to: e.to }));
  return { components, add: edgeRows(doc.edges.add), remove: edgeRows(doc.edges.remove) };
}

/** The document for a form state. Empty fields are left out so they keep the detected value. */
export function docFromForm(form: FormState): unknown {
  const components: Record<string, unknown> = {};
  for (const [name, c] of Object.entries(form.components)) {
    const out: Record<string, unknown> = {};
    if (c.exclude) out['exclude'] = true;
    if (c.type !== '') out['type'] = c.type;
    if (c.port.trim() !== '') out['port'] = Number(c.port);
    if (c.expose !== '') out['expose'] = c.expose;
    if (c.healthPath.trim() !== '') out['healthPath'] = c.healthPath.trim();
    const env: Record<string, unknown> = {};
    for (const row of c.env) {
      if (row.name.trim() === '') continue;
      env[row.name.trim()] =
        row.mode === 'value'
          ? { value: row.value }
          : row.mode === 'secretRef'
            ? { secretRef: row.secretRef }
            : row.mode === 'fromComponent'
              ? { fromComponent: { name: row.fromName, output: row.fromOutput } }
              : { remove: true };
    }
    if (Object.keys(env).length > 0) out['env'] = env;
    if (Object.keys(out).length > 0) components[name] = out;
  }
  const edges = (rows: EdgeRow[]) =>
    rows.filter((r) => r.from !== '' && r.to !== '').map((r) => ({ from: r.from, to: r.to }));
  return { components, edges: { add: edges(form.add), remove: edges(form.remove) } };
}

const FIELD_MESSAGES: Record<string, string> = {
  port: 'Enter a whole number from 1 to 65535.',
  healthPath: 'Enter a path that starts with "/" and has at most 200 characters.',
};

/** Validates with the contract schema and ties each issue to the field it belongs to. */
export function validateForm(form: FormState): { doc: ComponentOverridesDoc | null; errors: FieldError[] } {
  const raw = docFromForm(form);
  const parsed = ComponentOverridesDocSchema.safeParse(raw);
  if (parsed.success) return { doc: parsed.data, errors: [] };
  const errors: FieldError[] = parsed.error.issues.map((issue) => {
    const [head, name, field, entry] = issue.path;
    if (head === 'components' && typeof name === 'string' && typeof field === 'string') {
      if (field === 'env' && typeof entry === 'string') {
        const row = form.components[name]?.env.find((r) => r.name.trim() === entry);
        return {
          id: row === undefined ? fieldId(name, 'env') : fieldId(name, `env-${String(row.key)}-name`),
          message: `Environment entry "${entry}" is not valid: ${issue.message}`,
        };
      }
      return { id: fieldId(name, field), message: FIELD_MESSAGES[field] ?? issue.message };
    }
    return { id: head === 'edges' ? 'ov-edges' : 'ov-form', message: issue.message };
  });
  return { doc: null, errors };
}

function FieldMessage({ id, errors }: { id: string; errors: FieldError[] }) {
  const mine = errors.filter((e) => e.id === id);
  if (mine.length === 0) return null;
  return (
    <p id={`${id}-error`} className="text-sm text-danger">
      {mine.map((e) => e.message).join(' ')}
    </p>
  );
}

const describedBy = (id: string, errors: FieldError[]): string | undefined =>
  errors.some((e) => e.id === id) ? `${id}-error` : undefined;

function ComponentFieldset({
  name,
  state,
  names,
  errors,
  onChange,
}: {
  name: string;
  state: ComponentForm;
  names: string[];
  errors: FieldError[];
  onChange: (next: ComponentForm) => void;
}) {
  const set = (patch: Partial<ComponentForm>) => {
    onChange({ ...state, ...patch });
  };
  const setRow = (key: number, patch: Partial<EnvRow>) => {
    set({ env: state.env.map((r) => (r.key === key ? { ...r, ...patch } : r)) });
  };
  const portId = fieldId(name, 'port');
  const healthId = fieldId(name, 'healthPath');
  return (
    <fieldset className="flex flex-col gap-3 rounded-md border border-border p-3">
      <legend className="px-1 font-semibold">{name}</legend>
      <Checkbox
        label={`Exclude ${name} from the environment`}
        checked={state.exclude}
        onCheckedChange={(exclude) => {
          set({ exclude });
        }}
      />
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <label htmlFor={fieldId(name, 'type')}>Type for {name}</label>
          <Select
            id={fieldId(name, 'type')}
            value={state.type}
            onChange={(e) => {
              set({ type: e.target.value as ComponentForm['type'] });
            }}
          >
            <option value="">Detected</option>
            <option value="container-service">Container service</option>
            <option value="postgres">Postgres database</option>
          </Select>
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={fieldId(name, 'expose')}>Exposure of {name}</label>
          <Select
            id={fieldId(name, 'expose')}
            value={state.expose}
            onChange={(e) => {
              set({ expose: e.target.value as ComponentForm['expose'] });
            }}
          >
            <option value="">Detected</option>
            <option value="public">Public</option>
            <option value="internal">Internal</option>
          </Select>
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={portId}>Port of {name}</label>
          <Input
            id={portId}
            inputMode="numeric"
            placeholder="Detected"
            value={state.port}
            aria-invalid={errors.some((e) => e.id === portId)}
            aria-describedby={describedBy(portId, errors)}
            onChange={(e) => {
              set({ port: e.target.value });
            }}
          />
          <FieldMessage id={portId} errors={errors} />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={healthId}>Health check path of {name}</label>
          <Input
            id={healthId}
            placeholder="Detected"
            value={state.healthPath}
            aria-invalid={errors.some((e) => e.id === healthId)}
            aria-describedby={describedBy(healthId, errors)}
            onChange={(e) => {
              set({ healthPath: e.target.value });
            }}
          />
          <FieldMessage id={healthId} errors={errors} />
        </div>
      </div>
      <div className="flex flex-col gap-2">
        <p className="font-medium">Environment entries of {name}</p>
        {state.env.map((row, index) => {
          const nameId = fieldId(name, `env-${String(row.key)}-name`);
          const label = `${name} entry ${String(index + 1)}`;
          return (
            <div key={row.key} className="flex flex-col gap-1 rounded-md border border-border p-2">
              <div className="flex flex-wrap items-end gap-2">
                <div className="flex flex-col gap-1">
                  <label htmlFor={nameId}>{label} name</label>
                  <Input
                    id={nameId}
                    value={row.name}
                    aria-invalid={errors.some((e) => e.id === nameId)}
                    aria-describedby={describedBy(nameId, errors)}
                    onChange={(e) => {
                      setRow(row.key, { name: e.target.value });
                    }}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor={`${nameId}-mode`}>{label} action</label>
                  <Select
                    id={`${nameId}-mode`}
                    value={row.mode}
                    onChange={(e) => {
                      setRow(row.key, { mode: e.target.value as EnvMode });
                    }}
                  >
                    <option value="value">Set a value</option>
                    <option value="secretRef">Use a secret</option>
                    <option value="fromComponent">Take from a component</option>
                    <option value="remove">Remove it</option>
                  </Select>
                </div>
                {row.mode === 'value' ? (
                  <div className="flex flex-col gap-1">
                    <label htmlFor={`${nameId}-value`}>{label} value</label>
                    <Input
                      id={`${nameId}-value`}
                      value={row.value}
                      onChange={(e) => {
                        setRow(row.key, { value: e.target.value });
                      }}
                    />
                  </div>
                ) : null}
                {row.mode === 'secretRef' ? (
                  <div className="flex flex-col gap-1">
                    <label htmlFor={`${nameId}-secret`}>{label} secret name</label>
                    <Input
                      id={`${nameId}-secret`}
                      value={row.secretRef}
                      onChange={(e) => {
                        setRow(row.key, { secretRef: e.target.value });
                      }}
                    />
                  </div>
                ) : null}
                {row.mode === 'fromComponent' ? (
                  <>
                    <div className="flex flex-col gap-1">
                      <label htmlFor={`${nameId}-from`}>{label} source component</label>
                      <Select
                        id={`${nameId}-from`}
                        value={row.fromName}
                        onChange={(e) => {
                          setRow(row.key, { fromName: e.target.value });
                        }}
                      >
                        <option value="">Choose…</option>
                        {names.map((n) => (
                          <option key={n} value={n}>
                            {n}
                          </option>
                        ))}
                      </Select>
                    </div>
                    <div className="flex flex-col gap-1">
                      <label htmlFor={`${nameId}-output`}>{label} source output</label>
                      <Input
                        id={`${nameId}-output`}
                        value={row.fromOutput}
                        onChange={(e) => {
                          setRow(row.key, { fromOutput: e.target.value });
                        }}
                      />
                    </div>
                  </>
                ) : null}
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`Remove ${label}`}
                  onClick={() => {
                    set({ env: state.env.filter((r) => r.key !== row.key) });
                  }}
                >
                  Remove
                </Button>
              </div>
              <FieldMessage id={nameId} errors={errors} />
            </div>
          );
        })}
        <div>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              set({
                env: [
                  ...state.env,
                  {
                    key: newKey(),
                    name: '',
                    mode: 'value',
                    value: '',
                    secretRef: '',
                    fromName: '',
                    fromOutput: '',
                  },
                ],
              });
            }}
          >
            Add an environment entry to {name}
          </Button>
        </div>
      </div>
    </fieldset>
  );
}

function EdgeEditor({
  legend,
  rows,
  names,
  onChange,
}: {
  legend: string;
  rows: EdgeRow[];
  names: string[];
  onChange: (rows: EdgeRow[]) => void;
}) {
  const setRow = (key: number, patch: Partial<EdgeRow>) => {
    onChange(rows.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  };
  return (
    <fieldset className="flex flex-col gap-2 rounded-md border border-border p-3">
      <legend className="px-1 font-semibold">{legend}</legend>
      {rows.map((row, index) => (
        <div key={row.key} className="flex flex-wrap items-end gap-2">
          {(['from', 'to'] as const).map((side) => (
            <div key={side} className="flex flex-col gap-1">
              <label htmlFor={`ov-edge-${legend}-${String(row.key)}-${side}`}>
                {legend} {String(index + 1)} {side}
              </label>
              <Select
                id={`ov-edge-${legend}-${String(row.key)}-${side}`}
                value={row[side]}
                onChange={(e) => {
                  setRow(row.key, { [side]: e.target.value });
                }}
              >
                <option value="">Choose…</option>
                {names.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </Select>
            </div>
          ))}
          <Button
            variant="ghost"
            size="sm"
            aria-label={`Remove ${legend} ${String(index + 1)}`}
            onClick={() => {
              onChange(rows.filter((r) => r.key !== row.key));
            }}
          >
            Remove
          </Button>
        </div>
      ))}
      <div>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => {
            onChange([...rows, { key: newKey(), from: '', to: '' }]);
          }}
        >
          Add to: {legend}
        </Button>
      </div>
    </fieldset>
  );
}

/** The form for one version of the overrides. It remounts (new `key`) when the document is reloaded. */
function OverridesForm({
  projectId,
  initial,
  etag,
  names,
  onSaved,
  onReload,
  onSavingChange,
}: {
  projectId: string;
  initial: ComponentOverridesDoc;
  etag: string;
  names: string[];
  onSaved: () => void;
  onReload: () => void;
  onSavingChange: (saving: boolean) => void;
}) {
  const org = useOrg();
  const api = useApi();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [form, setForm] = useState<FormState>(() => formFromDoc(initial, names));
  const [errors, setErrors] = useState<FieldError[]>([]);
  const summary = useRef<HTMLDivElement>(null);

  const save = useMutation({
    mutationFn: (doc: ComponentOverridesDoc) =>
      api.client.putComponentOverrides(org.orgId, projectId, doc, etag),
    onSuccess: async () => {
      toast.push('Overrides saved.');
      await queryClient.invalidateQueries({ queryKey: qk.overrides(org.orgId, projectId) });
      await queryClient.invalidateQueries({ queryKey: ['org', org.orgId, 'analysis'] });
      await queryClient.invalidateQueries({ queryKey: qk.project(org.orgId, projectId) });
      onSaved();
    },
  });
  useEffect(() => {
    onSavingChange(save.isPending);
  }, [save.isPending, onSavingChange]);
  useEffect(() => {
    if (errors.length > 0) summary.current?.focus();
  }, [errors]);

  function onSubmit(event: SyntheticEvent) {
    event.preventDefault();
    if (save.isPending) return; // no double submit
    const result = validateForm(form);
    setErrors(result.errors);
    if (result.doc !== null) save.mutate(result.doc);
  }

  const conflict = isVersionConflict(save.error);
  return (
    <form onSubmit={onSubmit} noValidate className="flex flex-col gap-4">
      {conflict ? <ConflictBanner onReload={onReload} /> : <MutationError error={save.error} />}
      {errors.length > 0 ? (
        <div
          ref={summary}
          tabIndex={-1}
          role="alert"
          aria-labelledby="ov-summary-title"
          className="rounded-md border border-danger p-3"
        >
          <p id="ov-summary-title" className="font-semibold">
            Fix these fields before saving
          </p>
          <ul className="list-disc pl-5">
            {errors.map((e, index) => (
              <li key={`${e.id}-${String(index)}`}>
                <a className="underline" href={`#${e.id}`}>
                  {e.message}
                </a>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {Object.keys(form.components)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        .map((name) => (
          <ComponentFieldset
            key={name}
            name={name}
            state={form.components[name] ?? emptyComponent()}
            names={names}
            errors={errors}
            onChange={(next) => {
              setForm({ ...form, components: { ...form.components, [name]: next } });
            }}
          />
        ))}
      <div id="ov-edges" className="flex flex-col gap-3">
        <EdgeEditor
          legend="Added dependency"
          rows={form.add}
          names={names}
          onChange={(add) => {
            setForm({ ...form, add });
          }}
        />
        <EdgeEditor
          legend="Removed dependency"
          rows={form.remove}
          names={names}
          onChange={(remove) => {
            setForm({ ...form, remove });
          }}
        />
        <FieldMessage id="ov-edges" errors={errors} />
      </div>
      <div className="flex justify-end gap-2">
        <Button type="submit" disabled={save.isPending}>
          {save.isPending ? 'Saving…' : 'Save overrides'}
        </Button>
      </div>
    </form>
  );
}

/**
 * Edits the corrections a user makes to an analysis (REPO_INTELLIGENCE section 8) in a side panel. The version
 * that was read is sent back as `If-Match`; if someone else saved first the panel says so and offers Reload,
 * which reads the stored document again and resets the form. Esc and clicking outside do nothing while a save
 * is in flight.
 */
export function OverridesDrawer({
  projectId,
  componentNames,
  open,
  onOpenChange,
}: {
  projectId: string;
  componentNames: readonly string[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const org = useOrg();
  const api = useApi();
  const [saving, setSaving] = useState(false);
  const [reloads, setReloads] = useState(0);
  const query = useQuery({
    queryKey: qk.overrides(org.orgId, projectId),
    queryFn: () => api.client.getComponentOverrides(org.orgId, projectId),
    enabled: open,
    gcTime: 0,
  });
  const names = [...new Set(componentNames)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && saving) return;
        onOpenChange(next);
      }}
    >
      <DialogContent
        side="left"
        className="left-auto right-0 w-full max-w-2xl overflow-y-auto"
        title="Edit component overrides"
        description="Correct what the analysis detected. Empty fields keep the detected value."
        onEscapeKeyDown={(event) => {
          if (saving) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (saving) event.preventDefault();
        }}
      >
        <div className="mt-3 flex flex-col gap-3">
          <Banner variant="info">
            <p>
              Overrides are applied on top of the detected facts. Detected values stay visible in the
              analysis.
            </p>
          </Banner>
          <QueryBoundary query={query}>
            {(data) => (
              <OverridesForm
                key={`${data.etag}-${String(reloads)}`}
                projectId={projectId}
                initial={data.overrides.overrides}
                etag={data.etag}
                names={names}
                onSavingChange={setSaving}
                onSaved={() => {
                  onOpenChange(false);
                }}
                onReload={() => {
                  void query.refetch().then(() => {
                    setReloads((n) => n + 1);
                  });
                }}
              />
            )}
          </QueryBoundary>
          <div className="flex justify-end">
            <Button
              variant="secondary"
              disabled={saving}
              onClick={() => {
                onOpenChange(false);
              }}
            >
              Close
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
