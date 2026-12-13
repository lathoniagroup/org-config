import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { seedFiles } from '../src/apply/seed.js';
import { load } from './helpers.js';

const SHA = 'b'.repeat(40);

describe('standard repository files', () => {
  const c = load();
  const all = c.repos.map((r) => ({ r, files: seedFiles(c, r, { gateSha: SHA }) }));

  it('pins every action to a full commit SHA and gives workflows no default permissions', () => {
    for (const { r, files } of all)
      for (const f of files.filter((x) => x.path.startsWith('.github/workflows/'))) {
        const wf = parse(f.content) as { permissions: unknown; jobs: Record<string, { steps?: Array<{ uses?: string }> }> };
        expect(wf.permissions, `${r.name} ${f.path}`).toEqual({});
        for (const job of Object.values(wf.jobs))
          for (const s of job.steps ?? [])
            if (s.uses) expect(s.uses, `${r.name} ${f.path}`).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
      }
  });

  it('every YAML file parses', () => {
    for (const { files } of all)
      for (const f of files.filter((x) => /\.ya?ml$/.test(x.path))) expect(() => parse(f.content)).not.toThrow();
  });

  it('runs the repository type checks always and other checks only when the gate labels for them', () => {
    const robotics = all.find((x) => x.r.name === 'robotics')!.files.find((f) => f.path === '.github/workflows/ci.yml')!;
    const jobs = (parse(robotics.content) as { jobs: Record<string, { name: string; if?: string }> }).jobs;
    const byName = Object.fromEntries(Object.values(jobs).map((j) => [j.name, j]));
    expect(byName['lathonia/simulation']?.if).toBeUndefined();
    expect(byName['lathonia/margin-rule']?.if).toContain("'type:parcel-proposal'");
    expect(byName['lathonia/energy-budget']).toBeDefined();
  });

  it('gives payouts to accounting and operations and the CODEOWNERS file to security', () => {
    const owners = all.find((x) => x.r.name === 'contracts')!.files.find((f) => f.path === '.github/CODEOWNERS')!.content;
    expect(owners).toContain(`/payouts/ @${c.org.org}/accounting @${c.org.org}/operations`);
    expect(owners.trim().split('\n').at(-1)).toBe(`/.github/CODEOWNERS @${c.org.org}/security @${c.org.org}/founders`);
  });

  it('adds the payout workflow only to contracts and the deployment form only to physical repositories', () => {
    for (const { r, files } of all) {
      expect(files.some((f) => f.path.endsWith('payout.yml'))).toBe(r.name === 'contracts');
      expect(files.some((f) => f.path.endsWith('5-physical-deployment.yml'))).toBe(r.physical);
    }
  });

  it('never releases a payout unless PAYOUTS_ENABLED is set', () => {
    const payout = all.find((x) => x.r.name === 'contracts')!.files.find((f) => f.path.endsWith('payout.yml'))!;
    const wf = parse(payout.content) as {
      jobs: Record<string, { if?: string; environment?: string; needs?: string | string[] }>;
    };
    expect(wf.jobs.release?.if).toBe("vars.PAYOUTS_ENABLED == 'true'");
    expect(wf.jobs.release?.needs).toEqual(['verify', 'operations']);
    expect(wf.jobs.operations?.needs).toBe('accounting');
  });
});
