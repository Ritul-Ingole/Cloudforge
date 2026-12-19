import { describe, expect, it } from 'vitest';
import { foreignChanges } from '../src/handlers/destroy.js';

const ENV = '6f0b7c9e-1d2a-4b3c-8d4e-5f6a7b8c9d0e';
const change = (address: string, actions: 'delete' | 'create' | 'update', env: string | undefined) => ({
  address,
  baseAddress: address,
  type: 'sim_container',
  actions,
  labels: env === undefined ? {} : { 'cloudforge.env': env },
  keyAttributes: {},
});
const summary = (changes: ReturnType<typeof change>[]) => ({ changes }) as never;

describe('X-DESTROY-OWNERSHIP in the destroy handler', () => {
  it('T-POL-03: deletes labelled with this environment pass', () => {
    expect(foreignChanges(summary([change('a', 'delete', ENV), change('b', 'delete', ENV)]), ENV)).toEqual(
      [],
    );
  });

  it('T-POL-03: a delete labelled with another environment is reported', () => {
    const other = '00000000-0000-4000-8000-000000000000';
    expect(foreignChanges(summary([change('a', 'delete', ENV), change('x', 'delete', other)]), ENV)).toEqual([
      'x',
    ]);
  });

  it('T-POL-03: a delete without the environment label is reported', () => {
    expect(foreignChanges(summary([change('x', 'delete', undefined)]), ENV)).toEqual(['x']);
  });

  it('T-POL-03: a change that is not a delete is reported even when labelled', () => {
    expect(foreignChanges(summary([change('y', 'update', ENV)]), ENV)).toEqual(['y']);
  });

  it('an empty plan passes', () => {
    expect(foreignChanges(summary([]), ENV)).toEqual([]);
  });
});
