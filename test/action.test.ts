import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/gate/action.js';
import { load, staffed } from './helpers.js';

const ORG = load().org.org;

interface Call {
  method: string;
  path: string;
  body?: unknown;
}

function fakeApi(routes: Record<string, unknown>) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (url: string, init: { method: string; body?: string }) => {
    const path = url.replace('https://api.github.com', '').replace(/[?&]per_page=100&page=\d+/, '');
    calls.push({ method: init.method, path, body: init.body ? JSON.parse(init.body) : undefined });
    const key = `${init.method} ${path}`;
    const found = key in routes ? routes[key] : init.method === 'GET' ? undefined : {};
    if (found === undefined) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify(found), { status: 200 });
  });
  return calls;
}

function env(event: unknown, mode: string, sha = 'merge') {
  const dir = mkdtempSync(join(tmpdir(), 'gate-'));
  writeFileSync(join(dir, 'event.json'), JSON.stringify(event));
  writeFileSync(join(dir, 'out'), '');
  writeFileSync(join(dir, 'summary'), '');
  return {
    dir,
    env: {
      INPUT_TOKEN: 't',
      INPUT_MODE: mode,
      GITHUB_REPOSITORY: `${ORG}/contracts`,
      GITHUB_EVENT_PATH: join(dir, 'event.json'),
      GITHUB_OUTPUT: join(dir, 'out'),
      GITHUB_STEP_SUMMARY: join(dir, 'summary'),
      GITHUB_SHA: sha,
    },
  };
}

const pull = {
  number: 7,
  user: { login: 'cap-carl' },
  head: { sha: 'head' },
  labels: [],
  merged_at: '2026-12-12T10:00:00Z',
  merge_commit_sha: 'merge',
};
const okRuns = [
  'lathonia/dependency-review',
  'lathonia/lint',
  'lathonia/test',
  'lathonia/build',
  'lathonia/contract-tests',
  'lathonia/contract-analysis',
].map((name, i) => ({
  id: i + 1,
  name,
  status: 'completed',
  conclusion: 'success',
  app: { slug: 'github-actions' },
}));
const base = `/repos/${ORG}/contracts`;
const review = (login: string) => ({
  user: { login },
  state: 'APPROVED',
  commit_id: 'head',
  submitted_at: '2026-12-12T09:00:00Z',
});

async function withEnv(e: Record<string, string>, fn: () => Promise<number>) {
  const saved = { ...process.env };
  Object.assign(process.env, e);
  try {
    return await fn();
  } finally {
    process.env = saved;
  }
}

describe('gate action', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('verify-payout fails when only one person approved for accounting and operations', async () => {
    const c = staffed();
    c.teams.find((t) => t.slug === 'accounting')!.members.push('both-hats');
    c.teams.find((t) => t.slug === 'operations')!.members.push('both-hats');
    fakeApi({
      [`GET ${base}/commits/merge/pulls`]: [pull],
      [`GET ${base}/pulls/7/files`]: [{ filename: 'payouts/P-1-2.yaml' }],
      [`GET ${base}/pulls/7/reviews`]: [review('both-hats'), review('cap-carl'), review('sec-sara')],
      [`GET ${base}/commits/head/check-runs`]: { check_runs: okRuns },
    });
    const { env: e } = env({ after: 'merge' }, 'verify-payout');
    expect(await withEnv(e, () => main(c, process.env))).toBe(1);
  });

  it('verify-payout passes with two different approvers and outputs the payout files', async () => {
    const c = staffed();
    fakeApi({
      [`GET ${base}/commits/merge/pulls`]: [pull],
      [`GET ${base}/pulls/7/files`]: [
        { filename: 'payouts/P-1-2.yaml' },
        { filename: 'evidence/milestones/P-1-2/inspection.pdf' },
      ],
      [`GET ${base}/pulls/7/reviews`]: [
        review('ana-acc'),
        review('omar-ops'),
        review('sec-sara'),
        review('gov-gina'),
        review('ivo-indep'),
        review('saricital'),
      ],
      [`GET ${base}/commits/head/check-runs`]: { check_runs: okRuns },
    });
    const { dir, env: e } = env({ after: 'merge' }, 'verify-payout');
    const code = await withEnv(e, () => main(c, process.env));
    const summary = readFileSync(join(dir, 'summary'), 'utf8');
    expect(code, summary).toBe(0);
    expect(readFileSync(join(dir, 'out'), 'utf8')).toContain('payouts/P-1-2.yaml');
  });

  it('verify-payout refuses a push that is not a merged pull request', async () => {
    fakeApi({ [`GET ${base}/commits/merge/pulls`]: [] });
    const { env: e } = env({ after: 'merge' }, 'verify-payout');
    expect(await withEnv(e, () => main(staffed(), process.env))).toBe(1);
  });

  it('pull-request mode labels affected sectors, comments once and blocks while approvals are missing', async () => {
    const c = staffed();
    const calls = fakeApi({
      [`GET ${base}/pulls/7`]: { ...pull, merged_at: null, labels: [{ name: 'affected:robotics' }] },
      [`GET ${base}/pulls/7/files`]: [{ filename: 'contracts/Escrow.sol' }],
      [`GET ${base}/pulls/7/reviews`]: [],
      [`GET ${base}/commits/head/check-runs`]: { check_runs: okRuns },
      [`GET ${base}/issues/7/comments`]: [],
    });
    const { env: e } = env({ pull_request: { number: 7 } }, 'pull-request');
    expect(await withEnv(e, () => main(c, process.env))).toBe(1);
    expect(calls.some((x) => x.method === 'DELETE' && x.path.endsWith('/labels/affected%3Arobotics'))).toBe(true);
    expect(calls.filter((x) => x.method === 'POST' && x.path.endsWith('/comments'))).toHaveLength(1);
  });

  it('refuses to run for another organization', async () => {
    fakeApi({});
    const { env: e } = env({}, 'pull-request');
    await expect(withEnv({ ...e, GITHUB_REPOSITORY: 'Other/contracts' }, () => main(staffed(), process.env))).rejects.toThrow(
      `belongs to ${ORG}`,
    );
  });
});
