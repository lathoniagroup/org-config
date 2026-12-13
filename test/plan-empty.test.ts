import { describe, expect, it } from 'vitest';
import { Reconciler } from '../src/apply/apply.js';
import { httpStatus } from '../src/github/client.js';
import { FakeGitHub } from './fake-github.js';
import { load } from './helpers.js';

describe('a new organization', () => {
  it('a dry run on its configured plan works and writes nothing, though GitHub answers 409 for the allow-list', async () => {
    const c = load();
    const gh = new FakeGitHub(c.org.org, c.org.plan);
    const report = await new Reconciler(gh, c, { dryRun: true, prune: false }).run();
    expect(gh.writes).toEqual([]);
    expect(report.ops.map((o) => o.what)).toContain('Actions: allow-list');
    expect(report.ops.length).toBeGreaterThan(100);
    expect(report.warnings.filter((w) => !w.includes('placeholder pin'))).toEqual([]);
  });

  it('finishes an organization that a first run only partly set up', async () => {
    const c = load();
    const source = [{ path: 'gate/action.yml', content: 'name: Lathonia gate\n', managed: false }];
    const gh = new FakeGitHub(c.org.org, c.org.plan);
    // A partial state: allow-list switched on with an older list, one team and one repository made.
    gh.actions.permissions = { enabled_repositories: 'all', allowed_actions: 'selected', sha_pinning_required: false };
    gh.actions['permissions/selected-actions'] = { github_owned_allowed: true, patterns_allowed: ['someone/else@*'] };
    await gh.request('POST', `/orgs/${c.org.org}/teams`, { name: 'Founders', privacy: 'closed' });
    await gh.request('POST', `/orgs/${c.org.org}/repos`, { name: 'robotics', private: false, auto_init: true });
    await new Reconciler(gh, c, { dryRun: false, prune: false, sources: { 'org-config': source } }).run();
    expect(gh.repos.size).toBe(c.repos.length);
    expect((gh.actions['permissions/selected-actions'] as { patterns_allowed: string[] }).patterns_allowed).toContain(
      `${c.org.org}/*`,
    );
    gh.writes = [];
    await new Reconciler(gh, c, { dryRun: false, prune: false, sources: { 'org-config': source } }).run();
    expect(gh.writes).toEqual([]);
  });

  it('fills org-config and platform when an earlier run created them and stopped before filling them', async () => {
    const c = load();
    const gh = new FakeGitHub(c.org.org, c.org.plan);
    const orgConfig = [{ path: 'gate/action.yml', content: 'name: Lathonia gate\n', managed: false }];
    const platform = [{ path: 'package.json', content: '{}\n', managed: false }];
    // The state Dario's run left: both repositories made with only GitHub's first commit.
    for (const name of ['org-config', 'platform'])
      await gh.request('POST', `/orgs/${c.org.org}/repos`, { name, private: false, auto_init: true });
    await new Reconciler(gh, c, { dryRun: false, prune: false, sources: { 'org-config': orgConfig, platform } }).run();
    const gateSha = gh.repos.get('org-config')!.branches.get('main')!.touched.get('gate/action.yml')!;
    expect(gateSha).toBeDefined();
    expect(gh.file('org-config', '.github/workflows/gate.yml')).toContain(`@${gateSha}`);
    expect(gh.file('platform', 'package.json')).toBe('{}\n');
    expect(gh.file('platform', 'lathonia.yaml')).toBeDefined();
    expect([...gh.repos.values()].every((r) => r.pulls.length === 0)).toBe(true);
    gh.writes = [];
    await new Reconciler(gh, c, { dryRun: false, prune: false, sources: { 'org-config': orgConfig } }).run();
    expect(gh.writes).toEqual([]);
  });

  it('reads the HTTP status from gh output', () => {
    expect(httpStatus('', 'gh: Conflict (HTTP 409)')).toBe(409);
    expect(httpStatus('{"message":"Conflict","status":"409"}', '')).toBe(409);
    expect(httpStatus('not json', 'boom')).toBe(0);
  });
});
