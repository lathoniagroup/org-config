import { minimatch } from 'minimatch';
import type { CheckDef, Config, Team } from '../config.js';
import { affected, type AffectedResult } from '../graph.js';
import { pathChecks, projectTypes, resolveTypes, withSectorChecks, type ResolvedCheck } from '../matrix.js';

export const GATE_CHECK_NAME = 'Lathonia gate';

export interface PullRequestFacts {
  repo: string;
  number: number;
  author: string;
  headSha: string;
  labels: string[];
  files: string[];
  reviews: Array<{ user: string; state: string; commitId: string; submittedAt: string }>;
  checkRuns: Array<{ id: number; name: string; status: string; conclusion: string | null; app: string }>;
}

export type ItemStatus = 'pass' | 'fail' | 'pending' | 'info';
export interface GateItem {
  id: string;
  title: string;
  kind: CheckDef['kind'];
  from: string;
  status: ItemStatus;
  detail: string;
}

export interface GateResult {
  ok: boolean;
  types: string[];
  affected: AffectedResult;
  items: GateItem[];
  labels: string[];
}

type ReviewDef = Extract<CheckDef, { kind: 'review' }>;

/** Everyone who holds a team's role: its members and maintainers plus those of its child teams. */
export function roster(teams: Team[], slug: string, seen = new Set<string>()): Set<string> {
  const out = new Set<string>();
  if (seen.has(slug)) return out;
  seen.add(slug);
  const t = teams.find((x) => x.slug === slug);
  if (!t) return out;
  for (const l of [...t.members, ...t.maintainers]) out.add(l.toLowerCase());
  for (const child of t.children) for (const l of roster(teams, child, seen)) out.add(l);
  return out;
}

/** Everyone in any team of a sector (parent, maintainers, contributors). */
function sectorPeople(c: Config, sector: string) {
  const out = new Set<string>();
  for (const t of c.teams.filter((x) => x.sector === sector)) for (const l of roster(c.teams, t.slug)) out.add(l);
  return out;
}

/** Latest review state per reviewer. */
export function latestReviews(reviews: PullRequestFacts['reviews']) {
  const byUser = new Map<string, PullRequestFacts['reviews'][number]>();
  const relevant = reviews.filter((r) => r.state !== 'COMMENTED' && r.state !== 'PENDING');
  for (const r of [...relevant].sort((a, b) => a.submittedAt.localeCompare(b.submittedAt))) byUser.set(r.user.toLowerCase(), r);
  return byUser;
}

interface ReviewNeed {
  check: ResolvedCheck;
  def: ReviewDef;
  eligible: Set<string>;
  usedFallback: boolean;
}

/**
 * Assigns approvers to review checks. Checks that share a `distinct` group must be satisfied by
 * different people (separation of duties); other checks may share approvers.
 */
export function assignApprovers(needs: ReviewNeed[], approvers: Set<string>) {
  const assigned = new Map<string, string[]>();
  const groups = new Map<string, ReviewNeed[]>();
  for (const n of needs) {
    const key = n.def.distinct ?? `__solo:${n.check.id}`;
    groups.set(key, [...(groups.get(key) ?? []), n]);
  }
  for (const [key, group] of groups) {
    if (key.startsWith('__solo:')) {
      const n = group[0]!;
      assigned.set(n.check.id, [...approvers].filter((a) => n.eligible.has(a)).sort());
      continue;
    }
    // Backtracking search for a distinct assignment that satisfies every check in the group.
    const slots = group.flatMap((n) => Array.from({ length: n.def.min }, () => n));
    const pick = new Array<string | undefined>(slots.length);
    const used = new Set<string>();
    const solve = (i: number): boolean => {
      if (i === slots.length) return true;
      for (const a of [...approvers].sort()) {
        if (used.has(a) || !slots[i]!.eligible.has(a)) continue;
        used.add(a);
        pick[i] = a;
        if (solve(i + 1)) return true;
        used.delete(a);
      }
      return false;
    };
    const full = solve(0);
    for (const n of group) {
      const mine = slots.map((s, i) => (s === n ? pick[i] : undefined)).filter(Boolean) as string[];
      assigned.set(n.check.id, full ? mine : []);
    }
  }
  return assigned;
}

export function evaluate(c: Config, pr: PullRequestFacts): GateResult {
  const repo = c.repos.find((r) => r.name === pr.repo);
  if (!repo) throw new Error(`Repository ${pr.repo} is not in the organization config`);
  const author = pr.author.toLowerCase();
  const types = projectTypes(c, pr.repo, pr.labels, pr.files);
  const aff = affected(c, pr.repo, pr.files);
  const typeChecks = resolveTypes(c, types);
  const extra = pathChecks(c, pr.files).filter((p) => !typeChecks.some((t) => t.id === p.id));
  const checks = withSectorChecks(c, [...extra, ...typeChecks], aff.requiredSectors).sort(
    (a, b) => a.specificity - b.specificity,
  );

  const latest = latestReviews(pr.reviews);
  const approvers = new Set(
    [...latest.entries()].filter(([u, r]) => u !== author && r.state === 'APPROVED' && r.commitId === pr.headSha).map(([u]) => u),
  );
  const blockers = new Set([...latest.entries()].filter(([, r]) => r.state === 'CHANGES_REQUESTED').map(([u]) => u));
  const ownPeople = sectorPeople(c, repo.sector);
  const maintainersOf = (sector: string) => c.sectors.find((s) => s.id === sector)?.maintainersTeam ?? 'founders';

  const needs: ReviewNeed[] = [];
  for (const ch of checks) {
    if (ch.def.kind !== 'review') continue;
    const def = ch.def;
    const teamSlugs = def.teams.map((t) => (t === '@sector-maintainers' ? maintainersOf(repo.sector) : t));
    let eligible = new Set<string>();
    for (const t of teamSlugs) for (const l of roster(c.teams, t)) eligible.add(l);
    if (def.independent) eligible = new Set([...eligible].filter((l) => !ownPeople.has(l)));
    eligible.delete(author);
    let usedFallback = false;
    if (eligible.size < def.min && def.fallback) {
      const fb = roster(c.teams, def.fallback);
      fb.delete(author);
      // A fallback stands in only while the team has nobody else who could approve.
      if (fb.size > 0) {
        eligible = fb;
        usedFallback = true;
      }
    }
    needs.push({ check: ch, def: { ...def, teams: teamSlugs }, eligible, usedFallback });
  }
  const assigned = assignApprovers(needs, approvers);

  const items: GateItem[] = checks.map((ch) => {
    const base = { id: ch.id, title: ch.def.title, kind: ch.def.kind, from: ch.from };
    switch (ch.def.kind) {
      case 'ruleset':
        return { ...base, status: 'info', detail: 'Enforced by an organization ruleset.' };
      case 'evidence': {
        const def = ch.def;
        const hit = pr.files.filter((f) => def.paths.some((p) => minimatch(f, p, { dot: true })));
        return hit.length > 0
          ? { ...base, status: 'pass', detail: `Evidence: ${hit.slice(0, 5).join(', ')}` }
          : { ...base, status: 'fail', detail: `Add files under ${def.paths.join(' or ')}.` };
      }
      case 'ci': {
        const name = ch.def.name;
        const runs = pr.checkRuns.filter((r) => r.name === name && r.app === 'github-actions').sort((a, b) => b.id - a.id);
        const run = runs[0];
        if (!run) return { ...base, status: 'pending', detail: `Waiting for check "${name}".` };
        if (run.status !== 'completed') return { ...base, status: 'pending', detail: `"${name}" is ${run.status}.` };
        return run.conclusion === 'success'
          ? { ...base, status: 'pass', detail: `"${name}" succeeded.` }
          : { ...base, status: 'fail', detail: `"${name}" ended ${run.conclusion ?? 'without result'}.` };
      }
      case 'review': {
        const need = needs.find((n) => n.check.id === ch.id)!;
        const who = assigned.get(ch.id) ?? [];
        const teams = need.usedFallback ? [ch.def.fallback!] : need.def.teams;
        const blocking = [...blockers].filter((b) => need.eligible.has(b));
        if (blocking.length > 0) return { ...base, status: 'fail', detail: `Changes requested by ${blocking.join(', ')}.` };
        if (need.eligible.size < need.def.min)
          return {
            ...base,
            status: 'fail',
            detail: `Only ${need.eligible.size} eligible reviewer(s) in ${teams.join(', ')} besides the author; ${need.def.min} needed. Add people to the team in org-config.`,
          };
        const note = need.usedFallback ? ` (${ch.def.fallback} stand in while the team is empty)` : '';
        return who.length >= need.def.min
          ? { ...base, status: 'pass', detail: `Approved by ${who.join(', ')}${note}.` }
          : {
              ...base,
              status: 'pending',
              detail: `Needs ${need.def.min} approval(s) from ${teams.join(', ')}${need.def.distinct ? ', each by a different person' : ''}${note}.`,
            };
      }
    }
  });

  const labels = [...types.map((t) => `type:${t}`), ...aff.requiredSectors.map((s) => `affected:${s}`)];
  const ok = items.every((i) => i.status === 'pass' || i.status === 'info');
  return { ok, types, affected: aff, items, labels };
}

const ICON: Record<ItemStatus, string> = { pass: '✅', fail: '❌', pending: '⏳', info: 'ℹ️' };

export function renderSummary(r: GateResult): string {
  const lines = [
    `## ${GATE_CHECK_NAME}: ${r.ok ? 'ready to merge' : 'blocked'}`,
    '',
    `**Project types:** ${r.types.join(', ')}`,
    `**Changed systems:** ${r.affected.changedNodes.join(', ') || 'none'}`,
    `**Sectors that must check this:** ${r.affected.requiredSectors.join(', ') || 'only the owning sector'}`,
  ];
  if (r.affected.advisorySectors.length > 0) lines.push(`**Sectors notified:** ${r.affected.advisorySectors.join(', ')}`);
  lines.push('', '| | Check | Required by | Detail |', '|---|---|---|---|');
  for (const i of r.items) lines.push(`| ${ICON[i.status]} | ${i.title} | ${i.from} | ${i.detail.replace(/\|/g, '\\|')} |`);
  if (r.affected.impacts.length > 0) {
    lines.push('', '<details><summary>Dependency graph impacts</summary>', '');
    for (const i of r.affected.impacts) lines.push(`- **${i.impact}** ${i.path.join(' → ')} (${i.sector}): ${i.reason}`);
    lines.push('', '</details>');
  }
  return lines.join('\n');
}
