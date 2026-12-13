import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { PHASES, type Config } from './config.js';
import type { GitHub } from './github/client.js';

const Field = z.object({
  name: z.string(),
  type: z.enum(['single_select', 'text', 'number', 'date']),
  options: z.union([z.string(), z.array(z.string())]).optional(),
});
const Project = z.object({
  title: z.string(),
  description: z.string(),
  teams: z.record(z.string(), z.enum(['read', 'write', 'admin'])),
  repos: z.union([z.literal('all'), z.array(z.string())]),
  fields: z.array(Field),
  views: z.array(z.string()),
});
const File = z.object({
  projects: z.array(Project),
  perSector: z.object({
    titleSuffix: z.string(),
    description: z.string(),
    teams: z.record(z.string(), z.enum(['read', 'write', 'admin'])),
    fields: z.array(Field),
    views: z.array(z.string()),
  }),
});
export type ProjectSpec = z.infer<typeof Project> & { fields: Array<{ name: string; type: string; options?: string[] }> };

/** Expands placeholders and the per-sector template into a flat list of projects. */
export function projectSpecs(c: Config, dir: string): ProjectSpec[] {
  const file = File.parse(parse(readFileSync(join(dir, 'projects.yaml'), 'utf8')));
  const lists: Record<string, string[]> = {
    '{sectors}': c.sectors.map((s) => s.name),
    '{types}': Object.keys(c.matrix.types).filter((t) => t !== 'any'),
    '{phases}': [...PHASES],
    '{risks}': ['low', 'medium', 'high', 'critical'],
  };
  const fields = (fs: z.infer<typeof Field>[]) =>
    fs.map((f) => ({ ...f, options: typeof f.options === 'string' ? lists[f.options] : f.options }));
  const out: ProjectSpec[] = file.projects.map((p) => ({ ...p, fields: fields(p.fields) }));
  for (const s of c.sectors) {
    const t = file.perSector;
    out.push({
      title: `${s.name} ${t.titleSuffix}`,
      description: t.description.replace('{sector}', s.name),
      teams: Object.fromEntries(Object.entries(t.teams).map(([k, v]) => [k.replace('{sector}', s.id), v])),
      repos: c.repos.filter((r) => r.sector === s.id).map((r) => r.name),
      fields: fields(t.fields),
      views: t.views,
    });
  }
  for (const p of out)
    for (const f of p.fields)
      if (f.type === 'single_select' && (!f.options || f.options.length === 0))
        throw new Error(`Project ${p.title}: field ${f.name} has no options`);
  return out;
}

const COLORS = ['GRAY', 'BLUE', 'GREEN', 'YELLOW', 'ORANGE', 'RED', 'PINK', 'PURPLE'];

interface ProjectNode {
  id: string;
  title: string;
  fields: { nodes: Array<{ name: string; options?: Array<{ name: string }> }> };
  repositories: { nodes: Array<{ name: string }> };
  teams: { nodes: Array<{ slug: string }> };
}

/** Creates or updates the projects. Returns the manual steps (views) GitHub's API cannot do. */
export async function applyProjects(
  gh: GitHub,
  c: Config,
  specs: ProjectSpec[],
  opts: { dryRun: boolean; log: (line: string) => void },
): Promise<string[]> {
  const org = c.org.org;
  const q = await gh.graphql<{ organization: { id: string; projectsV2: { nodes: ProjectNode[] } } }>(
    `query($org: String!) { organization(login: $org) { id projectsV2(first: 100) { nodes {
      id title
      fields(first: 50) { nodes { ... on ProjectV2FieldCommon { name } ... on ProjectV2SingleSelectField { options { name } } } }
      repositories(first: 100) { nodes { name } }
      teams(first: 50) { nodes { slug } }
    } } } }`,
    { org },
  );
  const orgId = q.organization.id;
  const manual: string[] = [];
  const mutate = async <T>(what: string, query: string, variables: Record<string, unknown>) => {
    opts.log(`${opts.dryRun ? '[dry-run] ' : ''}${what}`);
    return opts.dryRun ? undefined : gh.graphql<T>(query, variables);
  };
  const ids = new Map<string, string>();
  const nodeId = async (kind: 'repository' | 'team', name: string) => {
    const key = `${kind}:${name}`;
    if (!ids.has(key)) {
      const r =
        kind === 'repository'
          ? await gh.request<{ node_id: string }>('GET', `/repos/${org}/${name}`)
          : await gh.request<{ node_id: string }>('GET', `/orgs/${org}/teams/${name}`);
      ids.set(key, r.node_id);
    }
    return ids.get(key)!;
  };

  for (const p of specs) {
    let have = q.organization.projectsV2.nodes.find((n) => n.title === p.title);
    let projectId = have?.id;
    if (!have) {
      const made = await mutate<{ createProjectV2: { projectV2: { id: string } } }>(
        `project "${p.title}": create`,
        `mutation($o: ID!, $t: String!) { createProjectV2(input: { ownerId: $o, title: $t }) { projectV2 { id } } }`,
        { o: orgId, t: p.title },
      );
      projectId = made?.createProjectV2.projectV2.id ?? `dry-run:${p.title}`;
      await mutate(
        `project "${p.title}": description, private`,
        `mutation($p: ID!, $d: String!) { updateProjectV2(input: { projectId: $p, shortDescription: $d, public: false }) { projectV2 { id } } }`,
        { p: projectId, d: p.description },
      );
    }
    const fields = have?.fields.nodes ?? [];
    for (const f of p.fields) {
      const cur = fields.find((x) => x.name === f.name);
      if (cur) {
        const missing = (f.options ?? []).filter((o) => !cur.options?.some((x) => x.name === o));
        if (missing.length > 0)
          manual.push(
            `Project "${p.title}", field ${f.name}: add options ${missing.join(', ')} (the API cannot edit options without replacing them).`,
          );
        continue;
      }
      await mutate(
        `project "${p.title}": field ${f.name}`,
        `mutation($p: ID!, $n: String!, $t: ProjectV2CustomFieldType!, $o: [ProjectV2SingleSelectFieldOptionInput!]) {
          createProjectV2Field(input: { projectId: $p, name: $n, dataType: $t, singleSelectOptions: $o }) { projectV2Field { ... on ProjectV2FieldCommon { id } } } }`,
        {
          p: projectId,
          n: f.name,
          t: f.type.toUpperCase(),
          o:
            f.type === 'single_select'
              ? f.options!.map((name, i) => ({ name, color: COLORS[i % COLORS.length], description: '' }))
              : null,
        },
      );
    }
    const repos = p.repos === 'all' ? c.repos.map((r) => r.name) : p.repos;
    for (const r of repos) {
      if (have?.repositories.nodes.some((x) => x.name === r)) continue;
      await mutate(
        `project "${p.title}": link repo ${r}`,
        `mutation($p: ID!, $r: ID!) { linkProjectV2ToRepository(input: { projectId: $p, repositoryId: $r }) { repository { id } } }`,
        { p: projectId, r: opts.dryRun ? r : await nodeId('repository', r) },
      );
    }
    for (const [team, role] of Object.entries(p.teams)) {
      if (have?.teams.nodes.some((x) => x.slug === team)) continue;
      const teamId = opts.dryRun ? team : await nodeId('team', team);
      await mutate(
        `project "${p.title}": link team ${team}`,
        `mutation($p: ID!, $t: ID!) { linkProjectV2ToTeam(input: { projectId: $p, teamId: $t }) { team { id } } }`,
        { p: projectId, t: teamId },
      );
      await mutate(
        `project "${p.title}": team ${team} as ${role}`,
        `mutation($p: ID!, $c: [ProjectV2Collaborator!]!) { updateProjectV2Collaborators(input: { projectId: $p, collaborators: $c }) { collaborators { totalCount } } }`,
        { p: projectId, c: [{ teamId, role: { read: 'READER', write: 'WRITER', admin: 'ADMIN' }[role] }] },
      );
    }
    if (!have) manual.push(`Project "${p.title}": add views: ${p.views.join('; ')}.`);
    have = undefined;
  }
  return manual;
}
