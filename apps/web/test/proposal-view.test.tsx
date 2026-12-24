import { render as plainRender, screen, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EvidenceChip } from '../src/components/domain/EvidenceChip';
import { EvidenceList } from '../src/components/domain/FindingList';
import { ProposalView } from '../src/components/domain/ProposalView';
import { UsageMeter } from '../src/components/domain/UsageMeter';
import { TooltipProvider } from '../src/components/ui/tooltip';
import { makeProposal, usage } from './architect-fixtures';

/** `Timestamp` shows its exact time in a tooltip, so every view needs the provider the app shell gives. */
const render = (ui: ReactElement) => plainRender(<TooltipProvider>{ui}</TooltipProvider>);
const none = () => null;
const linked = (id: string) => (id === 'user' ? null : `/analysis#evidence-${id}`);

describe('ProposalView', () => {
  it.each([
    ['valid', 'Valid'],
    ['partial', 'Partial'],
    ['invalid', 'Invalid'],
  ] as const)('shows the %s status as text', (status, label) => {
    render(<ProposalView proposal={makeProposal({ status })} evidenceHref={none} />);
    expect(screen.getByText(label)).toBeTruthy();
  });

  it('renders text from the model literally: no HTML, no script, no link', () => {
    const hostile = '<script>alert(1)</script><img src=x onerror=alert(2)> [click](https://evil.test)';
    const proposal = makeProposal({
      specYaml: `# ${hostile}\n`,
      proposal: {
        summary: hostile,
        spec: null,
        assumptions: [{ text: hostile, evidence: ['user'] }],
        questions: [hostile],
        unsupportedRequests: [{ request: hostile, reason: hostile }],
        confidence: 'low',
      },
      validation: {
        issues: [{ code: 'ai.x', message: hostile, severity: 'error' }],
        compileIssues: [{ code: 'compile.x', message: hostile, severity: 'warning' }],
        policy: [{ ruleId: 'R-1', severity: 'warn', outcome: 'warn', message: hostile }],
      },
    });
    const { container } = render(<ProposalView proposal={proposal} evidenceHref={none} />);
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('a')).toBeNull();
    expect(screen.getAllByText(hostile, { exact: false }).length).toBeGreaterThanOrEqual(6);
    expect(container.textContent).toContain('<script>alert(1)</script>');
  });

  it('shows the YAML in a focusable, named, scrollable region', () => {
    render(<ProposalView proposal={makeProposal()} evidenceHref={none} />);
    const region = screen.getByRole('region', { name: 'Proposed spec YAML' });
    expect(region.tagName).toBe('PRE');
    expect(region.getAttribute('tabindex')).toBe('0');
    expect(region.className).toContain('overflow-auto');
    expect(region.textContent).toBe(makeProposal().specYaml);
  });

  it('says so when there is no spec', () => {
    render(
      <ProposalView proposal={makeProposal({ specYaml: null, status: 'invalid' })} evidenceHref={none} />,
    );
    expect(screen.getByText(/No spec was produced/)).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Proposed spec YAML' })).toBeNull();
  });

  it('lists questions, unsupported requests and plain issues with severity as text', () => {
    render(
      <ProposalView
        proposal={makeProposal({
          status: 'partial',
          proposal: {
            summary: 's',
            spec: null,
            assumptions: [],
            questions: ['Which database?'],
            unsupportedRequests: [{ request: 'redis', reason: 'Not supported.' }],
            confidence: 'medium',
          },
          validation: {
            issues: [
              { path: '/spec/target', code: 'ai.target_not_allowed', message: 'No.', severity: 'error' },
            ],
            compileIssues: [{ code: 'compile.cost', message: 'Too costly.', severity: 'warning' }],
            policy: [],
          },
        })}
        evidenceHref={none}
      />,
    );
    expect(screen.getByText('Which database?')).toBeTruthy();
    expect(screen.getByText('redis')).toBeTruthy();
    const issues = screen.getByRole('region', { name: 'Spec issues' });
    expect(within(issues).getByText('Error')).toBeTruthy();
    expect(within(issues).getByText('/spec/target')).toBeTruthy();
    expect(within(issues).getByText('ai.target_not_allowed')).toBeTruthy();
    expect(within(issues).queryByRole('button')).toBeNull();
    expect(within(screen.getByRole('region', { name: 'Compile issues' })).getByText('Warning')).toBeTruthy();
  });

  it('reuses the policy list: denials show as text', () => {
    render(
      <ProposalView
        proposal={makeProposal({
          validation: {
            issues: [],
            compileIssues: [],
            policy: [{ ruleId: 'P-9', severity: 'deny', outcome: 'deny', message: 'Public database.' }],
          },
        })}
        evidenceHref={none}
      />,
    );
    expect(screen.getByText('Denied')).toBeTruthy();
    expect(screen.getByText('Public database.')).toBeTruthy();
  });

  it('turns evidence IDs into links and leaves "user" as text', () => {
    render(<ProposalView proposal={makeProposal()} evidenceHref={linked} />);
    expect(screen.getByRole('link', { name: 'Evidence E2' }).getAttribute('href')).toBe(
      '/analysis#evidence-E2',
    );
    expect(screen.queryByRole('link', { name: /user/ })).toBeNull();
    expect(screen.getByText('user')).toBeTruthy();
    expect(screen.queryByText(/Evidence links need the analysis/)).toBeNull();
  });
});

describe('EvidenceChip and UsageMeter', () => {
  it('renders plain text without an href', () => {
    render(<EvidenceChip id="E3" href={null} />);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText('E3')).toBeTruthy();
  });

  it('shows "N of 20 requests this hour"', () => {
    render(<UsageMeter usage={usage(7)} />);
    expect(screen.getByText('7 of 20 requests this hour')).toBeTruthy();
  });
});

describe('EvidenceList anchors', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });
  const evidence = [
    { id: 'E1', file: 'a.yaml', pointer: null, line: 1, note: 'one' },
    { id: 'E3', file: 'b.yaml', pointer: null, line: 2, note: 'three' },
  ];

  it('gives each row the id evidence-<ID>', () => {
    render(<EvidenceList evidence={evidence} />);
    expect(document.getElementById('evidence-E1')?.tagName).toBe('TR');
    expect(document.getElementById('evidence-E3')?.textContent).toContain('three');
  });

  it('scrolls the row of the hash into view without animation and focuses it', () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    window.history.replaceState(null, '', '/#evidence-E3');
    render(<EvidenceList evidence={evidence} />);
    expect(scroll).toHaveBeenCalledWith({ block: 'center', behavior: 'auto' });
    expect(document.activeElement).toBe(document.getElementById('evidence-E3'));
  });

  it('does nothing for another hash or an unknown evidence ID', () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    window.history.replaceState(null, '', '/#evidence-E99');
    render(<EvidenceList evidence={evidence} />);
    window.history.replaceState(null, '', '/#other');
    render(<EvidenceList evidence={evidence} />);
    expect(scroll).not.toHaveBeenCalled();
  });
});
