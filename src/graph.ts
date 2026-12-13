import { minimatch } from 'minimatch';
import type { Config, GraphNode } from './config.js';

export interface Impact {
  node: string;
  sector: string;
  impact: 'required' | 'advisory';
  depth: number;
  /** Chain of node ids from a changed node to this one. */
  path: string[];
  reason: string;
}

export interface AffectedResult {
  /** Nodes the changed files map to directly. */
  changedNodes: string[];
  /** Sector that owns the repository the pull request is in. */
  ownSector: string;
  impacts: Impact[];
  /** Sectors other than the owner that must check the change. */
  requiredSectors: string[];
  advisorySectors: string[];
}

const repoNodeId = (repo: string) => `repo:${repo}`;

function nodeMatchesRepo(n: GraphNode, repo: string) {
  if (n.repo) return n.repo === repo;
  return n.repoPattern ? minimatch(repo, n.repoPattern) : false;
}

/** Which graph nodes a set of changed files in one repository touches. */
export function changedNodes(c: Config, repo: string, files: string[]): string[] {
  const hits = new Set<string>();
  for (const n of c.graph.nodes) {
    if (!nodeMatchesRepo(n, repo)) continue;
    if (files.some((f) => n.paths.some((p) => minimatch(f, p, { dot: true })))) hits.add(n.id);
  }
  if (hits.size === 0 && files.length > 0) hits.add(repoNodeId(repo));
  return [...hits].sort();
}

/**
 * Walks the impact edges from the changed nodes. Required impacts propagate up to maxDepth; an advisory
 * impact is recorded but does not propagate further. A node reached both ways keeps the stronger impact.
 */
export function affected(c: Config, repo: string, files: string[]): AffectedResult {
  const repoCfg = c.repos.find((r) => r.name === repo);
  if (!repoCfg) throw new Error(`Unknown repository ${repo}`);
  const sectorOf = new Map(c.graph.nodes.map((n) => [n.id, n.sector]));
  const start = changedNodes(c, repo, files);
  for (const s of start) if (s.startsWith('repo:')) sectorOf.set(s, repoCfg.sector);

  const best = new Map<string, Impact>();
  let frontier = start.map((id) => ({ id, path: [id] }));
  for (let depth = 1; depth <= c.graph.maxDepth && frontier.length > 0; depth++) {
    const next: typeof frontier = [];
    for (const { id, path } of frontier) {
      for (const e of c.graph.edges) {
        if (e.from !== id || path.includes(e.to)) continue;
        const prev = best.get(e.to);
        const candidate: Impact = {
          node: e.to,
          sector: sectorOf.get(e.to)!,
          impact: e.impact,
          depth,
          path: [...path, e.to],
          reason: e.reason,
        };
        const stronger =
          !prev || (prev.impact === 'advisory' && e.impact === 'required') || (prev.impact === e.impact && depth < prev.depth);
        if (stronger) best.set(e.to, candidate);
        if (e.impact === 'required' && (!prev || prev.impact === 'advisory')) next.push({ id: e.to, path: candidate.path });
      }
    }
    frontier = next;
  }
  const impacts = [...best.values()]
    .filter((i) => !start.includes(i.node))
    .sort((a, b) => a.depth - b.depth || a.node.localeCompare(b.node));
  const ownSector = repoCfg.sector;
  const startSectors = new Set(start.map((s) => sectorOf.get(s)!));
  const required = new Set<string>();
  for (const s of startSectors) if (s !== ownSector) required.add(s);
  for (const i of impacts) if (i.impact === 'required' && i.sector !== ownSector) required.add(i.sector);
  const advisory = new Set<string>();
  for (const i of impacts)
    if (i.impact === 'advisory' && i.sector !== ownSector && !required.has(i.sector)) advisory.add(i.sector);
  return {
    changedNodes: start,
    ownSector,
    impacts,
    requiredSectors: [...required].sort(),
    advisorySectors: [...advisory].sort(),
  };
}
