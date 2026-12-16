import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TargetsSettings } from '../src/components/settings/TargetsSettings';
import { resetNavigation } from './navigation-mock';
import { awsConfig, base, makeTarget, renderAs, uuid } from './settings-fixtures';
import { errorBody } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));

const sim = makeTarget(1, 'sim', 'simulated');
const docker = makeTarget(2, 'local', 'local_docker', {
  availability: { status: 'unknown', reason: 'checked by worker at execution' },
});
const aws = makeTarget(3, 'prod-aws', 'aws');
const list = { [`GET ${base}/targets`]: { body: [sim, docker, aws] } };

const fill = async (dialog: HTMLElement, label: string | RegExp, value: string) => {
  const input = within(dialog).getByLabelText(label);
  await userEvent.clear(input);
  await userEvent.type(input, value);
};

beforeEach(() => {
  resetNavigation();
});

describe('targets table', () => {
  it('shows kind, enabled, live and availability with the reason', async () => {
    renderAs('viewer', <TargetsSettings />, list);
    expect(await screen.findByText('sim')).toBeTruthy();
    expect(screen.getByText('available')).toBeTruthy();
    expect(screen.getByText('checked by worker at execution')).toBeTruthy();
    expect(screen.getByText('live AWS not enabled')).toBeTruthy();
  });

  it('renders no controls for a viewer', async () => {
    renderAs('viewer', <TargetsSettings />, list);
    await screen.findByText('sim');
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('lets an admin edit simulated and local targets but not aws ones, and not add aws', async () => {
    renderAs('admin', <TargetsSettings />, list);
    await screen.findByText('prod-aws');
    expect(screen.getByRole('button', { name: 'Edit sim' })).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Enabled: sim' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Edit prod-aws' })).toBeNull();
    expect(screen.queryByRole('switch', { name: /prod-aws/ })).toBeNull();
    expect(screen.getByText('Owner only')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Add target' }));
    const kinds = Array.from((await screen.findByLabelText('Kind')).querySelectorAll('option')).map(
      (o) => o.value,
    );
    expect(kinds).toEqual(['simulated', 'local_docker']);
  });
});

describe('enable switch', () => {
  it('sends If-Match with the configVersion and toasts only after the server confirms', async () => {
    const { calls } = renderAs('owner', <TargetsSettings />, {
      ...list,
      [`PATCH ${base}/targets/${sim.id}`]: { body: { ...sim, enabled: false } },
    });
    await userEvent.click(await screen.findByRole('switch', { name: 'Enabled: sim' }));
    expect((await screen.findAllByText('Target sim updated.')).length).toBeGreaterThan(0);
    const patch = calls.find((c) => c.method === 'PATCH');
    expect(patch?.body).toEqual({ enabled: false });
    expect(patch?.headers.get('if-match')).toBe('"1"');
  });

  it('shows the Reload banner on VERSION_CONFLICT', async () => {
    renderAs('owner', <TargetsSettings />, {
      ...list,
      [`PATCH ${base}/targets/${sim.id}`]: { status: 409, body: errorBody('VERSION_CONFLICT') },
    });
    await userEvent.click(await screen.findByRole('switch', { name: 'Enabled: sim' }));
    expect(await screen.findByText('This was changed by someone else')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
  });
});

describe('live provisioning switch', () => {
  it('is for owners only', async () => {
    renderAs('admin', <TargetsSettings />, list);
    await screen.findByText('prod-aws');
    expect(screen.queryByRole('switch', { name: /Live provisioning/ })).toBeNull();
    expect(screen.queryByText(/only sets a database flag/)).toBeNull();
  });

  it('needs the exact account ID typed, says it is only a database flag, and sends liveEnabled', async () => {
    const { calls } = renderAs('owner', <TargetsSettings />, {
      ...list,
      [`PATCH ${base}/targets/${aws.id}`]: { body: { ...aws, liveEnabled: true } },
    });
    await userEvent.click(await screen.findByRole('switch', { name: 'Live provisioning: prod-aws' }));
    const dialog = await screen.findByRole('dialog', { name: 'Enable live provisioning' });
    expect(within(dialog).getAllByText(/only sets a database flag/).length).toBeGreaterThan(0);
    const confirm = within(dialog).getByRole<HTMLButtonElement>('button', {
      name: 'Enable live provisioning',
    });
    expect(confirm.disabled).toBe(true);
    await userEvent.type(within(dialog).getByLabelText('Type the AWS account ID to confirm'), '12345678901');
    expect(confirm.disabled).toBe(true);
    await userEvent.type(within(dialog).getByLabelText('Type the AWS account ID to confirm'), '2');
    expect(confirm.disabled).toBe(false);
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
    await userEvent.click(confirm);
    expect((await screen.findAllByText('Target prod-aws updated.')).length).toBeGreaterThan(0);
    const patch = calls.find((c) => c.method === 'PATCH');
    expect(patch?.body).toEqual({ liveEnabled: true });
    expect(patch?.headers.get('if-match')).toBe('"1"');
  });

  it('turns live off without a typed confirmation', async () => {
    const live = makeTarget(3, 'prod-aws', 'aws', { liveEnabled: true });
    const { calls } = renderAs('owner', <TargetsSettings />, {
      [`GET ${base}/targets`]: { body: [live] },
      [`PATCH ${base}/targets/${live.id}`]: { body: { ...live, liveEnabled: false } },
    });
    await userEvent.click(await screen.findByRole('switch', { name: 'Live provisioning: prod-aws' }));
    await waitFor(() => {
      expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ liveEnabled: false });
    });
  });

  it('shows a 403 from the API inside the confirm dialog', async () => {
    renderAs('owner', <TargetsSettings />, {
      ...list,
      [`PATCH ${base}/targets/${aws.id}`]: { status: 403, body: errorBody('FORBIDDEN') },
    });
    await userEvent.click(await screen.findByRole('switch', { name: 'Live provisioning: prod-aws' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText(/account ID/), '123456789012');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Enable live provisioning' }));
    expect(await within(dialog).findByText("You don't have permission to do this.")).toBeTruthy();
  });
});

describe('target forms', () => {
  async function openAwsForm() {
    const rendered = renderAs('owner', <TargetsSettings />, list);
    await userEvent.click(await screen.findByRole('button', { name: 'Add target' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add target' });
    await userEvent.type(within(dialog).getByLabelText('Name'), 'new-aws');
    await userEvent.selectOptions(within(dialog).getByLabelText('Kind'), 'aws');
    const cfg = awsConfig();
    await fill(dialog, 'AWS account ID', cfg.accountId);
    await fill(dialog, 'Provisioner role ARN', cfg.provisionerRoleArn);
    await fill(dialog, 'Execution role ARN', cfg.executionRoleArn);
    await fill(dialog, 'CodeBuild project name', cfg.codebuildProjectName);
    await fill(dialog, 'ECS cluster ARN', cfg.clusterArn);
    await fill(dialog, 'VPC ID', cfg.vpcId);
    await userEvent.type(within(dialog).getByLabelText('Public subnet IDs'), cfg.subnetIds.join('\n'));
    await fill(dialog, 'ECR repository URI', cfg.ecrRepositoryUri);
    await fill(dialog, 'State bucket', cfg.stateBucket);
    await fill(dialog, 'Artifacts bucket', cfg.artifactsBucket);
    return { dialog, ...rendered };
  }

  it('rejects 0.0.0.0/0 without "Allow public internet" and sends nothing', async () => {
    const { dialog, calls } = await openAwsForm();
    await userEvent.type(within(dialog).getByLabelText('Ingress CIDRs'), '0.0.0.0/0');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create target' }));
    expect(await within(dialog).findByText('0.0.0.0/0 needs "Allow public internet" to be on.')).toBeTruthy();
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('accepts 0.0.0.0/0 once public internet is allowed and creates the target', async () => {
    const { dialog, calls } = await openAwsForm();
    await userEvent.type(within(dialog).getByLabelText('Ingress CIDRs'), '0.0.0.0/0');
    await userEvent.click(within(dialog).getByRole('checkbox', { name: /Allow public internet/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create target' }));
    await waitFor(() => {
      expect(calls.some((c) => c.method === 'POST')).toBe(true);
    });
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.body).toMatchObject({
      name: 'new-aws',
      kind: 'aws',
      config: {
        kind: 'aws',
        ingressCidrs: ['0.0.0.0/0'],
        allowPublicInternet: true,
        region: 'ap-south-1',
        maxConcurrentApplies: 1,
      },
    });
  });

  it('shows inline messages for an invalid account ID and a bad CIDR', async () => {
    const { dialog } = await openAwsForm();
    await fill(dialog, 'AWS account ID', '12');
    await userEvent.type(within(dialog).getByLabelText('Ingress CIDRs'), 'not-a-cidr');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create target' }));
    const account = within(dialog).getByLabelText('AWS account ID');
    expect(account.getAttribute('aria-invalid')).toBe('true');
    expect(
      within(dialog).getAllByText('This value is not valid. Check the help text.').length,
    ).toBeGreaterThanOrEqual(2);
  });

  it('keeps the simulator faults hidden but unchanged when editing', async () => {
    const { calls } = renderAs('admin', <TargetsSettings />, {
      ...list,
      [`PATCH ${base}/targets/${sim.id}`]: { body: { ...sim, configVersion: 2 } },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Edit sim' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit sim' });
    expect(within(dialog).queryByText(/\bfaults?\b/i)).toBeNull();
    await fill(dialog, 'Build delay (ms)', '5');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save target' }));
    await waitFor(() => {
      expect(calls.some((c) => c.method === 'PATCH')).toBe(true);
    });
    const patch = calls.find((c) => c.method === 'PATCH');
    expect(patch?.body).toEqual({
      config: {
        kind: 'simulated',
        delays: { buildMs: 5, planMs: 100, applyMsPerResource: 100, healthMs: 100 },
        faults: [{ point: 'apply', mode: 'fail', times: 1 }],
      },
    });
    expect(patch?.headers.get('if-match')).toBe('"1"');
  });

  it('limits local Docker concurrency to 1 to 4', async () => {
    const { calls } = renderAs('owner', <TargetsSettings />, list);
    await userEvent.click(await screen.findByRole('button', { name: 'Edit local' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit local' });
    await fill(dialog, 'Maximum concurrent applies', '9');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save target' }));
    expect(await within(dialog).findByText('This value is not valid. Check the help text.')).toBeTruthy();
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
  });

  it('shows the Reload banner in the dialog when the target changed meanwhile', async () => {
    renderAs('owner', <TargetsSettings />, {
      ...list,
      [`PATCH ${base}/targets/${docker.id}`]: { status: 409, body: errorBody('VERSION_CONFLICT') },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Edit local' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save target' }));
    expect(await within(dialog).findByText('This was changed by someone else')).toBeTruthy();
  });

  it('reports a duplicate name from the API inline', async () => {
    renderAs('owner', <TargetsSettings />, {
      ...list,
      [`POST ${base}/targets`]: {
        status: 409,
        body: errorBody('CONFLICT', 'A target with this name already exists.'),
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Add target' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Name'), 'sim');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create target' }));
    expect(await within(dialog).findByText('A target with this name already exists.')).toBeTruthy();
    expect(uuid(1)).toBeTruthy();
  });
});
