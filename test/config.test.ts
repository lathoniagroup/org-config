import { describe, expect, it } from 'vitest';
import { validateConfig, capabilityRepoName, slugify } from '../src/config.js';
import { load } from './helpers.js';

describe('organization config', () => {
  const c = load();

  it('is internally consistent', () => {
    expect(validateConfig(c)).toEqual([]);
  });

  it('uses one visibility for every repository and keeps .github-private private', () => {
    expect(c.repos.find((r) => r.name === '.github-private')!.settings.visibility).toBe('private');
    expect(
      c.repos.filter((r) => r.name !== '.github-private').every((r) => r.settings.visibility === c.org.repositoryVisibility),
    ).toBe(true);
  });

  it('has a repository per sector, capability and parcel', () => {
    const names = c.repos.map((r) => r.name);
    for (const s of ['robotics', 'botanics', 'intelligence', 'infrastructure', 'systems', 'energy', 'assurance', 'capital'])
      expect(names).toContain(s);
    expect(names).toContain(capabilityRepoName('surveillance_4k'));
    expect(names).toContain('cap-surveillance-4k');
    expect(names).toContain('parcel-a-01');
    expect(names).toEqual(expect.arrayContaining(['.github', 'org-config', 'constitution', 'platform', 'contracts']));
  });

  it('gives each team a name GitHub turns into its slug', () => {
    for (const t of c.teams) expect(slugify(t.name)).toBe(t.slug);
  });

  it('reports broken references', () => {
    const bad = load();
    bad.graph.edges.push({ from: 'nope', to: 'energy.grid', impact: 'required', reason: 'x' });
    bad.repos.find((r) => r.name === '.github-private')!.settings.visibility = 'public';
    bad.matrix.types.any!.extends = ['software'];
    const problems = validateConfig(bad);
    expect(problems).toContain('edge nope -> energy.grid: unknown from');
    expect(problems.some((p) => p.includes('must stay private'))).toBe(true);
    expect(problems.some((p) => p.startsWith('type cycle'))).toBe(true);
  });

  it('refuses a payout type without two distinct approvals', () => {
    const bad = load();
    bad.matrix.types.payout!.checks = ['review.accounting'];
    expect(validateConfig(bad)).toContain('payout must require two distinct approvals');
  });
});
