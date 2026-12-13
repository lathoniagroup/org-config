/**
 * The Lathonia gate as a GitHub Action (bundled to gate/dist/index.mjs). Two modes:
 *  - pull-request: evaluate the pull request, write the job summary and one sticky comment, keep the
 *    affected:* labels current, and fail while anything required is missing.
 *  - verify-payout: on a push to main, find the merged pull request and pass only if it passed the
 *    whole gate on the merged commit, including two different approvers for accounting and operations.
 *    No bypass counts here: a founder's bypass merge pays nothing.
 */
import { appendFileSync, readFileSync } from 'node:fs';
import type { Config } from '../config.js';
import { evaluate, GATE_CHECK_NAME, renderSummary, type PullRequestFacts } from './evaluate.js';

const MARKER = '<!-- lathonia-gate -->';

function input(name: string): string {
  return process.env[`INPUT_${name.toUpperCase().replace(/ /g, '_')}`]?.trim() ?? '';
}

function setOutput(name: string, value: string) {
  const file = process.env.GITHUB_OUTPUT;
  if (file) appendFileSync(file, `${name}<<__LATHONIA__\n${value}\n__LATHONIA__\n`);
}

function summary(text: string) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) appendFileSync(file, `${text}\n`);
  else console.log(text);
}

export class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Labels and the comment are a convenience. A pull request from a fork gets a read-only token, so
 * those writes are refused; the verdict (the check passing or failing) still stands.
 */
async function bestEffort(what: string, fn: () => Promise<void>) {
  try {
    await fn();
  } catch (e) {
    if (e instanceof HttpStatusError && (e.status === 403 || e.status === 404)) {
      summary(`_${what} skipped: this run has a read-only token (pull request from a fork)._`);
      return;
    }
    throw e;
  }
}

export class Rest {
  constructor(
    private token: string,
    private base = process.env.GITHUB_API_URL ?? 'https://api.github.com',
  ) {}

  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new HttpStatusError(res.status, `${method} ${path}: HTTP ${res.status} ${await res.text()}`);
    return (res.status === 204 ? undefined : await res.json()) as T;
  }

  /** Pages with page=N until a short page; `key` picks the array out of wrapped responses. */
  async all<T>(path: string, key?: string): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; page < 50; page++) {
      const sep = path.includes('?') ? '&' : '?';
      const body = await this.call<unknown>('GET', `${path}${sep}per_page=100&page=${page}`);
      const items = (key ? (body as Record<string, T[]>)[key] : body) as T[];
      out.push(...items);
      if (items.length < 100) break;
    }
    return out;
  }
}

interface ApiPull {
  number: number;
  user: { login: string };
  head: { sha: string };
  labels: Array<{ name: string }>;
  merged_at: string | null;
  merge_commit_sha: string | null;
}

export async function facts(api: Rest, owner: string, repo: string, pull: ApiPull): Promise<PullRequestFacts> {
  const p = `/repos/${owner}/${repo}`;
  const [files, reviews, runs] = await Promise.all([
    api.all<{ filename: string; previous_filename?: string }>(`${p}/pulls/${pull.number}/files`),
    api.all<{ user: { login: string } | null; state: string; commit_id: string; submitted_at: string }>(
      `${p}/pulls/${pull.number}/reviews`,
    ),
    api.all<{ id: number; name: string; status: string; conclusion: string | null; app: { slug: string } | null }>(
      `${p}/commits/${pull.head.sha}/check-runs`,
      'check_runs',
    ),
  ]);
  return {
    repo,
    number: pull.number,
    author: pull.user.login,
    headSha: pull.head.sha,
    labels: pull.labels.map((l) => l.name),
    // A rename touches both paths: both count for the dependency graph.
    files: files.flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename])),
    reviews: reviews
      .filter((r) => r.user)
      .map((r) => ({ user: r.user!.login, state: r.state, commitId: r.commit_id, submittedAt: r.submitted_at })),
    checkRuns: runs
      .filter((r) => r.name !== GATE_CHECK_NAME)
      .map((r) => ({ id: r.id, name: r.name, status: r.status, conclusion: r.conclusion, app: r.app?.slug ?? '' })),
  };
}

async function syncLabels(api: Rest, owner: string, repo: string, number: number, have: string[], want: string[]) {
  const p = `/repos/${owner}/${repo}/issues/${number}/labels`;
  const managed = (l: string) => l.startsWith('affected:');
  const add = want.filter((l) => managed(l) && !have.includes(l));
  const remove = have.filter((l) => managed(l) && !want.includes(l));
  if (add.length > 0) await api.call('POST', p, { labels: add });
  for (const l of remove) await api.call('DELETE', `${p}/${encodeURIComponent(l)}`);
}

async function upsertComment(api: Rest, owner: string, repo: string, number: number, body: string) {
  const p = `/repos/${owner}/${repo}/issues/${number}/comments`;
  const mine = (await api.all<{ id: number; body: string; user: { login: string } }>(p)).find(
    (c) => c.body.startsWith(MARKER) && c.user.login === 'github-actions[bot]',
  );
  const text = `${MARKER}\n${body}`;
  if (!mine) await api.call('POST', p, { body: text });
  else if (mine.body !== text) await api.call('PATCH', `/repos/${owner}/${repo}/issues/comments/${mine.id}`, { body: text });
}

export async function main(config: Config, env = process.env) {
  const token = input('token') || env.GITHUB_TOKEN || '';
  const mode = input('mode') || 'pull-request';
  const [owner, repo] = (env.GITHUB_REPOSITORY ?? '/').split('/') as [string, string];
  if (!token || !owner || !repo) throw new Error('Needs a token and GITHUB_REPOSITORY.');
  if (owner.toLowerCase() !== config.org.org.toLowerCase()) throw new Error(`This gate belongs to ${config.org.org}.`);
  const api = new Rest(token);
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH ?? '', 'utf8')) as {
    pull_request?: ApiPull;
    after?: string;
  };

  if (mode === 'pull-request') {
    if (!event.pull_request) {
      summary(`${GATE_CHECK_NAME}: nothing to check for this event.`);
      return 0;
    }
    // Re-read the pull request: labels may have changed since the event was queued.
    const pull = await api.call<ApiPull>('GET', `/repos/${owner}/${repo}/pulls/${event.pull_request.number}`);
    const f = await facts(api, owner, repo, pull);
    const result = evaluate(config, f);
    const text = renderSummary(result);
    summary(text);
    await bestEffort('Labels', () => syncLabels(api, owner, repo, pull.number, f.labels, result.labels));
    await bestEffort('Comment', () => upsertComment(api, owner, repo, pull.number, text));
    return result.ok ? 0 : 1;
  }

  if (mode === 'verify-payout') {
    const sha = env.GITHUB_SHA ?? event.after ?? '';
    const pulls = await api.call<ApiPull[]>('GET', `/repos/${owner}/${repo}/commits/${sha}/pulls`);
    const pull = pulls.find((p) => p.merged_at && p.merge_commit_sha === sha);
    if (!pull) {
      summary(`❌ ${sha} is not the merge of a pull request. Payouts only come from reviewed pull requests.`);
      return 1;
    }
    const f = await facts(api, owner, repo, pull);
    const payouts = f.files.filter((x) => x.startsWith('payouts/') && /\.ya?ml$/.test(x));
    if (payouts.length === 0) {
      summary('No payout files changed.');
      return 1;
    }
    const result = evaluate(config, { ...f, labels: [...new Set([...f.labels, 'type:payout'])] });
    const text = renderSummary(result);
    summary(`### Payout verification for #${pull.number}\n\n${text}`);
    if (!result.ok) {
      summary('\n❌ The merged pull request did not pass the gate. Nothing is released.');
      return 1;
    }
    setOutput('payout', payouts.join('\n'));
    setOutput('pull-request', String(pull.number));
    return 0;
  }

  throw new Error(`Unknown mode ${mode}`);
}

if (process.env.GITHUB_ACTIONS === 'true' && process.argv[1]?.endsWith('index.mjs')) {
  const config = JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8')) as Config;
  main(config).then(
    (code) => process.exit(code),
    (e: unknown) => {
      console.log(`::error::${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    },
  );
}
