import { describe, expect, it } from 'vitest';
import { Reconciler } from '../src/apply/apply.js';
import { FakeGitHub } from './fake-github.js';
import { load } from './helpers.js';

const source = [
  { path: 'gate/action.yml', content: 'name: Lathonia gate\n', managed: false },
  { path: 'gate/dist/index.mjs', content: '// bundle\n', managed: false },
  { path: 'config/org.yaml', content: 'org: Lathonia\n', managed: false },
];

/** The config on the Team plan with both add-ons and private repositories, exercised in full. */
function team() {
  const c = load();
  c.org.plan = 'team';
  c.org.addons = { secretProtection: true, codeSecurity: true };
  c.org.repositoryVisibility = 'private';
  for (const r of c.repos) r.settings.visibility = 'private';
  return c;
}

/** The Free plan, with repositories public or private. */
function free(visibility: 'public' | 'private') {
  const c = load();
  c.org.plan = 'free';
  c.org.addons = { secretProtection: false, codeSecurity: false };
  c.org.repositoryVisibility = visibility;
  for (const r of c.repos) r.settings.visibility = r.name === '.github-private' ? 'private' : visibility;
  return c;
}

async function run(gh: FakeGitHub, over: Partial<ConstructorParameters<typeof Reconciler>[2]> = {}, c = team()) {
  const rec = new Reconciler(gh, c, { dryRun: false, prune: false, sources: { 'org-config': source }, ...over });
  const report = await rec.run();
  return { c, report };
}

describe('setup against an empty organization', () => {
  it('creates everything private and pins the gate to the org-config commit', async () => {
    const gh = new FakeGitHub(load().org.org);
    const { c, report } = await run(gh);
    expect(gh.repos.size).toBe(c.repos.length);
    expect([...gh.repos.values()].every((r) => r.private)).toBe(true);
    expect(gh.teams.size).toBe(c.teams.length);
    expect(gh.teams.get('robotics-maintainers')?.parent).toBe('robotics');
    expect(gh.repos.get('robotics')?.teams.get('robotics-contributors')).toBe('push');

    const gateSha = gh.repos.get('org-config')!.branches.get('main')!.touched.get('gate/action.yml')!;
    expect(gh.file('org-config', '.github/workflows/gate.yml')).toContain(`${c.org.org}/org-config/gate@${gateSha}`);
    expect(gh.file('contracts', '.github/workflows/payout.yml')).toContain(`${c.org.org}/org-config/gate@${gateSha}`);
    expect(gh.file('robotics', '.github/CODEOWNERS')).toContain(`@${c.org.org}/robotics-maintainers`);

    const main = gh.rulesets.find((r) => r.name === 'lathonia-default-branch')!;
    const wf = (main.rules as Array<{ type: string; parameters: { workflows: Array<{ repository_id: number }> } }>).find(
      (x) => x.type === 'workflows',
    )!;
    expect(wf.parameters.workflows[0]!.repository_id).toBe(gh.repos.get('org-config')!.id);
    expect(gh.actions['permissions/workflow']).toMatchObject({
      default_workflow_permissions: 'read',
      can_approve_pull_request_reviews: false,
    });
    expect(gh.defaultConfig).toBeDefined();
    expect(report.warnings).toEqual([]);
  });

  it('changes nothing on a second run', async () => {
    const gh = new FakeGitHub(load().org.org);
    await run(gh);
    gh.writes = [];
    const { report } = await run(gh);
    expect(gh.writes).toEqual([]);
    expect(report.ops).toEqual([]);
  });

  it('opens one sync pull request when a managed file drifts', async () => {
    const gh = new FakeGitHub(load().org.org);
    await run(gh);
    gh.repos.get('energy')!.branches.get('main')!.files.set('.github/CODEOWNERS', '* @someone\n');
    gh.writes = [];
    await run(gh);
    expect(gh.repos.get('energy')!.pulls).toHaveLength(1);
    expect(gh.file('energy', '.github/CODEOWNERS', 'org-config/sync')).toContain(`@${load().org.org}/energy-maintainers`);
    expect(gh.file('energy', '.github/CODEOWNERS')).toBe('* @someone\n');
    expect(gh.writes.every((w) => w.includes('/energy'))).toBe(true);
  });

  it('a dry run writes nothing', async () => {
    const gh = new FakeGitHub(load().org.org);
    await run(gh);
    gh.repos.get('energy')!.topics = [];
    gh.writes = [];
    const { report } = await run(gh, { dryRun: true });
    expect(gh.writes).toEqual([]);
    expect(report.ops.map((o) => o.what)).toContain('repo energy: topics');
  });

  it('on the Free plan with public repositories puts the rules on each repository', async () => {
    const gh = new FakeGitHub(load().org.org, 'free');
    const c = free('public');
    const { report } = await run(gh, {}, c);
    expect(gh.rulesets).toEqual([]);
    expect(gh.repos.get('.github-private')!.private).toBe(true);
    expect(gh.repos.get('.github-private')!.rulesets).toEqual([]);
    expect(gh.repos.get('robotics')!.private).toBe(false);

    const main = gh.repos.get('robotics')!.rulesets.find((r) => r.name === 'lathonia-default-branch')!;
    const rules = main.rules as Array<{ type: string; parameters?: Record<string, unknown> }>;
    expect(rules.map((x) => x.type)).toEqual(
      expect.arrayContaining(['pull_request', 'required_signatures', 'required_status_checks']),
    );
    expect(rules.some((x) => x.type === 'workflows' || x.type === 'code_scanning')).toBe(false);
    expect(rules.find((x) => x.type === 'required_status_checks')!.parameters!.required_status_checks).toEqual([
      { context: 'Lathonia gate', integration_id: 15368 },
    ]);
    expect(main.conditions).toEqual({ ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } });
    const names = (repo: string) => gh.repos.get(repo)!.rulesets.map((r) => r.name);
    const critical = c.repos.find((r) => r.risk === 'critical' && r.name !== '.github-private')!;
    expect(names(critical.name)).toContain('lathonia-critical');
    expect(names(c.repos.find((r) => r.risk !== 'critical' && r.name !== '.github-private')!.name)).not.toContain(
      'lathonia-critical',
    );
    expect(names('robotics')).not.toContain('lathonia-push-protection');

    expect(gh.repos.get('constitution')!.settings.has_wiki).toBe(true);
    expect(gh.file('constitution', 'handbook/Approval-matrix.md')).toBeUndefined();
    const contracts = gh.repos.get('contracts')!;
    expect(contracts.envs.size).toBeGreaterThan(0);
    expect([...contracts.envs.values()].some((e) => e.body.protection_rules)).toBe(true);
    expect(gh.secConfigs).toHaveLength(1);
    expect(gh.defaultScope).toBe('public');
    expect(gh.actions['permissions/fork-pr-contributor-approval']).toEqual({ approval_policy: 'all_external_contributors' });
    expect(gh.attached.has('.github-private')).toBe(false);
    expect(gh.file('robotics', '.github/workflows/gate.yml')).toContain("required by this repository's lathonia-default-branch");
    expect(report.warnings).toEqual([]);

    gh.writes = [];
    await run(gh, {}, c);
    expect(gh.writes).toEqual([]);
  });

  it('on the Free plan with private repositories skips what the plan lacks and stays idempotent', async () => {
    const gh = new FakeGitHub(load().org.org, 'free');
    const c = free('private');
    const { report } = await run(gh, {}, c);
    expect(gh.rulesets).toEqual([]);
    expect(gh.secConfigs).toEqual([]);
    expect([...gh.repos.values()].every((r) => r.envs.size === 0 && r.settings.has_wiki !== true)).toBe(true);
    expect([...gh.repos.keys()].every((name) => gh.file(name, '.github/workflows/gate.yml'))).toBe(true);
    expect(gh.file('constitution', 'handbook/Approval-matrix.md')).toContain('# Approval matrix');
    expect(report.skipped).toContain('Wiki on private repositories (needs team)');
    expect(report.skipped.some((s) => s.startsWith('Organization rulesets'))).toBe(true);
    expect([...gh.repos.values()].every((r) => r.rulesets.length === 0)).toBe(true);
    gh.writes = [];
    await run(gh, {}, c);
    expect(gh.writes).toEqual([]);
  });

  it('uses the organization login from org.yaml everywhere', async () => {
    const c = team();
    c.org.org = 'Lathonia-Group';
    const gh = new FakeGitHub('Lathonia-Group');
    await run(gh, {}, c);
    const all = [...gh.repos.keys()].flatMap((name) => [...gh.repos.get(name)!.branches.get('main')!.files.values()]).join('\n');
    expect(all).toContain('@Lathonia-Group/security');
    expect(all).not.toMatch(/@Lathonia\/|Lathonia\/org-config/);
    expect((gh.actions['permissions/selected-actions'] as { patterns_allowed: string[] }).patterns_allowed).toContain(
      'Lathonia-Group/*',
    );
  });
});
