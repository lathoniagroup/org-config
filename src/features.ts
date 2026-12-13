import { isPublic, type Config } from './config.js';
import { supports, type Needs } from './apply/desired.js';

interface Feature {
  name: string;
  needs: Needs;
  /** Works on any plan when the repositories are public. */
  freeWhenPublic?: boolean;
  /** What Lathonia does instead when the plan lacks the feature. */
  instead?: string;
}

/** What the setup uses, and the plan or add-on each needs. */
export const FEATURES: Feature[] = [
  { name: 'Teams and nested teams, team-only write access', needs: 'free' },
  { name: 'Organization settings: only owners create repositories, no forks of private repositories', needs: 'free' },
  { name: 'Actions allow-list, actions pinned to commit SHAs, read-only workflow token', needs: 'free' },
  { name: 'OIDC with subject naming repository, environment and workflow file', needs: 'free' },
  { name: 'Dependabot alerts and update pull requests', needs: 'free' },
  { name: 'Issue forms, labels, pull request template, CODEOWNERS file', needs: 'free' },
  { name: 'Projects (Roadmap, Growth Engine, Assurance, Capital Pipeline, one per sector)', needs: 'free' },
  { name: 'Discussions', needs: 'free' },
  { name: 'Lathonia gate on every pull request (checks, comment, affected-sector labels)', needs: 'free' },
  { name: 'Payout verification: two different approvers on the merged pull request', needs: 'free' },
  {
    name: 'Rulesets: pull requests only, signed commits, linear history, code owner approval, gate must pass',
    needs: 'team',
    freeWhenPublic: true,
    instead: 'the gate still checks and comments, but GitHub cannot stop a merge; merge only when the gate is green',
  },
  {
    name: 'One organization ruleset with the gate as a required workflow (instead of a ruleset in each repository)',
    needs: 'team',
    instead: 'each public repository carries the same rules and requires the "Lathonia gate" check',
  },
  {
    name: 'Push rules blocking keys, certificates, .env files and large binaries',
    needs: 'team',
    instead: 'secret scanning push protection blocks known secrets; other files are caught in review',
  },
  { name: 'Wiki', needs: 'team', freeWhenPublic: true, instead: "the same pages go into each repository's handbook/ folder" },
  {
    name: 'Environments: deploy only from main, required reviewers on payout environments',
    needs: 'enterprise',
    freeWhenPublic: true,
    instead: 'the gate enforces the two approvals; the payout release stays off',
  },
  {
    name: 'Secret scanning with push protection',
    needs: 'addon:secret-protection',
    freeWhenPublic: true,
  },
  {
    name: 'CodeQL code scanning and dependency review',
    needs: 'addon:code-security',
    freeWhenPublic: true,
    instead: 'npm audit runs in CI',
  },
  { name: 'Branch-name and commit-message rules', needs: 'enterprise' },
  {
    name: 'SAML single sign-on, audit log API and streaming',
    needs: 'enterprise',
    instead: 'export the audit log by hand each month',
  },
];

export function featureReport(c: Config): string {
  const anyPublic = c.repos.some(isPublic);
  const ok = (f: Feature) => supports(c, f.needs) || (anyPublic && f.freeWhenPublic === true);
  const works = FEATURES.filter(ok);
  const skipped = FEATURES.filter((f) => !ok(f));
  const vis = c.org.repositoryVisibility;
  const lines = [`Plan "${c.org.plan}" for organization "${c.org.org}", ${vis} repositories`, '', 'Works:'];
  lines.push(...works.map((f) => `  + ${f.name}${!supports(c, f.needs) ? ' (because the repositories are public)' : ''}`));
  if (skipped.length > 0) {
    lines.push('', 'Skipped on this plan:');
    for (const f of skipped) lines.push(`  - ${f.name} (needs ${f.needs})${f.instead ? `\n      instead: ${f.instead}` : ''}`);
  }
  if (c.org.plan === 'free')
    lines.push(
      '',
      anyPublic
        ? 'Public repositories: anyone can read the code, issues, wiki and pull requests. Only the teams can write.\n.github-private (the members-only profile) stays private.'
        : 'On Free, rulesets, branch protection, wiki and environments work on public repositories only.\nEvery repository here is private, so they are skipped.',
    );
  return lines.join('\n');
}
