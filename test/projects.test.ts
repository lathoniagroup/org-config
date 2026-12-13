import { describe, expect, it } from 'vitest';
import type { GitHub } from '../src/github/client.js';
import { applyProjects, projectSpecs } from '../src/projects.js';
import { wikiPages } from '../src/wiki.js';
import { configDir, load } from './helpers.js';

describe('projects and wiki', () => {
  const c = load();

  it('plans the four company projects and one per sector, all private', async () => {
    const specs = projectSpecs(c, configDir);
    expect(specs.map((s) => s.title)).toContain('Capital Pipeline');
    expect(specs).toHaveLength(4 + c.sectors.length);
    const calls: string[] = [];
    const gh: GitHub = {
      request: async () => ({}) as never,
      graphql: async (q: string) => {
        calls.push(q);
        return { organization: { id: 'O_1', projectsV2: { nodes: [] } } } as never;
      },
    };
    const lines: string[] = [];
    const manual = await applyProjects(gh, c, specs, { dryRun: true, log: (l) => lines.push(l) });
    expect(calls).toHaveLength(1);
    expect(lines.filter((l) => l.endsWith(': create'))).toHaveLength(specs.length);
    expect(lines.some((l) => l.includes('description, private'))).toBe(true);
    expect(lines).toContain('[dry-run] project "Capital Pipeline": team accounting as write');
    expect(manual.filter((m) => m.includes('add views'))).toHaveLength(specs.length);
  });

  it('writes the constitution handbook and a page for each sector repository with a wiki', () => {
    const pages = wikiPages(c);
    expect(pages.get('constitution')?.map((p) => p.path)).toContain('Approval-matrix.md');
    expect(pages.get('energy')?.[0]?.content).toContain('Changes elsewhere that we must check');
    expect(pages.get('constitution')!.find((p) => p.path === 'Enterprise-dependency-graph.md')!.content).toContain('```mermaid');
  });
});
