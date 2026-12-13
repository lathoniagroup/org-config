import { join } from 'node:path';
import { loadConfig, type Config } from '../src/config.js';
import type { PullRequestFacts } from '../src/gate/evaluate.js';

export const configDir = join(import.meta.dirname, '..', 'config');
export const load = (): Config => structuredClone(loadConfig(configDir));

/** The checked-in config with a few extra people, so review rules can be exercised. */
export function staffed(): Config {
  const c = load();
  const add = (slug: string, ...logins: string[]) => {
    const t = c.teams.find((x) => x.slug === slug);
    if (!t) throw new Error(slug);
    t.members.push(...logins);
  };
  add('accounting', 'ana-acc');
  add('operations', 'omar-ops');
  add('security', 'sec-sara');
  add('independent-assurance', 'ivo-indep', 'rob-also-indep');
  add('robotics-maintainers', 'rob-lead');
  add('robotics-contributors', 'rob-also-indep', 'hans-de');
  add('energy-maintainers', 'ena');
  add('botanics-maintainers', 'bota');
  add('assurance-maintainers', 'asa');
  add('governance', 'gov-gina');
  add('capital-maintainers', 'cap-carl');
  add('systems-maintainers', 'sys-sam');
  add('infrastructure-maintainers', 'inf-ina');
  return c;
}

export function pr(over: Partial<PullRequestFacts> = {}): PullRequestFacts {
  return {
    repo: 'robotics',
    number: 1482,
    author: 'hans-de',
    headSha: 'head',
    labels: [],
    files: [],
    reviews: [],
    checkRuns: [],
    ...over,
  };
}

export const approve = (user: string, commitId = 'head', at = '2026-12-12T10:00:00Z') => ({
  user,
  state: 'APPROVED',
  commitId,
  submittedAt: at,
});

export const passed = (...names: string[]) =>
  names.map((name, i) => ({
    id: 100 + i,
    name,
    status: 'completed',
    conclusion: 'success',
    app: 'github-actions',
  }));
