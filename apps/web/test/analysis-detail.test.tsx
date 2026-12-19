import { screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AnalysisDetailPage from '../src/app/o/[orgSlug]/projects/[projectId]/analyses/[analysisId]/page';
import { resetNavigation, setParams } from './navigation-mock';
import { ANALYSIS_ID, OPERATION_ID, PROJECT_ID, base, makeAnalysis } from './projects-fixtures';
import { renderAs } from './settings-fixtures';
import { errorBody } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));

beforeEach(() => {
  resetNavigation();
  setParams({ projectId: PROJECT_ID, analysisId: ANALYSIS_ID });
});

const route = (body: unknown, status = 200) => ({
  [`GET ${base}/analyses/${ANALYSIS_ID}`]: { status, body },
});

describe('S-08 analysis detail', () => {
  it('shows status, the full commit SHA with a copy button, layout, graph, findings and evidence', async () => {
    renderAs('viewer', <AnalysisDetailPage />, route(makeAnalysis()));
    expect(await screen.findByText('1fb377d0a1b2c3d4e5f60718293a4b5c6d7e8f90')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Copy commit SHA: 1fb377d0/ })).toBeTruthy();
    expect(screen.getByText('compose')).toBeTruthy();
    expect(screen.getByText('Succeeded')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Analysis graph' })).toBeTruthy();
    expect(screen.getByText('JWT_SECRET needs a value.')).toBeTruthy();
    const evidence = screen.getByRole('table', { name: 'Evidence' });
    expect(within(evidence).getByText('E1')).toBeTruthy();
    expect(within(evidence).getByText('docker-compose.yml:12 /services/web')).toBeTruthy();
    expect(within(evidence).getByText('web depends_on api')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Back to the project' }).getAttribute('href')).toBe(
      `/o/acme/projects/${PROJECT_ID}?tab=analysis`,
    );
  });

  it('shows the error code and a link to the operation for a failed analysis', async () => {
    renderAs(
      'viewer',
      <AnalysisDetailPage />,
      route(makeAnalysis({ status: 'failed', result: null, errorCode: 'SOURCE_FETCH_FAILED' })),
    );
    expect(await screen.findByText('SOURCE_FETCH_FAILED')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'View the operation' }).getAttribute('href')).toBe(
      `/o/acme/operations/${OPERATION_ID}`,
    );
    expect(screen.queryByRole('region', { name: 'Analysis graph' })).toBeNull();
    expect(screen.queryByText('Evidence')).toBeNull();
  });

  it('shows no link when a failed analysis has no operation', async () => {
    renderAs(
      'viewer',
      <AnalysisDetailPage />,
      route(makeAnalysis({ status: 'failed', result: null, errorCode: 'INTERNAL', operationId: null })),
    );
    expect(await screen.findByText('INTERNAL')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'View the operation' })).toBeNull();
  });

  it('says an unsupported layout needs a manifest', async () => {
    const base_ = makeAnalysis().result;
    renderAs(
      'viewer',
      <AnalysisDetailPage />,
      route(
        makeAnalysis({
          status: 'unsupported',
          result: {
            ...(base_ as NonNullable<typeof base_>),
            status: 'unsupported',
            layout: 'none',
            components: [],
            edges: [],
          },
        }),
      ),
    );
    expect(await screen.findByText('This repository layout is not supported yet')).toBeTruthy();
    expect(
      screen.getByText('Add a cloudforge.yaml manifest to describe the components, then analyze again.'),
    ).toBeTruthy();
  });

  it('shows a running analysis as in progress, not as a result', async () => {
    renderAs(
      'viewer',
      <AnalysisDetailPage />,
      route(makeAnalysis({ status: 'running', result: null, completedAt: null })),
    );
    expect(await screen.findByText(/The analysis is in progress/)).toBeTruthy();
    expect(screen.getByText('Not completed')).toBeTruthy();
  });

  it('shows 404 as not found and 500 with a retry', async () => {
    const missing = renderAs(
      'viewer',
      <AnalysisDetailPage />,
      route(errorBody('NOT_FOUND', 'Analysis not found.'), 404),
    );
    expect(await screen.findByText('Not found')).toBeTruthy();
    missing.unmount();
    renderAs('viewer', <AnalysisDetailPage />, route(errorBody('INTERNAL'), 500));
    expect(await screen.findByText('Server error')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });
});
