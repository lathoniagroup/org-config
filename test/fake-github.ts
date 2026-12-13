import { HttpError, type GitHub } from '../src/github/client.js';

type Obj = Record<string, unknown>;

interface FakeRepo {
  id: number;
  name: string;
  node_id: string;
  private: boolean;
  default_branch: string;
  settings: Obj;
  topics: string[];
  properties: Map<string, unknown>;
  access: string;
  teams: Map<string, string>;
  envs: Map<string, { body: Obj; policies: string[] }>;
  labels: Array<{ name: string; color: string; description: string }>;
  branches: Map<string, { sha: string; files: Map<string, string>; touched: Map<string, string> }>;
  pulls: Array<{ number: number; head: string; base: string; state: string; title: string }>;
  rulesets: Array<Obj & { id: number; name: string }>;
}

/** An in-memory GitHub that understands the calls the reconciler makes. Counts every write. */
export class FakeGitHub implements GitHub {
  writes: string[] = [];
  private nextId = 1000;
  private shaSeq = 1;
  org: Obj;
  propSchema: Obj[] = [];
  actions: Record<string, Obj> = {
    permissions: { enabled_repositories: 'all', allowed_actions: 'all', sha_pinning_required: false },
    'permissions/selected-actions': {},
    'permissions/fork-pr-contributor-approval': { approval_policy: 'first_time_contributors' },
    'permissions/workflow': { default_workflow_permissions: 'write', can_approve_pull_request_reviews: true },
    'oidc/customization/sub': { include_claim_keys: ['repo', 'context'] },
  };
  teams = new Map<
    string,
    {
      id: number;
      slug: string;
      node_id: string;
      name: string;
      description: string;
      privacy: string;
      parent: string | null;
      members: Map<string, string>;
    }
  >();
  repos = new Map<string, FakeRepo>();
  secConfigs: Array<Obj & { id: number; name: string }> = [];
  attached = new Set<string>();
  defaultConfig: number | undefined;
  defaultScope = 'all';
  rulesets: Array<Obj & { id: number; name: string }> = [];

  constructor(login: string, plan = 'team') {
    this.org = { login, plan: { name: plan }, two_factor_requirement_enabled: true };
  }

  private id() {
    return this.nextId++;
  }
  private sha() {
    return (this.shaSeq++).toString(16).padStart(40, 'a');
  }
  private fail(status: number, method: string, path: string): never {
    throw new HttpError(status, method, path, `fake ${status}`);
  }
  private repo(name: string, method: string, path: string) {
    return this.repos.get(name) ?? this.fail(404, method, path);
  }
  private team(slug: string, method: string, path: string) {
    return this.teams.get(slug) ?? this.fail(404, method, path);
  }

  async request<T>(method: string, fullPath: string, body?: unknown): Promise<T> {
    if (method !== 'GET') this.writes.push(`${method} ${fullPath}`);
    return structuredClone(this.route(method, fullPath, (body ?? {}) as Obj)) as T;
  }

  private page<X>(items: X[], query: URLSearchParams): X[] {
    const per = Number(query.get('per_page') ?? 30);
    const page = Number(query.get('page') ?? 1);
    return items.slice((page - 1) * per, page * per);
  }

  private route(method: string, fullPath: string, b: Obj): unknown {
    const [path, qs] = fullPath.split('?') as [string, string | undefined];
    const q = new URLSearchParams(qs ?? '');
    const p = path.split('/').filter(Boolean).map(decodeURIComponent);
    const is = (m: string, ...parts: Array<string | null>) =>
      method === m && parts.length === p.length && parts.every((x, i) => x === null || x === p[i]);

    if (is('GET', 'orgs', null)) return this.org;
    if (is('PATCH', 'orgs', null)) return Object.assign(this.org, b);
    if (is('GET', 'orgs', null, 'properties', 'schema')) return this.propSchema;
    if (is('PATCH', 'orgs', null, 'properties', 'schema')) {
      for (const prop of b.properties as Obj[]) {
        this.propSchema = this.propSchema.filter((x) => x.property_name !== prop.property_name);
        this.propSchema.push(prop);
      }
      return this.propSchema;
    }
    if (p[0] === 'orgs' && p[2] === 'actions') {
      const key = p.slice(3).join('/');
      if (!(key in this.actions)) this.fail(404, method, path);
      // Like GitHub: while all actions are allowed there is no allow-list to read.
      if (key === 'permissions/selected-actions' && method === 'GET' && this.actions.permissions!.allowed_actions !== 'selected')
        this.fail(409, method, path);
      if (method === 'GET') return this.actions[key];
      this.actions[key] = b;
      return undefined;
    }
    if (is('POST', 'orgs', null, 'teams')) {
      const slug = String(b.name)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-');
      const parent = [...this.teams.values()].find((t) => t.id === b.parent_team_id)?.slug ?? null;
      const t = {
        id: this.id(),
        slug,
        node_id: `T_${slug}`,
        name: String(b.name),
        description: String(b.description ?? ''),
        privacy: String(b.privacy),
        parent,
        members: new Map(),
      };
      this.teams.set(slug, t);
      return { id: t.id, slug };
    }
    if (p[0] === 'orgs' && p[2] === 'teams' && p.length >= 4) {
      const t = this.team(p[3]!, method, path);
      if (p.length === 4) {
        if (method === 'GET')
          return {
            id: t.id,
            node_id: t.node_id,
            slug: t.slug,
            name: t.name,
            description: t.description,
            privacy: t.privacy,
            parent: t.parent ? { slug: t.parent } : null,
          };
        if (method === 'PATCH') {
          t.name = String(b.name);
          t.description = String(b.description);
          t.privacy = String(b.privacy);
          if ('parent_team_id' in b) t.parent = [...this.teams.values()].find((x) => x.id === b.parent_team_id)?.slug ?? null;
          return {};
        }
      }
      if (is('GET', 'orgs', null, 'teams', null, 'members'))
        return this.page(
          [...t.members].filter(([, r]) => r === q.get('role')).map(([login]) => ({ login })),
          q,
        );
      if (p[4] === 'memberships') {
        if (method === 'PUT') t.members.set(p[5]!.toLowerCase(), String(b.role));
        else t.members.delete(p[5]!.toLowerCase());
        return {};
      }
      if (p[4] === 'repos') {
        const r = this.repo(p[6]!, method, path);
        if (method === 'PUT') {
          // Like GitHub: only these names (or a custom role) are accepted; "read" and "write" are refused.
          if (!['pull', 'triage', 'push', 'maintain', 'admin'].includes(String(b.permission))) this.fail(422, method, path);
          r.teams.set(t.slug, String(b.permission));
        } else r.teams.delete(t.slug);
        return undefined;
      }
    }
    if (is('POST', 'orgs', null, 'repos')) {
      const name = String(b.name);
      const { name: _n, auto_init: _a, visibility: _v, private: priv, ...settings } = b;
      const sha = this.sha();
      const files = new Map([['README.md', `# ${name}\n`]]);
      const r: FakeRepo = {
        id: this.id(),
        name,
        node_id: `R_${name}`,
        private: priv === true,
        default_branch: 'main',
        settings,
        topics: [],
        properties: new Map(),
        access: 'none',
        teams: new Map(),
        envs: new Map(),
        labels: [],
        pulls: [],
        rulesets: [],
        branches: new Map([['main', { sha, files, touched: new Map([['README.md', sha]]) }]]),
      };
      this.repos.set(name, r);
      return { id: r.id };
    }
    if (is('PATCH', 'orgs', null, 'properties', 'values')) {
      for (const n of b.repository_names as string[]) {
        const r = this.repo(n, method, path);
        for (const v of b.properties as Array<{ property_name: string; value: unknown }>)
          r.properties.set(v.property_name, v.value);
      }
      return undefined;
    }
    if (p[0] === 'orgs' && p[2] === 'code-security') {
      if (is('GET', 'orgs', null, 'code-security', 'configurations')) return this.secConfigs;
      if (is('POST', 'orgs', null, 'code-security', 'configurations')) {
        const cfg = { id: this.id(), ...b } as Obj & { id: number; name: string };
        this.secConfigs.push(cfg);
        return cfg;
      }
      if (is('GET', 'orgs', null, 'code-security', 'configurations', 'defaults'))
        return this.defaultConfig
          ? [{ configuration: { id: this.defaultConfig }, default_for_new_repos: this.defaultScope }]
          : [];
      const cfg = this.secConfigs.find((x) => x.id === Number(p[4])) ?? this.fail(404, method, path);
      if (is('PATCH', 'orgs', null, 'code-security', 'configurations', null)) return Object.assign(cfg, b);
      if (p[5] === 'repositories')
        return this.page(
          [...this.attached].map((name) => ({ repository: { name } })),
          q,
        );
      if (p[5] === 'attach') {
        for (const r of this.repos.values()) if (b.scope === 'all' || !r.private) this.attached.add(r.name);
        return {};
      }
      if (p[5] === 'defaults') {
        this.defaultConfig = cfg.id;
        this.defaultScope = String(b.default_for_new_repos);
        return {};
      }
    }
    if (p[0] === 'orgs' && p[2] === 'rulesets') {
      if (is('GET', 'orgs', null, 'rulesets'))
        return this.page(
          this.rulesets.map(({ id, name }) => ({ id, name })),
          q,
        );
      if (is('POST', 'orgs', null, 'rulesets')) {
        this.rulesets.push({ id: this.id(), name: String(b.name), ...structuredClone(b), source: 'Lathonia' });
        return {};
      }
      const rs = this.rulesets.find((x) => x.id === Number(p[3])) ?? this.fail(404, method, path);
      if (method === 'GET') return rs;
      Object.assign(rs, structuredClone(b));
      return rs;
    }
    if (p[0] === 'repos') {
      const r = this.repo(p[2]!, method, path);
      const rest = p.slice(3);
      const sub = rest.join('/');
      if (rest.length === 0) {
        if (method === 'GET')
          return {
            id: r.id,
            node_id: r.node_id,
            name: r.name,
            private: r.private,
            default_branch: r.default_branch,
            ...r.settings,
          };
        if (method === 'PATCH') {
          const { visibility, ...rest } = b;
          if (visibility) r.private = visibility === 'private';
          return Object.assign(r.settings, rest);
        }
      }
      if (sub === 'topics') {
        if (method === 'GET') return { names: r.topics };
        r.topics = b.names as string[];
        return {};
      }
      if (sub === 'properties/values') return [...r.properties].map(([property_name, value]) => ({ property_name, value }));
      if (sub === 'actions/permissions/access') {
        if (method === 'GET') return { access_level: r.access };
        r.access = String(b.access_level);
        return undefined;
      }
      if (sub === 'teams')
        return this.page(
          [...r.teams].map(([slug, permission]) => ({ slug, permission })),
          q,
        );
      if (rest[0] === 'environments') {
        const name = rest[1]!;
        if (rest.length === 2) {
          if (method === 'GET') {
            const e = r.envs.get(name) ?? this.fail(404, method, path);
            return { name, ...e.body };
          }
          const e = r.envs.get(name) ?? { body: {}, policies: [] };
          e.body = { deployment_branch_policy: b.deployment_branch_policy };
          if (Array.isArray(b.reviewers))
            e.body.protection_rules = [
              {
                type: 'required_reviewers',
                prevent_self_review: b.prevent_self_review,
                reviewers: (b.reviewers as Array<{ id: number }>).map((x) => ({ reviewer: { id: x.id } })),
              },
            ];
          r.envs.set(name, e);
          return {};
        }
        const e = r.envs.get(name) ?? this.fail(404, method, path);
        if (method === 'GET') return { branch_policies: e.policies.map((n) => ({ name: n })) };
        e.policies.push(String(b.name));
        return {};
      }
      if (rest[0] === 'rulesets') {
        if (rest.length === 1 && method === 'GET')
          return this.page(
            r.rulesets.map(({ id, name }) => ({ id, name })),
            q,
          );
        if (rest.length === 1 && method === 'POST') {
          r.rulesets.push({ id: this.id(), name: String(b.name), ...structuredClone(b), source: `${this.org.login}/${r.name}` });
          return {};
        }
        const rs = r.rulesets.find((x) => x.id === Number(rest[1])) ?? this.fail(404, method, path);
        if (method === 'GET') return rs;
        Object.assign(rs, structuredClone(b));
        return rs;
      }
      if (rest[0] === 'labels') {
        if (method === 'GET') return this.page(r.labels, q);
        if (method === 'POST') {
          r.labels.push({ name: String(b.name), color: String(b.color), description: String(b.description) });
          return {};
        }
        const l = r.labels.find((x) => x.name === rest[1]) ?? this.fail(404, method, path);
        Object.assign(l, { name: b.new_name, color: b.color, description: b.description });
        return {};
      }
      if (rest[0] === 'contents') {
        const branch = r.branches.get(q.get('ref') ?? r.default_branch) ?? this.fail(404, method, path);
        const file = branch.files.get(rest.slice(1).join('/'));
        if (file === undefined) this.fail(404, method, path);
        return { content: Buffer.from(file).toString('base64'), encoding: 'base64' };
      }
      if (sub === 'commits') {
        const main = r.branches.get(r.default_branch)!;
        const prefix = q.get('path');
        const hits = [...main.touched].filter(([f]) => !prefix || f === prefix || f.startsWith(`${prefix}/`)).map(([, s]) => s);
        const shas = [...new Set(hits)].sort().reverse();
        return shas.slice(0, Number(q.get('per_page') ?? 30)).map((sha) => ({ sha }));
      }
      if (rest[0] === 'git' && rest[1] === 'ref') {
        const br = r.branches.get(rest.slice(3).join('/')) ?? this.fail(404, method, path);
        return { object: { sha: br.sha } };
      }
      if (rest[0] === 'git' && rest[1] === 'refs') {
        if (method === 'POST') {
          const name = String(b.ref).replace('refs/heads/', '');
          const from = [...r.branches.values()].find((x) => x.sha === b.sha) ?? this.fail(422, method, path);
          r.branches.set(name, { sha: from.sha, files: new Map(from.files), touched: new Map(from.touched) });
          return {};
        }
        const name = rest.slice(3).join('/');
        const from = [...r.branches.values()].find((x) => x.sha === b.sha) ?? this.fail(422, method, path);
        r.branches.set(name, { sha: from.sha, files: new Map(from.files), touched: new Map(from.touched) });
        return {};
      }
      if (rest[0] === 'pulls') {
        if (method === 'GET') {
          const head = q.get('head')?.split(':')[1];
          return r.pulls.filter((x) => (!head || x.head === head) && x.state === (q.get('state') ?? 'open'));
        }
        r.pulls.push({
          number: r.pulls.length + 1,
          head: String(b.head),
          base: String(b.base),
          state: 'open',
          title: String(b.title),
        });
        return {};
      }
    }
    return this.fail(404, method, path);
  }

  async graphql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    if (!query.includes('createCommitOnBranch')) throw new Error('fake graphql: unsupported query');
    const input = variables.input as {
      branch: { repositoryNameWithOwner: string; branchName: string };
      expectedHeadOid: string;
      fileChanges: { additions: Array<{ path: string; contents: string }> };
    };
    this.writes.push(`GRAPHQL createCommitOnBranch ${input.branch.repositoryNameWithOwner}@${input.branch.branchName}`);
    const r = this.repos.get(input.branch.repositoryNameWithOwner.split('/')[1]!)!;
    const br = r.branches.get(input.branch.branchName);
    if (!br || br.sha !== input.expectedHeadOid) throw new Error('fake graphql: head moved');
    br.sha = this.sha();
    for (const a of input.fileChanges.additions) {
      br.files.set(a.path, Buffer.from(a.contents, 'base64').toString('utf8'));
      br.touched.set(a.path, br.sha);
    }
    return { createCommitOnBranch: { commit: { oid: br.sha } } } as T;
  }

  file(repo: string, path: string, branch = 'main') {
    return this.repos.get(repo)?.branches.get(branch)?.files.get(path);
  }
}
