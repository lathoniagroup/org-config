import { describe, expect, it } from 'vitest';
import { pathChecks, projectTypes, resolveTypes, withSectorChecks } from '../src/matrix.js';
import { load } from './helpers.js';

describe('check matrix', () => {
  const c = load();

  it('orders checks from the most specific type to the most general', () => {
    const checks = resolveTypes(c, ['robotics-machine']);
    const ids = checks.map((x) => x.id);
    expect(ids.indexOf('ci.simulation')).toBeLessThan(ids.indexOf('ci.energy-budget'));
    expect(ids.indexOf('ci.energy-budget')).toBeLessThan(ids.indexOf('ci.cad'));
    expect(ids.indexOf('ci.cad')).toBeLessThan(ids.indexOf('ci.dependency-review'));
    expect(checks.find((x) => x.id === 'ci.simulation')?.from).toBe('robotics-machine');
    expect(checks.find((x) => x.id === 'review.maintainers')?.from).toBe('any');
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('adds the affected sectors after the type checks', () => {
    const all = withSectorChecks(c, resolveTypes(c, ['software']), ['energy']);
    const last = all.slice(-2).map((x) => x.id);
    expect(last).toEqual(['review.affected-maintainers:energy', 'ci.energy-budget']);
  });

  it('never lets a label replace the repository type', () => {
    expect(projectTypes(c, 'contracts', ['type:documentation'], ['contracts/Escrow.sol'])).toEqual(['smart-contract']);
    expect(projectTypes(c, 'contracts', ['type:payout'], ['payouts/m1.yaml'])).toEqual(['payout', 'smart-contract']);
  });

  it('treats documentation-only changes as documentation', () => {
    expect(projectTypes(c, 'robotics', [], ['README.md', 'docs/a.md'])).toEqual(['documentation']);
    expect(projectTypes(c, 'robotics', [], ['README.md', 'machines/x.step'])).toEqual(['robotics-machine']);
  });

  it('requires security review when workflows change', () => {
    expect(pathChecks(c, ['.github/workflows/ci.yml']).map((x) => x.id)).toEqual(['review.security']);
  });

  it('rejects unknown types', () => {
    expect(() => resolveTypes(c, ['nope'])).toThrow(/Unknown project type/);
  });
});
