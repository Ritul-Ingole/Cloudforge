import { describe, expect, it } from 'vitest';
import { compileOk, fixtureInput, inputFor } from './compile-helpers.js';
import { component, fixtureSpec, specOf } from './stages/helpers.js';

const texts = (result: ReturnType<typeof compileOk>) =>
  Object.fromEntries(result.document.explanations.map((e) => [`${e.subject}/${e.code}`, e.text]));

describe('explanations: the demo (notes-local, minimal-cost)', () => {
  it('has exactly the documented explanations, sorted by (subject, code)', () => {
    const { explanations } = compileOk(fixtureInput('notes-local.yaml')).document;
    expect(explanations).toEqual([
      { subject: 'api', code: 'size.auto', text: 'api: size auto → xs (profile minimal-cost).' },
      {
        subject: 'db',
        code: 'isolation.db',
        text: 'db is reachable only inside the environment (not published).',
      },
      { subject: 'db', code: 'size.auto', text: 'db: size auto → xs (profile minimal-cost).' },
      { subject: 'environment', code: 'cost.local', text: 'Local targets incur no cloud charges.' },
      {
        subject: 'environment',
        code: 'isolation.network',
        text: 'All components run on network cf-notes-preview-2f1db5; only web publishes a port, on 127.0.0.1.',
      },
      { subject: 'environment', code: 'order', text: 'Deploy order: db → api → web (dependencies first).' },
      { subject: 'web', code: 'size.auto', text: 'web: size auto → xs (profile minimal-cost).' },
    ]);
  });

  it('uses the requested (selected) candidate only', () => {
    const t = texts(compileOk(fixtureInput('notes-local.yaml', { requestedProfile: 'balanced' })));
    expect(t['api/size.auto']).toBe('api: size auto → s (profile balanced).');
  });

  it('skips size.auto for explicit sizes', () => {
    const spec = specOf([{ ...component('a'), size: 'm' }]);
    expect(
      Object.keys(texts(compileOk(inputFor(spec, 'local_docker')))).some((k) => k.endsWith('size.auto')),
    ).toBe(false);
  });
});

describe('explanations: isolation.network', () => {
  const localWith = (exposures: ('public' | 'internal')[]) =>
    texts(
      compileOk(
        inputFor(
          specOf(
            exposures.map((expose, i) => ({ ...component(`c${String(i)}`, { port: 8080 + i }), expose })),
          ),
          'local_docker',
        ),
      ),
    )['environment/isolation.network'];

  it('local_docker: one, several and no public components', () => {
    expect(localWith(['public', 'internal'])).toMatch(/; only c0 publishes a port, on 127\.0\.0\.1\.$/);
    expect(localWith(['public', 'public'])).toMatch(/; only c0, c1 publish ports, on 127\.0\.0\.1\.$/);
    expect(localWith(['internal'])).toMatch(/; no component publishes a port\.$/);
  });

  it('simulated', () => {
    const t = texts(compileOk(fixtureInput('notes-sim.yaml')));
    expect(t['environment/isolation.network']).toMatch(
      /^All components run in the simulated environment cf-notes-preview-[0-9a-f]{6}; no real ports are opened\.$/,
    );
  });

  it('aws: with and without public components', () => {
    const t = texts(compileOk(fixtureInput('notes-aws.yaml')));
    expect(t['environment/isolation.network']).toMatch(
      /^All components run in one Fargate task of environment cf-notes-preview-[0-9a-f]{6}; public ports accept only the CIDRs allowed by the target\.$/,
    );
    const noPublic = specOf([component('a')], { target: 'aws-sandbox', region: 'ap-south-1' });
    expect(texts(compileOk(inputFor(noPublic, 'aws')))['environment/isolation.network']).toMatch(
      /; no port is public\.$/,
    );
  });
});

describe('explanations: aws', () => {
  const aws = (requestedProfile: 'minimal-cost' | 'balanced', ttlHours: number) => {
    const spec = {
      ...fixtureSpec('notes-aws.yaml'),
      ttlHours,
      constraints: { maxHourlyCostUsd: null, maxTotalCostUsd: null },
    };
    return texts(compileOk(inputFor(spec, 'aws', { requestedProfile })));
  };

  it('aws.spot only on Spot, cost.provisional with the region, no cost.local', () => {
    const t = aws('minimal-cost', 2);
    expect(t['environment/aws.spot']).toBe(
      'Fargate Spot is cheaper but AWS may stop the task with a 2-minute warning.',
    );
    expect(t['environment/cost.provisional']).toBe(
      'Some AWS rates are provisional (not verified for ap-south-1).',
    );
    expect(t['environment/cost.local']).toBeUndefined();
    expect(aws('balanced', 2)['environment/aws.spot']).toBeUndefined();
  });

  it('aws.ttl only when ttl > 8', () => {
    expect(aws('minimal-cost', 8)['environment/aws.ttl']).toBeUndefined();
    expect(aws('minimal-cost', 9)['environment/aws.ttl']).toBe(
      'AWS previews cost money while running; this TTL is 9 h — consider 8 h or less.',
    );
  });

  it('local targets never get aws.ttl, even with a long TTL', () => {
    const spec = { ...fixtureSpec('notes-local.yaml'), ttlHours: 48 };
    expect(texts(compileOk(inputFor(spec, 'local_docker')))['environment/aws.ttl']).toBeUndefined();
  });

  it('cost.provisional is absent when pricing is missing (status unknown)', () => {
    const t = texts(compileOk(fixtureInput('notes-aws.yaml', { pricing: null })));
    expect(t['environment/cost.provisional']).toBeUndefined();
    expect(t['environment/order']).toBeDefined();
  });
});
