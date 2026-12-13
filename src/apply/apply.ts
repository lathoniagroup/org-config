import { isPublic, type Config, type Repo, type Team } from '../config.js';
import { HttpError, getOrUndefined, listAll, type GitHub } from '../github/client.js';
import {
  labels,
  propertyValues,
  repoRulesets,
  repoTeams,
  rulesets,
  useRepoRulesets,
  selectedActions,
  supports,
  type Needs,
  type RulesetSpec,
} from './desired.js';
import { PENDING_GATE_SHA, seedFiles, type SeedFile } from './seed.js';

export interface Op {
  method: string;
  path: string;
  what: string;
}

export interface ApplyOptions {
  dryRun: boolean;
  /** Remove team members and team repository access that the config does not list. */
  prune: boolean;
  log?: (line: string) => void;
  /**
   * Source trees to commit when this run creates a repository: org-config gets this project, platform
   * gets the web application. Keyed by repository name.
   */
  sources?: Record<string, SeedFile[]>;
}

export interface ApplyReport {
  ops: Op[];
  skipped: string[];
  warnings: string[];
  manual: string[];
}

const ROLE_ID = { maintain: 2, admin: 5 } as const;

/** Compares the keys present in `want` against `have` (deep, order-sensitive for arrays). */
export function differs(want: unknown, have: unknown): boolean {
  if (Array.isArray(want)) {
    if (!Array.isArray(have) || have.length !== want.length) return true;
    return want.some((w, i) => differs(w, have[i]));
  }
  if (want && typeof want === 'object') {
    if (!have || typeof have !== 'object') return true;
    return Object.entries(want).some(([k, v]) => differs(v, (have as Record<string, unknown>)[k]));
  }
  return want !== have;
}

export class Reconciler {
  readonly report: ApplyReport = { ops: [], skipped: [], warnings: [], manual: [] };
  private teamIds = new Map<string, number>();
  private repoIds = new Map<string, number>();
  private created = new Set<string>();
  /** org-config commit that holds the gate action (latest commit touching gate/). */
  private gateSha = PENDING_GATE_SHA;
  readonly org: string;

  constructor(
    private gh: GitHub,
    private c: Config,
    private opts: ApplyOptions,
  ) {
    this.org = c.org.org;
  }

  private log(line: string) {
    this.opts.log?.(line);
  }

  /** Performs (or, in a dry run, records) one change. */
  private async write<T = unknown>(method: string, path: string, body: unknown, what: string) {
    this.report.ops.push({ method, path, what });
    this.log(`${this.opts.dryRun ? '[dry-run] ' : ''}${what}`);
    if (this.opts.dryRun) return undefined as T | undefined;
    return this.gh.request<T>(method, path, body);
  }

  private skipOnce(what: string, needs: Needs) {
    const line = `${what} (needs ${needs})`;
    if (!this.report.skipped.includes(line)) this.report.skipped.push(line);
  }

  private gated(needs: Needs, what: string): boolean {
    if (supports(this.c, needs)) return true;
    this.report.skipped.push(`${what} (needs ${needs})`);
    return false;
  }

  /** Runs a step; a plan or permission refusal becomes a warning instead of stopping the run. */
  private async soft(what: string, fn: () => Promise<void>) {
    try {
      await fn();
    } catch (e) {
      if (e instanceof HttpError && [402, 403, 404, 409, 422].includes(e.status)) {
        this.report.warnings.push(`${what}: ${e.message}`);
        this.log(`warning: ${what}: HTTP ${e.status}`);
        return;
      }
      throw e;
    }
  }

  async run() {
    const org = await getOrUndefined<{ login: string; plan?: { name: string }; two_factor_requirement_enabled?: boolean }>(
      this.gh,
      `/orgs/${this.org}`,
    );
    if (!org) throw new Error(`Organization ${this.org} does not exist or this gh sign-in cannot see it.`);
    if (org.plan?.name && org.plan.name !== this.c.org.plan && !(org.plan.name === 'free' && this.c.org.plan === 'free'))
      this.report.warnings.push(`org.yaml says plan "${this.c.org.plan}", GitHub reports "${org.plan.name}".`);
    if (org.two_factor_requirement_enabled === false)
      this.report.manual.push('Turn on "Require two-factor authentication" in Organization settings > Authentication security.');

    await this.orgSettings();
    await this.soft('custom properties', () => this.customProperties());
    await this.soft('Actions policy', () => this.actions());
    if (this.c.repos.some(isPublic)) await this.soft('Actions: fork pull requests', () => this.forkApproval());
    await this.teams();
    // org-config first: the gate action every other repository pins lives there.
    const ordered = [...this.c.repos].sort((a, b) => Number(b.name === 'org-config') - Number(a.name === 'org-config'));
    for (const r of ordered) await this.repo(r);
    await this.soft('security configuration', () => this.securityConfiguration());
    if (supports(this.c, 'team')) {
      for (const rs of rulesets(this.c))
        if (this.gated(rs.needs, `ruleset ${rs.name}`)) await this.soft(`ruleset ${rs.name}`, () => this.ruleset(rs));
    } else {
      this.skipOnce('Organization rulesets (each public repository carries the same rules itself)', 'team');
      this.skipOnce(
        'Push rules that keep keys, .env files and binaries out of every branch (secret scanning push protection still blocks secrets)',
        'team',
      );
      const priv = this.c.repos.filter((r) => !isPublic(r));
      if (priv.length > 0)
        this.skipOnce(`Branch rules on the private repositories ${priv.map((r) => r.name).join(', ')}`, 'team');
    }
    this.manualSteps();
    return this.report;
  }

  async orgSettings() {
    const have = await this.gh.request<Record<string, unknown>>('GET', `/orgs/${this.org}`);
    const want = { ...this.c.org.settings, description: this.c.org.description, name: this.c.org.displayName };
    const patch = Object.fromEntries(Object.entries(want).filter(([k, v]) => differs(v, have[k])));
    if (Object.keys(patch).length > 0)
      await this.write('PATCH', `/orgs/${this.org}`, patch, `org settings: ${Object.keys(patch).join(', ')}`);
  }

  async customProperties() {
    const have = await this.gh.request<Array<Record<string, unknown>>>('GET', `/orgs/${this.org}/properties/schema`);
    const want = this.c.org.customProperties.map(({ name, ...rest }) => ({ property_name: name, ...rest }));
    const changed = want.filter((w) => {
      const h = have.find((x) => x.property_name === w.property_name);
      return !h || differs(w, h);
    });
    if (changed.length > 0)
      await this.write(
        'PATCH',
        `/orgs/${this.org}/properties/schema`,
        { properties: changed },
        `custom properties: ${changed.map((p) => p.property_name).join(', ')}`,
      );
  }

  async actions() {
    const a = this.c.org.actions;
    const base = `/orgs/${this.org}/actions`;
    const perm = {
      enabled_repositories: a.enabled_repositories,
      allowed_actions: a.allowed_actions,
      sha_pinning_required: a.sha_pinning_required,
    };
    const havePerm = await this.gh.request<{ allowed_actions?: string }>('GET', `${base}/permissions`);
    if (differs(perm, havePerm)) await this.write('PUT', `${base}/permissions`, perm, 'Actions: allowed actions and SHA pinning');
    if (a.allowed_actions === 'selected') {
      // A new organization allows all actions; GitHub then answers 409 for the allow-list.
      const haveList =
        havePerm.allowed_actions === 'selected'
          ? await this.gh.request('GET', `${base}/permissions/selected-actions`)
          : undefined;
      if (differs(selectedActions(this.c), haveList))
        await this.write('PUT', `${base}/permissions/selected-actions`, selectedActions(this.c), 'Actions: allow-list');
    }
    if (differs(a.workflowPermissions, await this.gh.request('GET', `${base}/permissions/workflow`)))
      await this.write(
        'PUT',
        `${base}/permissions/workflow`,
        a.workflowPermissions,
        'Actions: read-only GITHUB_TOKEN, no PR approvals',
      );
    const sub = { include_claim_keys: a.oidcSubjectClaims };
    if (differs(sub, await this.gh.request('GET', `${base}/oidc/customization/sub`)))
      await this.write('PUT', `${base}/oidc/customization/sub`, sub, 'OIDC: subject claim names repo, context and workflow');
  }

  /** Public repositories: workflows from any outside contributor's fork wait for a maintainer's approval. */
  async forkApproval() {
    const path = `/orgs/${this.org}/actions/permissions/fork-pr-contributor-approval`;
    const want = { approval_policy: 'all_external_contributors' };
    if (differs(want, await this.gh.request('GET', path)))
      await this.write('PUT', path, want, 'Actions: approve workflow runs from every outside contributor');
  }

  private parentOf(slug: string): string | undefined {
    return this.c.teams.find((t) => t.children.includes(slug))?.slug;
  }

  /** Parents before children, so a child can point at its parent's id. */
  private orderedTeams(): Team[] {
    const out: Team[] = [];
    const add = (t: Team) => {
      if (out.includes(t)) return;
      const p = this.parentOf(t.slug);
      if (p) add(this.c.teams.find((x) => x.slug === p)!);
      out.push(t);
    };
    this.c.teams.forEach(add);
    return out;
  }

  async teams() {
    for (const t of this.orderedTeams()) {
      const path = `/orgs/${this.org}/teams/${t.slug}`;
      const have = await getOrUndefined<{
        id: number;
        name: string;
        description: string | null;
        privacy: string;
        parent: { slug: string } | null;
      }>(this.gh, path);
      const parent = this.parentOf(t.slug);
      const parentId = parent ? this.teamIds.get(parent) : undefined;
      const body = {
        name: t.name,
        description: t.description,
        privacy: 'closed',
        notification_setting: 'notifications_enabled',
        ...(parent ? { parent_team_id: parentId ?? null } : {}),
      };
      if (!have) {
        const made = await this.write<{ id: number }>('POST', `/orgs/${this.org}/teams`, body, `team ${t.slug}: create`);
        this.teamIds.set(t.slug, made?.id ?? -1);
      } else {
        this.teamIds.set(t.slug, have.id);
        const drift =
          have.name !== t.name ||
          (have.description ?? '') !== t.description ||
          have.privacy !== 'closed' ||
          (have.parent?.slug ?? undefined) !== parent;
        if (drift) await this.write('PATCH', path, body, `team ${t.slug}: update`);
      }
      await this.memberships(t, Boolean(have));
    }
  }

  private async memberships(t: Team, exists: boolean) {
    const want = new Map<string, 'maintainer' | 'member'>();
    for (const m of t.members) want.set(m.toLowerCase(), 'member');
    for (const m of t.maintainers) want.set(m.toLowerCase(), 'maintainer');
    const have = new Map<string, string>();
    if (exists) {
      for (const role of ['maintainer', 'member'] as const) {
        const list = await listAll<{ login: string }>(this.gh, `/orgs/${this.org}/teams/${t.slug}/members?role=${role}`);
        for (const u of list) have.set(u.login.toLowerCase(), role);
      }
    }
    for (const [login, role] of want)
      if (have.get(login) !== role)
        await this.write(
          'PUT',
          `/orgs/${this.org}/teams/${t.slug}/memberships/${login}`,
          { role },
          `team ${t.slug}: ${login} as ${role}`,
        );
    if (this.opts.prune)
      for (const login of have.keys())
        if (!want.has(login))
          await this.write(
            'DELETE',
            `/orgs/${this.org}/teams/${t.slug}/memberships/${login}`,
            undefined,
            `team ${t.slug}: remove ${login}`,
          );
  }

  async repo(r: Repo) {
    const path = `/repos/${this.org}/${r.name}`;
    let have = await getOrUndefined<Record<string, unknown> & { id: number }>(this.gh, path);
    const settings: Record<string, string | boolean> = { ...r.settings, description: r.description };
    // On Free, private repositories have no wiki; asking for one would be refused or ignored every run.
    if (!supports(this.c, 'team') && !isPublic(r) && settings.has_wiki === true) {
      delete settings.has_wiki;
      this.skipOnce('Wiki on private repositories', 'team');
    }
    const { visibility, ...patchable } = settings;
    if (!have) {
      const made = await this.write<{ id: number }>(
        'POST',
        `/orgs/${this.org}/repos`,
        { name: r.name, private: visibility === 'private', visibility, auto_init: true, ...patchable },
        `repo ${r.name}: create (${visibility})`,
      );
      this.created.add(r.name);
      this.repoIds.set(r.name, made?.id ?? -1);
      have = { id: made?.id ?? -1, ...settings, private: visibility === 'private' };
    } else {
      this.repoIds.set(r.name, have.id);
      const haveVisibility = have.private === true ? 'private' : 'public';
      if (haveVisibility !== visibility) await this.write('PATCH', path, { visibility }, `repo ${r.name}: make ${visibility}`);
      const patch = Object.fromEntries(Object.entries(patchable).filter(([k, v]) => differs(v, have![k])));
      if (Object.keys(patch).length > 0)
        await this.write('PATCH', path, patch, `repo ${r.name}: ${Object.keys(patch).join(', ')}`);
    }
    const exists = !this.created.has(r.name);
    if (exists) {
      const topics = await this.gh.request<{ names: string[] }>('GET', `${path}/topics`);
      if (differs([...r.topics].sort(), [...topics.names].sort()))
        await this.write('PUT', `${path}/topics`, { names: r.topics }, `repo ${r.name}: topics`);
    } else await this.write('PUT', `${path}/topics`, { names: r.topics }, `repo ${r.name}: topics`);

    await this.soft(`repo ${r.name}: custom properties`, async () => {
      const want = propertyValues(r);
      const current = exists
        ? await this.gh.request<Array<{ property_name: string; value: unknown }>>('GET', `${path}/properties/values`)
        : [];
      const drift = want.filter((w) => current.find((x) => x.property_name === w.property_name)?.value !== w.value);
      if (drift.length > 0)
        await this.write(
          'PATCH',
          `/orgs/${this.org}/properties/values`,
          { repository_names: [r.name], properties: drift },
          `repo ${r.name}: properties ${drift.map((d) => d.property_name).join(', ')}`,
        );
    });

    await this.repoAccess(r, exists);
    if (r.actionsAccess)
      await this.soft(`repo ${r.name}: Actions access`, async () => {
        const cur = exists
          ? await this.gh.request<{ access_level: string }>('GET', `${path}/actions/permissions/access`)
          : { access_level: 'none' };
        if (cur.access_level !== r.actionsAccess)
          await this.write(
            'PUT',
            `${path}/actions/permissions/access`,
            { access_level: r.actionsAccess },
            `repo ${r.name}: share actions with the organization`,
          );
      });
    if (r.environments.length > 0 && !supports(this.c, 'team') && !isPublic(r))
      this.skipOnce('Environments on private repositories (deploy only from main, payout environments)', 'team');
    else
      for (const env of r.environments)
        await this.soft(`repo ${r.name}: environment ${env.name}`, () => this.environment(r, env, exists));
    await this.soft(`repo ${r.name}: labels`, () => this.labels(r, exists));
    await this.soft(`repo ${r.name}: files`, () => this.seed(r));
    if (useRepoRulesets(this.c, r))
      for (const rs of repoRulesets(this.c, r)) await this.soft(`repo ${r.name}: ruleset ${rs.name}`, () => this.ruleset(rs, r));
  }

  private async repoAccess(r: Repo, exists: boolean) {
    const path = `/repos/${this.org}/${r.name}`;
    const have = exists ? await listAll<{ slug: string; permission: string }>(this.gh, `${path}/teams`) : [];
    // The REST API names write "push" and read "pull", both when it reports and when it takes a permission.
    const norm = (p: string) => ({ push: 'write', pull: 'read' })[p] ?? p;
    const api = (p: string) => ({ write: 'push', read: 'pull' })[p] ?? p;
    for (const { team, permission } of repoTeams(r)) {
      const cur = have.find((h) => h.slug === team);
      if (!cur || norm(cur.permission) !== permission)
        await this.write(
          'PUT',
          `/orgs/${this.org}/teams/${team}/repos/${this.org}/${r.name}`,
          { permission: api(permission) },
          `repo ${r.name}: ${team} ${permission}`,
        );
    }
    if (this.opts.prune)
      for (const h of have)
        if (!(h.slug in r.teams))
          await this.write(
            'DELETE',
            `/orgs/${this.org}/teams/${h.slug}/repos/${this.org}/${r.name}`,
            undefined,
            `repo ${r.name}: remove ${h.slug}`,
          );
  }

  private async environment(r: Repo, env: Repo['environments'][number], exists: boolean) {
    const path = `/repos/${this.org}/${r.name}/environments/${env.name}`;
    // Required reviewers and wait timers: any plan on public repositories, Enterprise on private ones.
    const protections = supports(this.c, 'enterprise') || isPublic(r);
    if (!protections && (env.reviewers.length > 0 || env.waitTimerMinutes > 0))
      this.report.skipped.push(
        `repo ${r.name} env ${env.name}: required reviewers and wait timer (needs enterprise for private repositories; the gate and payout workflow enforce approvals instead)`,
      );
    const reviewers = protections ? env.reviewers.map((t) => ({ type: 'Team', id: this.teamIds.get(t) ?? -1 })) : [];
    const body = {
      ...(protections ? { wait_timer: env.waitTimerMinutes, prevent_self_review: env.preventSelfReview, reviewers } : {}),
      deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
    };
    const have = exists ? await getOrUndefined<Record<string, unknown>>(this.gh, path) : undefined;
    if (!have || differs({ deployment_branch_policy: body.deployment_branch_policy }, have))
      await this.write('PUT', path, body, `repo ${r.name}: environment ${env.name}`);
    else if (protections) {
      const rules =
        (have.protection_rules as Array<{
          type: string;
          reviewers?: Array<{ reviewer: { id: number } }>;
          wait_timer?: number;
          prevent_self_review?: boolean;
        }>) ?? [];
      const rev = rules.find((x) => x.type === 'required_reviewers');
      const haveIds = (rev?.reviewers ?? []).map((x) => x.reviewer.id).sort();
      if (differs(reviewers.map((x) => x.id).sort(), haveIds) || rev?.prevent_self_review !== env.preventSelfReview)
        await this.write('PUT', path, body, `repo ${r.name}: environment ${env.name} reviewers`);
    }
    const policies = have
      ? (await this.gh.request<{ branch_policies: Array<{ name: string }> }>('GET', `${path}/deployment-branch-policies`))
          .branch_policies
      : [];
    for (const b of env.branches)
      if (!policies.some((p) => p.name === b))
        await this.write(
          'POST',
          `${path}/deployment-branch-policies`,
          { name: b, type: 'branch' },
          `repo ${r.name}: environment ${env.name} only from ${b}`,
        );
  }

  private async labels(r: Repo, exists: boolean) {
    const path = `/repos/${this.org}/${r.name}/labels`;
    const have = exists ? await listAll<{ name: string; color: string; description: string | null }>(this.gh, path) : [];
    for (const l of labels(this.c)) {
      const cur = have.find((h) => h.name.toLowerCase() === l.name.toLowerCase());
      if (!cur) await this.write('POST', path, l, `repo ${r.name}: label ${l.name}`);
      else if (cur.color !== l.color || (cur.description ?? '') !== l.description)
        await this.write(
          'PATCH',
          `${path}/${encodeURIComponent(cur.name)}`,
          { new_name: l.name, color: l.color, description: l.description },
          `repo ${r.name}: label ${l.name}`,
        );
    }
  }

  /** Latest org-config commit on the default branch that touched gate/, or undefined. */
  private async findGateSha(): Promise<string | undefined> {
    const commits = await getOrUndefined<Array<{ sha: string }>>(
      this.gh,
      `/repos/${this.org}/org-config/commits?path=gate&per_page=1`,
    );
    return commits?.[0]?.sha;
  }

  /**
   * Seeds the standard files. A repository created in this run gets them in one commit on its default
   * branch (before rulesets apply). Later drift goes into a pull request from `org-config/sync`.
   * Commits go through GraphQL createCommitOnBranch, so GitHub signs them and they pass the
   * signed-commits rule.
   */
  /**
   * A repository an earlier run created but stopped before seeding: still only GitHub's first commit and
   * no lathonia.yaml. It is finished like a new one (direct commit, source import).
   */
  private async unseeded(r: Repo): Promise<boolean> {
    if (this.opts.dryRun && this.repoIds.get(r.name) === -1) return false;
    const path = `/repos/${this.org}/${r.name}`;
    const commits = (await getOrUndefined<Array<{ sha: string }>>(this.gh, `${path}/commits?per_page=2`)) ?? [];
    if (commits.length > 1) return false;
    return !(await getOrUndefined(this.gh, `${path}/contents/lathonia.yaml`));
  }

  private async seed(r: Repo) {
    const path = `/repos/${this.org}/${r.name}`;
    if (!this.created.has(r.name) && (await this.unseeded(r))) {
      this.log(`repo ${r.name}: created earlier but never filled; filling it now`);
      this.created.add(r.name);
    }
    const created = this.created.has(r.name);
    const source = created ? this.opts.sources?.[r.name] : undefined;
    let sourceSha: string | undefined;
    if (source?.length) sourceSha = await this.commitFiles(r, source, `Lathonia: import ${r.name}`, true);
    if (r.name === 'org-config') {
      if (sourceSha && source!.some((f) => f.path.startsWith('gate/'))) this.gateSha = sourceSha;
      else if (!created) this.gateSha = (await this.findGateSha()) ?? PENDING_GATE_SHA;
      if (this.gateSha === PENDING_GATE_SHA)
        this.report.warnings.push(
          'The gate action is not in org-config yet, so workflows that use it carry a placeholder pin. Run setup again once org-config holds gate/.',
        );
    }
    const files = seedFiles(this.c, r, { gateSha: this.gateSha });
    const changed: SeedFile[] = [];
    if (created) changed.push(...files);
    else {
      for (const f of files) {
        const cur = await getOrUndefined<{ content: string; encoding: string }>(this.gh, `${path}/contents/${f.path}`);
        const text = cur ? Buffer.from(cur.content, 'base64').toString('utf8') : undefined;
        if (text === undefined || (f.managed && text !== f.content)) changed.push(f);
      }
    }
    if (changed.length === 0) return;
    // An open sync pull request that already holds exactly these files needs nothing new.
    if (!created && (await this.syncBranchHolds(r, changed))) return;
    await this.commitFiles(
      r,
      changed,
      created ? 'Lathonia: standard repository files' : 'Lathonia: sync standard repository files',
      created,
    );
  }

  private async syncBranchHolds(r: Repo, files: SeedFile[]): Promise<boolean> {
    const path = `/repos/${this.org}/${r.name}`;
    for (const f of files) {
      const cur = await getOrUndefined<{ content: string }>(this.gh, `${path}/contents/${f.path}?ref=org-config/sync`);
      if (!cur || Buffer.from(cur.content, 'base64').toString('utf8') !== f.content) return false;
    }
    return true;
  }

  /** Commits files on the default branch (new repositories) or on `org-config/sync` with a pull request. */
  private async commitFiles(r: Repo, files: SeedFile[], message: string, direct: boolean): Promise<string | undefined> {
    const path = `/repos/${this.org}/${r.name}`;
    const list = files.length > 8 ? `${files.length} files` : files.map((f) => f.path).join(', ');
    if (this.opts.dryRun) {
      this.report.ops.push({
        method: 'COMMIT',
        path,
        what: `repo ${r.name}: ${direct ? 'commit' : 'sync pull request'}: ${list}`,
      });
      this.log(`[dry-run] repo ${r.name}: ${direct ? 'commit' : 'pull request'} with ${list}`);
      return undefined;
    }
    const repo = await this.gh.request<{ default_branch: string }>('GET', path);
    const base = repo.default_branch;
    const head = await this.gh.request<{ object: { sha: string } }>('GET', `${path}/git/ref/heads/${base}`);
    const branch = direct ? base : 'org-config/sync';
    let expected = head.object.sha;
    if (!direct) {
      const existing = await getOrUndefined(this.gh, `${path}/git/ref/heads/${branch}`);
      if (existing)
        await this.write(
          'PATCH',
          `${path}/git/refs/heads/${branch}`,
          { sha: expected, force: true },
          `repo ${r.name}: reset ${branch}`,
        );
      else
        await this.write(
          'POST',
          `${path}/git/refs`,
          { ref: `refs/heads/${branch}`, sha: expected },
          `repo ${r.name}: branch ${branch}`,
        );
    }
    this.report.ops.push({ method: 'GRAPHQL', path, what: `repo ${r.name}: commit ${list}` });
    this.log(`repo ${r.name}: commit ${list}`);
    const out = await this.gh.graphql<{ createCommitOnBranch: { commit: { oid: string } } }>(
      `mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }`,
      {
        input: {
          branch: { repositoryNameWithOwner: `${this.org}/${r.name}`, branchName: branch },
          expectedHeadOid: expected,
          message: { headline: message },
          fileChanges: {
            additions: files.map((f) => ({ path: f.path, contents: Buffer.from(f.content, 'utf8').toString('base64') })),
          },
        },
      },
    );
    expected = out.createCommitOnBranch.commit.oid;
    if (direct) return expected;
    const open = await this.gh.request<unknown[]>('GET', `${path}/pulls?head=${this.org}:${branch}&state=open`);
    if (open.length === 0)
      await this.write(
        'POST',
        `${path}/pulls`,
        {
          title: 'Sync standard Lathonia repository files',
          head: branch,
          base,
          body: `org-config found these files missing or changed:\n\n${files.map((f) => `- \`${f.path}\``).join('\n')}`,
        },
        `repo ${r.name}: pull request with ${list}`,
      );
    return expected;
  }

  async securityConfiguration() {
    // On public repositories secret scanning, push protection and CodeQL are free; private ones need the add-ons.
    const paid = supports(this.c, 'addon:secret-protection');
    const publicRepos = this.c.repos.filter(isPublic);
    if (!paid && publicRepos.length === 0) {
      this.gated('addon:secret-protection', 'security configuration (secret scanning on private repos)');
      return;
    }
    if (!paid && publicRepos.length < this.c.repos.length)
      this.skipOnce('Secret scanning and CodeQL on the private repositories', 'addon:secret-protection');
    const sc = this.c.org.securityConfiguration;
    const base = `/orgs/${this.org}/code-security/configurations`;
    const list = await this.gh.request<Array<{ id: number; name: string } & Record<string, unknown>>>(
      'GET',
      `${base}?target_type=all`,
    );
    const settings = { ...sc.settings };
    if (!paid) {
      // Validity checks and non-provider patterns belong to the paid Secret Protection product.
      delete settings.secret_scanning_validity_checks;
      delete settings.secret_scanning_non_provider_patterns;
      this.skipOnce('Secret scanning validity checks and non-provider patterns', 'addon:secret-protection');
    }
    if (paid && !supports(this.c, 'addon:code-security')) {
      delete settings.code_scanning_default_setup;
      this.report.skipped.push('CodeQL default setup on private repos (needs addon:code-security)');
    }
    let cfg = list.find((x) => x.name === sc.name);
    const body = { name: sc.name, description: sc.description, ...settings };
    if (!cfg) {
      cfg = (await this.write<{ id: number; name: string }>(
        'POST',
        base,
        body,
        `security configuration "${sc.name}": create`,
      )) ?? { id: -1, name: sc.name };
    } else if (differs(body, cfg))
      await this.write('PATCH', `${base}/${cfg.id}`, body, `security configuration "${sc.name}": update`);
    const repos =
      this.opts.dryRun || cfg.id < 0
        ? []
        : await listAll<{ repository: { name: string } }>(this.gh, `${base}/${cfg.id}/repositories`);
    const target = paid ? this.c.repos : publicRepos;
    const scope = paid ? 'all' : 'public';
    const missing = target.filter((r) => !repos.some((x) => x.repository.name === r.name));
    if (missing.length > 0)
      await this.write(
        'POST',
        `${base}/${cfg.id}/attach`,
        { scope },
        `security configuration: attach to ${scope} repositories (${missing.length} not attached)`,
      );
    const defaults =
      this.opts.dryRun || cfg.id < 0
        ? []
        : await this.gh.request<Array<{ configuration: { id: number }; default_for_new_repos: string }>>(
            'GET',
            `${base}/defaults`,
          );
    if (!defaults.some((d) => d.configuration.id === cfg!.id && d.default_for_new_repos === scope))
      await this.write(
        'PUT',
        `${base}/${cfg.id}/defaults`,
        { default_for_new_repos: scope },
        'security configuration: default for new repositories',
      );
  }

  private rulesetBody(rs: RulesetSpec) {
    const resolve = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(resolve);
      if (v && typeof v === 'object') {
        if ('repoId' in v && Object.keys(v).length === 1) return this.repoIds.get((v as { repoId: string }).repoId) ?? -1;
        return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolve(x)]));
      }
      return v;
    };
    return {
      name: rs.name,
      target: rs.target,
      enforcement: rs.enforcement,
      bypass_actors: rs.bypass.map((b) =>
        'team' in b
          ? { actor_id: this.teamIds.get(b.team) ?? -1, actor_type: 'Team', bypass_mode: b.mode }
          : { actor_id: ROLE_ID[b.role], actor_type: 'RepositoryRole', bypass_mode: b.mode },
      ),
      conditions: resolve(rs.conditions),
      rules: resolve(rs.rules),
    };
  }

  /** An organization ruleset, or with `repo` a ruleset on that one repository. */
  async ruleset(rs: RulesetSpec, repo?: Repo) {
    const base = repo ? `/repos/${this.org}/${repo.name}/rulesets` : `/orgs/${this.org}/rulesets`;
    const what = repo ? `repo ${repo.name}: ruleset ${rs.name}` : `ruleset ${rs.name}`;
    const list =
      repo && this.opts.dryRun && this.repoIds.get(repo.name) === -1
        ? []
        : await listAll<{ id: number; name: string }>(this.gh, repo ? `${base}?includes_parents=false` : base);
    const body = this.rulesetBody(rs);
    const cur = list.find((x) => x.name === rs.name);
    if (!cur) {
      await this.write('POST', base, body, `${what}: create`);
      return;
    }
    const full = await this.gh.request<Record<string, unknown>>('GET', `${base}/${cur.id}`);
    if (differs(body, full)) await this.write('PUT', `${base}/${cur.id}`, body, `${what}: update`);
  }

  private manualSteps() {
    const m = this.report.manual;
    if (!supports(this.c, 'enterprise')) {
      m.push(
        'SAML single sign-on and audit log streaming need GitHub Enterprise Cloud. Until then, export the audit log monthly from Organization settings > Logs > Audit log and keep it in the archive.',
      );
      if (this.c.repos.some((r) => r.environments.length > 0 && !isPublic(r)))
        m.push(
          'Environment required reviewers on private repositories need GitHub Enterprise Cloud. Until then the Lathonia gate and the payout workflow enforce the two approvals.',
        );
    }
    m.push(
      'Discussions categories cannot be created through the API: add them in each repository with discussions on (see config/discussions.yaml).',
    );
    m.push(
      'Project views (board, table, roadmap) cannot be created through the API: add the views listed in config/projects.yaml.',
    );
    m.push(
      'A wiki only accepts git pushes after its first page exists: open the Wiki tab once, save the default Home page, then run ./setup.sh --wiki.',
    );
    m.push('Add a second organization owner as break-glass access, with a hardware security key.');
  }
}
