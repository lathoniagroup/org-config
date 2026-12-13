import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';

export const PLANS = ['free', 'team', 'enterprise'] as const;
export type Plan = (typeof PLANS)[number];
export const PHASES = ['Genesis', 'Foundation', 'Infrastructure', 'Assurance', 'Operational', 'Commercial', 'Expansion'] as const;
export const PERMISSIONS = ['read', 'triage', 'write', 'maintain', 'admin'] as const;
export type Permission = (typeof PERMISSIONS)[number];

const login = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/, 'GitHub login');
const slug = z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'team slug');

const OrgSchema = z.object({
  org: z.string().min(1),
  displayName: z.string(),
  description: z.string(),
  plan: z.enum(PLANS),
  genesisMode: z.boolean().default(true),
  repositoryVisibility: z.enum(['public', 'private']),
  addons: z.object({ secretProtection: z.boolean(), codeSecurity: z.boolean() }),
  settings: z.record(z.string(), z.union([z.string(), z.boolean()])),
  actions: z.object({
    enabled_repositories: z.enum(['all', 'selected', 'none']),
    allowed_actions: z.enum(['all', 'local_only', 'selected']),
    sha_pinning_required: z.boolean(),
    selected: z.object({
      github_owned_allowed: z.boolean(),
      verified_allowed: z.boolean(),
      patterns_allowed: z.array(z.string()),
    }),
    workflowPermissions: z.object({
      default_workflow_permissions: z.enum(['read', 'write']),
      can_approve_pull_request_reviews: z.boolean(),
    }),
    oidcSubjectClaims: z.array(z.string()).min(1),
  }),
  customProperties: z.array(
    z.object({
      name: z.string(),
      value_type: z.enum(['string', 'single_select', 'multi_select', 'true_false']),
      required: z.boolean(),
      default_value: z.string().optional(),
      allowed_values: z.array(z.string()).optional(),
      description: z.string(),
    }),
  ),
  securityConfiguration: z.object({
    name: z.string(),
    description: z.string(),
    settings: z.record(z.string(), z.string()),
  }),
});

const TeamSchema = z.object({
  slug,
  name: z.string(),
  description: z.string().default(''),
  sector: z.string().optional(),
  role: z.enum(['maintainers', 'contributors']).optional(),
  verified: z.boolean().default(false),
  maintainers: z.array(login).default([]),
  members: z.array(login).default([]),
  children: z.array(slug).default([]),
});

const SectorSchema = z.object({
  id: z.string(),
  name: z.string(),
  purpose: z.string(),
  maintainersTeam: slug,
  resources: z.array(z.string()),
  mcp: z.object({ server: z.string(), scopes: z.array(z.string()) }),
  guardrails: z.array(z.string()),
});

const EnvironmentSchema = z.object({
  name: z.string(),
  branches: z.array(z.string()).default(['main']),
  reviewers: z.array(slug).default([]),
  preventSelfReview: z.boolean().default(true),
  waitTimerMinutes: z.number().int().min(0).max(43200).default(0),
});

const RepoOverrides = z.object({
  type: z.string().optional(),
  risk: z.enum(['low', 'medium', 'high', 'critical']).optional(),
  physical: z.boolean().optional(),
  has_wiki: z.boolean().optional(),
  has_discussions: z.boolean().optional(),
  kind: z.string().optional(),
  sector: z.string().optional(),
  phase: z.enum(PHASES).optional(),
});

const ReposFileSchema = z.object({
  defaults: z.record(z.string(), z.union([z.string(), z.boolean()])),
  repos: z.array(
    RepoOverrides.extend({
      name: z.string(),
      description: z.string(),
      sector: z.string(),
      kind: z.string(),
      type: z.string(),
      actionsAccess: z.enum(['none', 'organization']).optional(),
      environments: z.array(EnvironmentSchema).default([]),
      teams: z.record(slug, z.enum(PERMISSIONS)),
    }),
  ),
  sectorRepos: z.object({
    defaults: RepoOverrides,
    repos: z.array(RepoOverrides.extend({ name: z.string(), sector: z.string() })),
  }),
  capabilityRepos: z.object({
    defaults: RepoOverrides,
    repos: z.array(RepoOverrides.extend({ id: z.string(), sector: z.string() })),
  }),
  parcelRepos: z.object({ defaults: RepoOverrides, parcels: z.array(z.string()) }),
});

const NodeSchema = z
  .object({
    id: z.string(),
    sector: z.string(),
    name: z.string(),
    repo: z.string().optional(),
    repoPattern: z.string().optional(),
    paths: z.array(z.string()).default(['**']),
  })
  .refine((n) => Boolean(n.repo) !== Boolean(n.repoPattern), 'node needs repo or repoPattern');

const GraphSchema = z.object({
  maxDepth: z.number().int().min(1).max(10),
  nodes: z.array(NodeSchema),
  edges: z.array(
    z.object({
      from: z.string(),
      to: z.string(),
      impact: z.enum(['required', 'advisory']),
      reason: z.string(),
    }),
  ),
});

const CheckSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ci'), name: z.string(), title: z.string() }),
  z.object({
    kind: z.literal('review'),
    teams: z.array(z.string()).min(1),
    min: z.number().int().min(1),
    fallback: slug.optional(),
    independent: z.boolean().default(false),
    distinct: z.string().optional(),
    title: z.string(),
    note: z.string().optional(),
  }),
  z.object({ kind: z.literal('evidence'), paths: z.array(z.string()).min(1), title: z.string() }),
  z.object({ kind: z.literal('ruleset'), title: z.string() }),
]);
export type CheckDef = z.infer<typeof CheckSchema>;

const MatrixSchema = z.object({
  docsPaths: z.array(z.string()),
  checks: z.record(z.string(), CheckSchema),
  types: z.record(
    z.string(),
    z.object({
      description: z.string(),
      extends: z.array(z.string()).default([]),
      checks: z.array(z.string()),
    }),
  ),
  sectorChecks: z.record(z.string(), z.array(z.string())),
  pathChecks: z.array(z.object({ paths: z.array(z.string()).min(1), checks: z.array(z.string()).min(1) })).default([]),
});

export type OrgConfig = z.infer<typeof OrgSchema>;
export type Team = z.infer<typeof TeamSchema>;
export type Sector = z.infer<typeof SectorSchema>;
export type Environment = z.infer<typeof EnvironmentSchema>;
export type GraphConfig = z.infer<typeof GraphSchema>;
export type GraphNode = GraphConfig['nodes'][number];
export type Matrix = z.infer<typeof MatrixSchema>;

export interface Repo {
  name: string;
  description: string;
  sector: string;
  kind: string;
  type: string;
  risk: 'low' | 'medium' | 'high' | 'critical';
  physical: boolean;
  phase?: (typeof PHASES)[number];
  settings: Record<string, string | boolean>;
  actionsAccess?: 'none' | 'organization';
  environments: Environment[];
  teams: Record<string, Permission>;
  topics: string[];
}

export interface Config {
  org: OrgConfig;
  teams: Team[];
  sectors: Sector[];
  repos: Repo[];
  graph: GraphConfig;
  matrix: Matrix;
}

const read = (dir: string, file: string): unknown => parse(readFileSync(join(dir, file), 'utf8')) as unknown;

/** Repository name for a readiness capability id, e.g. surveillance_4k -> cap-surveillance-4k. */
export const capabilityRepoName = (id: string) => `cap-${id.replace(/_/g, '-')}`;
export const parcelRepoName = (id: string) => `parcel-${id.toLowerCase()}`;

/** Default team permissions for generated repositories (sector, capability and parcel repos). */
function sectorTeams(sector: string, extra: Record<string, Permission> = {}) {
  return {
    founders: 'admin',
    [`${sector}-maintainers`]: 'maintain',
    [`${sector}-contributors`]: 'write',
    security: 'write',
    'independent-assurance': 'triage',
    contributors: 'read',
    ...extra,
  } satisfies Record<string, Permission>;
}

const topicsFor = (r: Pick<Repo, 'sector' | 'kind' | 'type' | 'physical'>) =>
  ['lathonia', `sector-${r.sector}`, `kind-${r.kind}`, `type-${r.type}`, r.physical ? 'physical' : null].filter(
    (t): t is string => t !== null,
  );

export function expandRepos(file: z.infer<typeof ReposFileSchema>): Repo[] {
  const base = file.defaults;
  const make = (r: Omit<Repo, 'settings' | 'topics'>, wiki?: boolean, disc?: boolean): Repo => ({
    ...r,
    settings: {
      ...base,
      ...(wiki !== undefined ? { has_wiki: wiki } : {}),
      ...(disc !== undefined ? { has_discussions: disc } : {}),
    },
    topics: topicsFor(r),
  });
  const out: Repo[] = [];
  for (const r of file.repos) {
    out.push(
      make(
        {
          name: r.name,
          description: r.description,
          sector: r.sector,
          kind: r.kind,
          type: r.type,
          risk: r.risk ?? 'medium',
          physical: r.physical ?? false,
          ...(r.phase ? { phase: r.phase } : {}),
          ...(r.actionsAccess ? { actionsAccess: r.actionsAccess } : {}),
          environments: r.environments,
          teams: r.teams,
        },
        r.has_wiki,
        r.has_discussions,
      ),
    );
  }
  const sd = file.sectorRepos.defaults;
  for (const r of file.sectorRepos.repos) {
    const sector = r.sector;
    out.push(
      make(
        {
          name: r.name,
          description: `Lathonia ${sector[0]!.toUpperCase()}${sector.slice(1)}: sector workspace, open projects and tools.`,
          sector,
          kind: r.kind ?? sd.kind ?? 'sector',
          type: r.type ?? sd.type ?? 'software',
          risk: r.risk ?? sd.risk ?? 'high',
          physical: r.physical ?? sd.physical ?? false,
          environments: [],
          teams: sectorTeams(sector),
        },
        r.has_wiki ?? sd.has_wiki,
        r.has_discussions ?? sd.has_discussions,
      ),
    );
  }
  const cd = file.capabilityRepos.defaults;
  for (const c of file.capabilityRepos.repos) {
    const phase = c.phase ?? cd.phase;
    out.push(
      make({
        name: capabilityRepoName(c.id),
        description: `Capability ${c.id}: evidence and checks that unlock it in the readiness engine.`,
        sector: c.sector,
        kind: c.kind ?? cd.kind ?? 'capability',
        type: c.type ?? cd.type ?? 'capability-unlock',
        risk: c.risk ?? cd.risk ?? 'high',
        physical: c.physical ?? cd.physical ?? false,
        ...(phase ? { phase } : {}),
        environments: [],
        teams: sectorTeams(c.sector),
      }),
    );
  }
  const pd = file.parcelRepos.defaults;
  const parcelSector = pd.sector ?? 'infrastructure';
  for (const p of file.parcelRepos.parcels) {
    out.push(
      make({
        name: parcelRepoName(p),
        description: `Parcel ${p}: its rules, digital twin and proposals (one pull request per proposal).`,
        sector: parcelSector,
        kind: pd.kind ?? 'parcel',
        type: pd.type ?? 'parcel-proposal',
        risk: pd.risk ?? 'high',
        physical: pd.physical ?? true,
        environments: [
          {
            name: `site-${p.toLowerCase()}`,
            branches: ['main'],
            reviewers: ['infrastructure-maintainers', 'independent-assurance'],
            preventSelfReview: true,
            waitTimerMinutes: 0,
          },
        ],
        teams: sectorTeams(parcelSector, { 'capital-maintainers': 'triage', shareholders: 'triage' }),
      }),
    );
  }
  return out;
}

/** Repositories that are private whatever repositoryVisibility says. */
export const ALWAYS_PRIVATE = ['.github-private'];

export const isPublic = (r: Repo) => r.settings.visibility === 'public';

export function loadConfig(dir: string): Config {
  const org = OrgSchema.parse(read(dir, 'org.yaml'));
  const teams = z.object({ teams: z.array(TeamSchema) }).parse(read(dir, 'teams.yaml')).teams;
  const sectors = z.object({ sectors: z.array(SectorSchema) }).parse(read(dir, 'sectors.yaml')).sectors;
  const repos = expandRepos(ReposFileSchema.parse(read(dir, 'repos.yaml')));
  for (const r of repos) r.settings.visibility = ALWAYS_PRIVATE.includes(r.name) ? 'private' : org.repositoryVisibility;
  const graph = GraphSchema.parse(read(dir, 'dependency-graph.yaml'));
  const matrix = MatrixSchema.parse(read(dir, 'check-matrix.yaml'));
  return { org, teams, sectors, repos, graph, matrix };
}

/** GitHub derives a team's slug from its name; the config must use names that produce its slugs. */
export const slugify = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

/** Cross-file consistency checks. Returns human-readable problems; empty means valid. */
export function validateConfig(c: Config): string[] {
  const problems: string[] = [];
  if (c.org.plan === 'free' && (c.org.addons.secretProtection || c.org.addons.codeSecurity))
    problems.push('addons can only be bought on the team or enterprise plan; set them to false on free');
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(c.org.org)) problems.push(`org "${c.org.org}" is not a valid GitHub login`);
  const teamSlugs = new Set(c.teams.map((t) => t.slug));
  const sectorIds = new Set(c.sectors.map((s) => s.id));
  const repoNames = new Set<string>();
  const dup = (kind: string, ids: string[]) => {
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) problems.push(`duplicate ${kind}: ${id}`);
      seen.add(id);
    }
  };
  dup(
    'team',
    c.teams.map((t) => t.slug),
  );
  dup(
    'repository',
    c.repos.map((r) => r.name),
  );
  dup(
    'node',
    c.graph.nodes.map((n) => n.id),
  );

  for (const t of c.teams) {
    if (slugify(t.name) !== t.slug) problems.push(`team ${t.slug}: name "${t.name}" would get slug "${slugify(t.name)}"`);
    for (const child of t.children) if (!teamSlugs.has(child)) problems.push(`team ${t.slug}: unknown child ${child}`);
    if (t.sector && !sectorIds.has(t.sector)) problems.push(`team ${t.slug}: unknown sector`);
  }
  const parents = new Map<string, string>();
  for (const t of c.teams)
    for (const child of t.children) {
      if (parents.has(child)) problems.push(`team ${child} has two parents`);
      parents.set(child, t.slug);
    }
  for (const s of c.sectors)
    if (!teamSlugs.has(s.maintainersTeam)) problems.push(`sector ${s.id}: unknown maintainers team ${s.maintainersTeam}`);
  for (const r of c.repos) {
    repoNames.add(r.name);
    if (!sectorIds.has(r.sector)) problems.push(`repo ${r.name}: unknown sector ${r.sector}`);
    if (!c.matrix.types[r.type]) problems.push(`repo ${r.name}: unknown project type ${r.type}`);
    for (const t of Object.keys(r.teams)) if (!teamSlugs.has(t)) problems.push(`repo ${r.name}: unknown team ${t}`);
    for (const e of r.environments)
      for (const t of e.reviewers) if (!teamSlugs.has(t)) problems.push(`repo ${r.name} env ${e.name}: unknown team ${t}`);
    if (ALWAYS_PRIVATE.includes(r.name) && r.settings.visibility !== 'private')
      problems.push(`repo ${r.name}: must stay private`);
  }
  const nodeIds = new Set(c.graph.nodes.map((n) => n.id));
  for (const n of c.graph.nodes) {
    if (!sectorIds.has(n.sector)) problems.push(`node ${n.id}: unknown sector ${n.sector}`);
    if (n.repo && !repoNames.has(n.repo)) problems.push(`node ${n.id}: unknown repo ${n.repo}`);
  }
  for (const e of c.graph.edges) {
    if (!nodeIds.has(e.from)) problems.push(`edge ${e.from} -> ${e.to}: unknown from`);
    if (!nodeIds.has(e.to)) problems.push(`edge ${e.from} -> ${e.to}: unknown to`);
    if (e.from === e.to) problems.push(`edge ${e.from}: points to itself`);
  }
  for (const [id, check] of Object.entries(c.matrix.checks)) {
    if (check.kind !== 'review') continue;
    for (const t of check.teams) if (!t.startsWith('@') && !teamSlugs.has(t)) problems.push(`check ${id}: unknown team ${t}`);
    if (check.fallback && !teamSlugs.has(check.fallback)) problems.push(`check ${id}: unknown fallback team ${check.fallback}`);
  }
  const knownCheck = (id: string) => Boolean(c.matrix.checks[id]) || id === 'review.affected-maintainers';
  for (const [name, type] of Object.entries(c.matrix.types)) {
    for (const p of type.extends) if (!c.matrix.types[p]) problems.push(`type ${name}: extends unknown ${p}`);
    for (const ch of type.checks) if (!knownCheck(ch)) problems.push(`type ${name}: unknown check ${ch}`);
  }
  for (const rule of c.matrix.pathChecks)
    for (const ch of rule.checks) if (!c.matrix.checks[ch]) problems.push(`pathChecks: unknown check ${ch}`);
  for (const [sector, checks] of Object.entries(c.matrix.sectorChecks)) {
    if (!sectorIds.has(sector)) problems.push(`sectorChecks: unknown sector ${sector}`);
    for (const ch of checks) if (!knownCheck(ch)) problems.push(`sectorChecks ${sector}: ${ch}`);
  }
  // Type inheritance must be acyclic.
  const visiting = new Set<string>();
  const done = new Set<string>();
  const visit = (t: string, path: string[]) => {
    if (done.has(t)) return;
    if (visiting.has(t)) {
      problems.push(`type cycle: ${[...path, t].join(' -> ')}`);
      return;
    }
    visiting.add(t);
    for (const p of c.matrix.types[t]?.extends ?? []) visit(p, [...path, t]);
    visiting.delete(t);
    done.add(t);
  };
  for (const t of Object.keys(c.matrix.types)) visit(t, []);
  if (!c.matrix.types.any) problems.push('check matrix needs the general type "any"');
  if (!c.matrix.types.documentation) problems.push('check matrix needs the type "documentation"');
  // Payout separation of duties: the payout type must need two distinct approvals.
  const payout = c.matrix.types.payout;
  if (payout) {
    const distinct = payout.checks
      .map((id) => c.matrix.checks[id])
      .filter((ch): ch is Extract<CheckDef, { kind: 'review' }> => ch?.kind === 'review')
      .filter((ch) => ch.distinct === 'payout');
    if (distinct.length < 2) problems.push('payout must require two distinct approvals');
  }
  return problems;
}
