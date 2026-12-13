import { describe, expect, it } from 'vitest';
import { assignApprovers, evaluate, renderSummary, roster } from '../src/gate/evaluate.js';
import { approve, load, passed, pr, staffed } from './helpers.js';

const machineChecks = [
  'lathonia/dependency-review',
  'lathonia/lint',
  'lathonia/test',
  'lathonia/build',
  'lathonia/cad-validation',
  'lathonia/twin-compatibility',
  'lathonia/bom-cost',
  'lathonia/energy-budget',
  'lathonia/simulation',
  'lathonia/environmental',
];

describe('merge gate', () => {
  it('walks the Robotics PR #01482 from blocked to ready', () => {
    const c = staffed();
    const files = ['machines/vegetation/monitor/firmware.c', 'evidence/tests/run-1.json', 'evidence/safe-state/plan.md'];
    const blocked = evaluate(c, pr({ files, checkRuns: passed(...machineChecks) }));
    expect(blocked.ok).toBe(false);
    expect(blocked.types).toEqual(['robotics-machine']);
    expect(blocked.labels).toEqual(expect.arrayContaining(['type:robotics-machine', 'affected:energy', 'affected:botanics']));
    const pending = blocked.items.filter((i) => i.status !== 'pass' && i.status !== 'info');
    expect(pending.map((i) => i.id)).toEqual(
      expect.arrayContaining([
        'review.independent-safety',
        'review.management',
        'review.security',
        'review.maintainers',
        'review.affected-maintainers:energy',
      ]),
    );

    const ready = evaluate(
      c,
      pr({
        files,
        checkRuns: passed(...machineChecks),
        reviews: ['rob-lead', 'ivo-indep', 'gov-gina', 'sec-sara', 'ena', 'bota', 'asa', 'inf-ina'].map((u) => approve(u)),
      }),
    );
    expect(ready.items.filter((i) => i.status !== 'pass' && i.status !== 'info')).toEqual([]);
    expect(ready.ok).toBe(true);
    expect(renderSummary(ready)).toContain('ready to merge');
  });

  it('ignores approvals on an older commit and the author approving themselves', () => {
    const c = staffed();
    const r = evaluate(
      c,
      pr({
        repo: 'platform',
        author: 'sys-sam',
        files: ['README.md'],
        reviews: [approve('sys-sam'), approve('saricital', 'old-sha')],
      }),
    );
    const maint = r.items.find((i) => i.id === 'review.maintainers')!;
    expect(maint.status).toBe('pending');
  });

  it('does not let an independent reviewer from the same sector sign off', () => {
    const c = staffed();
    const r = evaluate(c, pr({ files: ['machines/vegetation/x.c'], reviews: [approve('rob-also-indep')] }));
    expect(r.items.find((i) => i.id === 'review.independent-safety')!.status).toBe('pending');
  });

  it('needs two different people for a payout', () => {
    const c = staffed();
    // One person holding both roles cannot approve a payout alone.
    c.teams.find((t) => t.slug === 'operations')!.members.push('ana-acc');
    const base = {
      repo: 'contracts',
      author: 'cap-carl',
      labels: ['type:payout'],
      files: ['payouts/A-01-m1.yaml'],
    };
    const one = evaluate(c, pr({ ...base, reviews: [approve('ana-acc')] }));
    expect(one.items.find((i) => i.id === 'review.accounting')!.status).toBe('pending');
    expect(one.items.find((i) => i.id === 'review.operations')!.status).toBe('pending');
    const two = evaluate(c, pr({ ...base, reviews: [approve('ana-acc'), approve('omar-ops')] }));
    expect(two.items.find((i) => i.id === 'review.accounting')!.status).toBe('pass');
    expect(two.items.find((i) => i.id === 'review.operations')!.status).toBe('pass');
  });

  it('blocks payouts until verified people exist, with no founder stand-in', () => {
    const c = load();
    const r = evaluate(c, pr({ repo: 'contracts', author: 'someone', labels: ['type:payout'], files: ['payouts/x.yaml'] }));
    const acc = r.items.find((i) => i.id === 'review.accounting')!;
    expect(acc.status).toBe('fail');
    expect(acc.detail).toMatch(/Only 0 eligible/);
  });

  it('lets founders stand in for an empty sector during Genesis', () => {
    const c = load();
    const r = evaluate(c, pr({ repo: 'botanics', author: 'hans-de', files: ['README.md'], reviews: [approve('saricital')] }));
    const maint = r.items.find((i) => i.id === 'review.maintainers')!;
    expect(maint.status).toBe('pass');
  });

  it('counts only GitHub Actions check runs, and the latest one', () => {
    const c = staffed();
    const fake = { id: 1, name: 'lathonia/test', status: 'completed', conclusion: 'success', app: 'some-app' };
    const r1 = evaluate(c, pr({ repo: 'platform', files: ['packages/api/x.ts'], checkRuns: [fake] }));
    expect(r1.items.find((i) => i.id === 'ci.test')!.status).toBe('pending');
    const runs = [
      { id: 1, name: 'lathonia/test', status: 'completed', conclusion: 'success', app: 'github-actions' },
      { id: 2, name: 'lathonia/test', status: 'completed', conclusion: 'failure', app: 'github-actions' },
    ];
    const r2 = evaluate(c, pr({ repo: 'platform', files: ['packages/api/x.ts'], checkRuns: runs }));
    expect(r2.items.find((i) => i.id === 'ci.test')!.status).toBe('fail');
  });

  it('blocks on changes requested by an eligible reviewer', () => {
    const c = staffed();
    const r = evaluate(
      c,
      pr({
        files: ['README.md'],
        reviews: [{ user: 'rob-lead', state: 'CHANGES_REQUESTED', commitId: 'head', submittedAt: '1' }],
      }),
    );
    expect(r.items.find((i) => i.id === 'review.maintainers')!.status).toBe('fail');
  });

  it('requires security review for workflow edits even in documentation PRs', () => {
    const c = staffed();
    const r = evaluate(c, pr({ files: ['.github/workflows/ci.yml'] }));
    expect(r.items.some((i) => i.id === 'review.security')).toBe(true);
  });

  it('expands child teams into the roster', () => {
    const c = staffed();
    expect(roster(c.teams, 'robotics')).toEqual(new Set(['saricital', 'rob-lead', 'rob-also-indep', 'hans-de']));
  });

  it('finds a distinct assignment when one exists', () => {
    const mk = (id: string, eligible: string[]) => ({
      check: { id } as never,
      def: { kind: 'review' as const, teams: ['t'], min: 1, independent: false, distinct: 'g', title: id },
      eligible: new Set(eligible),
      usedFallback: false,
    });
    const res = assignApprovers([mk('a', ['x', 'y']), mk('b', ['x'])], new Set(['x', 'y']));
    expect(res.get('a')).toEqual(['y']);
    expect(res.get('b')).toEqual(['x']);
  });
});
