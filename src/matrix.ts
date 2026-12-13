import { minimatch } from 'minimatch';
import type { CheckDef, Config } from './config.js';

export interface ResolvedCheck {
  id: string;
  def: CheckDef;
  /** Project type (or `sector:<id>`) that put the check on the list; the most specific one wins. */
  from: string;
  /** 0 = the requested type itself; higher = more general. Sector checks come last. */
  specificity: number;
  /** For per-sector reviews, the sector whose maintainers must approve. */
  sector?: string;
}

/**
 * Resolves project types to their checks, most specific first. Inheritance is breadth-first, so a check
 * a type lists itself always beats the same check from a parent.
 */
export function resolveTypes(c: Config, types: string[]): ResolvedCheck[] {
  const out = new Map<string, ResolvedCheck>();
  const seenType = new Map<string, number>();
  let level = types.map((t) => ({ type: t, depth: 0 }));
  while (level.length > 0) {
    const next: typeof level = [];
    for (const { type, depth } of level) {
      if (seenType.has(type)) continue;
      const def = c.matrix.types[type];
      if (!def) throw new Error(`Unknown project type ${type}`);
      seenType.set(type, depth);
      for (const id of def.checks) {
        if (out.has(id)) continue;
        const check = c.matrix.checks[id];
        if (!check) throw new Error(`Unknown check ${id} in type ${type}`);
        out.set(id, { id, def: check, from: type, specificity: depth });
      }
      for (const p of def.extends) next.push({ type: p, depth: depth + 1 });
    }
    level = next;
  }
  return [...out.values()].sort((a, b) => a.specificity - b.specificity);
}

/** Adds the checks each affected sector requires, after the type checks. */
export function withSectorChecks(c: Config, checks: ResolvedCheck[], sectors: string[]): ResolvedCheck[] {
  const out = [...checks];
  const have = new Set(out.map((x) => x.id));
  const last = Math.max(0, ...out.map((x) => x.specificity)) + 1;
  for (const sector of sectors) {
    for (const id of c.matrix.sectorChecks[sector] ?? []) {
      if (id === 'review.affected-maintainers') {
        const team = c.sectors.find((s) => s.id === sector)?.maintainersTeam;
        if (!team) continue;
        const key = `review.affected-maintainers:${sector}`;
        out.push({
          id: key,
          def: {
            kind: 'review',
            teams: [team],
            min: 1,
            fallback: 'founders',
            independent: false,
            title: `Approval from affected sector ${sector}`,
          },
          from: `sector:${sector}`,
          specificity: last,
          sector,
        });
        have.add(key);
        continue;
      }
      if (have.has(id)) continue;
      const def = c.matrix.checks[id];
      if (!def) throw new Error(`Unknown check ${id} for sector ${sector}`);
      out.push({ id, def, from: `sector:${sector}`, specificity: last, sector });
      have.add(id);
    }
  }
  return out;
}

/**
 * Project types for a pull request. The base type is `documentation` when every changed file is a
 * documentation path, otherwise the repository's default type. `type:*` labels can only add types, never
 * replace the base, so a label cannot be used to skip checks.
 */
export function projectTypes(c: Config, repo: string, labels: string[], files: string[]): string[] {
  const r = c.repos.find((x) => x.name === repo);
  if (!r) throw new Error(`Unknown repository ${repo}`);
  const docsOnly = files.length > 0 && files.every((f) => c.matrix.docsPaths.some((p) => minimatch(f, p, { dot: true })));
  const base = docsOnly ? 'documentation' : r.type;
  const fromLabels = labels
    .filter((l) => l.startsWith('type:'))
    .map((l) => l.slice(5))
    .filter((t) => c.matrix.types[t]);
  const all = [...new Set([base, ...fromLabels])];
  // documentation is only kept when nothing stronger applies.
  return (all.length > 1 ? all.filter((t) => t !== 'documentation') : all).sort();
}

/** Checks added because sensitive paths changed (workflows, CODEOWNERS, lockfiles ...). */
export function pathChecks(c: Config, files: string[]): ResolvedCheck[] {
  const out: ResolvedCheck[] = [];
  for (const rule of c.matrix.pathChecks) {
    if (!files.some((f) => rule.paths.some((p) => minimatch(f, p, { dot: true })))) continue;
    for (const id of rule.checks) {
      const def = c.matrix.checks[id];
      if (!def) throw new Error(`Unknown check ${id} in pathChecks`);
      if (!out.some((x) => x.id === id)) out.push({ id, def, from: `paths:${rule.paths.join(',')}`, specificity: 0 });
    }
  }
  return out;
}
