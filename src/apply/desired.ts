import { isPublic, type Config, type Plan, type Repo } from '../config.js';

/** Minimum plan (and add-on) each feature needs on private repositories. */
export type Needs = Plan | 'addon:secret-protection' | 'addon:code-security';
const RANK: Record<Plan, number> = { free: 0, team: 1, enterprise: 2 };

export function supports(c: Config, needs: Needs): boolean {
  if (needs === 'addon:secret-protection')
    return c.org.plan === 'enterprise' || (c.org.plan === 'team' && c.org.addons.secretProtection);
  if (needs === 'addon:code-security') return c.org.plan === 'enterprise' || (c.org.plan === 'team' && c.org.addons.codeSecurity);
  return RANK[c.org.plan] >= RANK[needs];
}

/** A bypass actor or workflow reference that needs an id only known once the org exists. */
export type Ref = { team: string } | { repoId: string };

export interface RulesetSpec {
  name: string;
  needs: Needs;
  why: string;
  target: 'branch' | 'tag' | 'push';
  enforcement: 'active' | 'evaluate';
  bypass: Array<
    { team: string; mode: 'always' | 'pull_request' } | { role: 'maintain' | 'admin'; mode: 'always' | 'pull_request' }
  >;
  conditions: Record<string, unknown>;
  rules: Array<Record<string, unknown>>;
}

const ALL_REPOS = { repository_name: { include: ['~ALL'], exclude: [], protected: true } };

export const GATE_WORKFLOW = { repo: 'org-config', path: '.github/workflows/gate.yml', ref: 'refs/heads/main' };

/** The GitHub Actions app: a required status check must come from it, so nobody can fake the gate. */
export const GITHUB_ACTIONS_APP_ID = 15368;
export const GATE_CHECK = 'Lathonia gate';

/** Org rulesets need Team. Without them, public repositories carry the same rules themselves. */
export const useRepoRulesets = (c: Config, r: Repo) => !supports(c, 'team') && isPublic(r);

/**
 * The organization rulesets rewritten for one repository (Free plan, public repository):
 *  - the required workflow becomes a required status check "Lathonia gate" from GitHub Actions
 *    (the repository runs the gate itself, see .github/workflows/gate.yml);
 *  - the critical ruleset applies only when this repository is critical;
 *  - push rulesets (not available on public repositories) and Enterprise rules are left out;
 *  - the code scanning rule is left out: CodeQL still runs and reports, but on Free a missing analysis
 *    would block every merge.
 */
export function repoRulesets(c: Config, r: Repo): RulesetSpec[] {
  const out: RulesetSpec[] = [];
  for (const rs of rulesets(c)) {
    if (rs.target === 'push' || rs.needs === 'enterprise') continue;
    if (rs.name === 'lathonia-critical' && r.risk !== 'critical') continue;
    const { ref_name } = rs.conditions as { ref_name: unknown };
    const rules = rs.rules
      .filter((x) => x.type !== 'code_scanning')
      .map((x) =>
        x.type === 'workflows'
          ? {
              type: 'required_status_checks',
              parameters: {
                strict_required_status_checks_policy: false,
                do_not_enforce_on_create: true,
                required_status_checks: [{ context: GATE_CHECK, integration_id: GITHUB_ACTIONS_APP_ID }],
              },
            }
          : x,
      );
    out.push({ ...rs, needs: 'free', conditions: { ref_name }, rules });
  }
  return out;
}

export function rulesets(c: Config): RulesetSpec[] {
  // In Genesis the founder is often the only person, and nobody may approve their own pull request.
  // Founders may then merge past the rules through a pull request; GitHub records every bypass.
  const genesisBypass = c.org.genesisMode ? [{ team: 'founders', mode: 'pull_request' as const }] : [];
  const pr = (approvals: number) => ({
    type: 'pull_request',
    parameters: {
      required_approving_review_count: approvals,
      dismiss_stale_reviews_on_push: true,
      require_code_owner_review: true,
      require_last_push_approval: true,
      required_review_thread_resolution: true,
      allowed_merge_methods: ['squash'],
    },
  });
  const codeScanning = supports(c, 'addon:code-security')
    ? [
        {
          type: 'code_scanning',
          parameters: {
            code_scanning_tools: [{ tool: 'CodeQL', security_alerts_threshold: 'high_or_higher', alerts_threshold: 'errors' }],
          },
        },
      ]
    : [];
  const out: RulesetSpec[] = [
    {
      name: 'lathonia-default-branch',
      needs: 'team',
      why: 'Every default branch: pull requests only, signed linear history, code owners, the Lathonia gate.',
      target: 'branch',
      enforcement: 'active',
      bypass: genesisBypass,
      conditions: { ...ALL_REPOS, ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
      rules: [
        { type: 'deletion' },
        { type: 'non_fast_forward' },
        { type: 'required_linear_history' },
        { type: 'required_signatures' },
        pr(1),
        {
          type: 'workflows',
          parameters: {
            do_not_enforce_on_create: true,
            workflows: [{ repository_id: { repoId: GATE_WORKFLOW.repo }, path: GATE_WORKFLOW.path, ref: GATE_WORKFLOW.ref }],
          },
        },
        ...codeScanning,
      ],
    },
    {
      name: 'lathonia-critical',
      needs: 'team',
      why: 'Critical repositories (risk-tier critical): two approvals.',
      target: 'branch',
      enforcement: 'active',
      bypass: genesisBypass,
      conditions: {
        repository_property: { include: [{ name: 'risk-tier', property_values: ['critical'], source: 'custom' }], exclude: [] },
        ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] },
      },
      rules: [pr(2)],
    },
    {
      name: 'lathonia-release-branches',
      needs: 'team',
      why: 'release/* branches are approved technical specifications.',
      target: 'branch',
      enforcement: 'active',
      bypass: [],
      conditions: { ...ALL_REPOS, ref_name: { include: ['refs/heads/release/**'], exclude: [] } },
      rules: [{ type: 'deletion' }, { type: 'non_fast_forward' }, { type: 'required_signatures' }, pr(2)],
    },
    {
      name: 'lathonia-release-tags',
      needs: 'team',
      why: 'Version tags are immutable and only maintainers create them.',
      target: 'tag',
      enforcement: 'active',
      bypass: [
        { role: 'maintain', mode: 'always' },
        { team: 'founders', mode: 'always' },
      ],
      conditions: { ...ALL_REPOS, ref_name: { include: ['refs/tags/v*', 'refs/tags/gate-v*'], exclude: [] } },
      rules: [{ type: 'creation' }, { type: 'update' }, { type: 'deletion' }, { type: 'required_signatures' }],
    },
    {
      name: 'lathonia-push-protection',
      needs: 'team',
      why: 'Keys, environment files and large binaries never enter any branch.',
      target: 'push',
      enforcement: 'active',
      bypass: [],
      conditions: { repository_name: { include: ['~ALL'], exclude: [] } },
      rules: [
        {
          type: 'file_path_restriction',
          parameters: {
            restricted_file_paths: [
              '**/*.pem',
              '**/*.key',
              '**/id_rsa*',
              '**/id_ed25519*',
              '**/.env',
              '**/.env.*',
              '**/*.p12',
              '**/*.pfx',
              '**/*.keystore',
              '**/*.tfstate',
            ],
          },
        },
        { type: 'max_file_size', parameters: { max_file_size: 50 } },
        { type: 'file_extension_restriction', parameters: { restricted_file_extensions: ['.exe', '.dll', '.msi', '.dmg'] } },
      ],
    },
    {
      name: 'lathonia-metadata',
      needs: 'enterprise',
      why: 'Branch names and commit messages follow the contribution conventions.',
      target: 'branch',
      enforcement: 'active',
      bypass: [],
      conditions: {
        ...ALL_REPOS,
        ref_name: {
          include: ['~ALL'],
          exclude: [
            '~DEFAULT_BRANCH',
            'refs/heads/release/**',
            'refs/heads/gh-readonly-queue/**',
            'refs/heads/dependabot/**',
            'refs/heads/org-config/**',
          ],
        },
      },
      rules: [
        {
          type: 'branch_name_pattern',
          parameters: {
            name: 'Branch name',
            operator: 'regex',
            pattern: '^(feat|fix|docs|proposal|payout|evidence|chore|security)/[a-z0-9._-]+$',
            negate: false,
          },
        },
      ],
    },
  ];
  return out;
}

export interface LabelSpec {
  name: string;
  color: string;
  description: string;
}

const SECTOR_COLOR: Record<string, string> = {
  governance: '5319e7',
  robotics: '1d76db',
  botanics: '0e8a16',
  intelligence: '7057ff',
  infrastructure: '8a6d3b',
  systems: '006b75',
  energy: 'fbca04',
  assurance: 'b60205',
  capital: '0052cc',
};

export function labels(c: Config): LabelSpec[] {
  const out: LabelSpec[] = [];
  for (const [t, def] of Object.entries(c.matrix.types))
    out.push({ name: `type:${t}`, color: 'c5def5', description: def.description.slice(0, 100) });
  for (const s of c.sectors) {
    out.push({
      name: `sector:${s.id}`,
      color: SECTOR_COLOR[s.id] ?? 'ededed',
      description: `${s.name}: ${s.purpose}`.slice(0, 100),
    });
    out.push({
      name: `affected:${s.id}`,
      color: 'f9d0c4',
      description: `The dependency graph says ${s.name} must check this.`.slice(0, 100),
    });
  }
  out.push(
    { name: 'needs:triage', color: 'ededed', description: 'New, not looked at yet.' },
    { name: 'needs:evidence', color: 'fef2c0', description: 'Waiting for test results, reports or inspection evidence.' },
    { name: 'needs:funding', color: 'fef2c0', description: 'Approved, waiting for funding.' },
    { name: 'growth-engine', color: 'bfdadc', description: 'Generated by the Growth Engine for the next phase.' },
    { name: 'physical-deployment', color: 'd93f0b', description: 'Will be built, installed or switched on at the site.' },
    { name: 'security', color: 'b60205', description: 'Security relevant. Report vulnerabilities privately, never in an issue.' },
  );
  return out;
}

export function repoTeams(r: Repo) {
  return Object.entries(r.teams).map(([team, permission]) => ({ team, permission }));
}

/** Custom property values per repository. */
export function propertyValues(r: Repo) {
  return [
    { property_name: 'sector', value: r.sector },
    { property_name: 'repo-kind', value: r.kind },
    { property_name: 'risk-tier', value: r.risk },
    { property_name: 'physical-impact', value: String(r.physical) },
    ...(r.phase ? [{ property_name: 'lifecycle-phase', value: r.phase }] : []),
  ];
}

/** The organization's own actions (the gate) are always on the allow-list, whatever the login is. */
export function selectedActions(c: Config) {
  const own = `${c.org.org}/*`;
  const s = c.org.actions.selected;
  return { ...s, patterns_allowed: s.patterns_allowed.includes(own) ? s.patterns_allowed : [...s.patterns_allowed, own] };
}
