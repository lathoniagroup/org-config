import { spawn } from 'node:child_process';

export class HttpError extends Error {
  constructor(
    public status: number,
    public method: string,
    public path: string,
    message: string,
  ) {
    super(`${method} ${path}: HTTP ${status} ${message}`);
  }
}

export interface GitHub {
  request<T = unknown>(method: string, path: string, body?: unknown): Promise<T>;
  graphql<T = unknown>(query: string, variables?: Record<string, unknown>): Promise<T>;
}

/** GET that maps 404 to undefined. */
export async function getOrUndefined<T>(gh: GitHub, path: string): Promise<T | undefined> {
  try {
    return await gh.request<T>('GET', path);
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return undefined;
    throw e;
  }
}

/** Pages through a list endpoint (per_page=100). */
export async function listAll<T>(gh: GitHub, path: string, key?: string): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; page < 100; page++) {
    const sep = path.includes('?') ? '&' : '?';
    const res = await gh.request<unknown>('GET', `${path}${sep}per_page=100&page=${page}`);
    const items = (key ? (res as Record<string, T[]>)[key] : res) as T[];
    out.push(...items);
    if (items.length < 100) break;
  }
  return out;
}

function run(args: string[], input?: string): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn('gh', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d: Buffer) => (out += d.toString()));
    p.stderr.on('data', (d: Buffer) => (err += d.toString()));
    p.on('error', reject);
    p.on('close', (code) => resolve({ code: code ?? 1, out, err }));
    if (input !== undefined) p.stdin.end(input);
    else p.stdin.end();
  });
}

/** GitHub client backed by the gh CLI, so it uses the person's own gh sign-in and scopes. */
export class GhCli implements GitHub {
  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const args = ['api', '-X', method, path, '-H', 'X-GitHub-Api-Version: 2022-11-28'];
    if (body !== undefined) args.push('--input', '-');
    const { code, out, err } = await run(args, body === undefined ? undefined : JSON.stringify(body));
    if (code !== 0) {
      throw new HttpError(httpStatus(out, err), method, path, (out || err).trim().slice(0, 500));
    }
    return (out.trim() ? JSON.parse(out) : undefined) as T;
  }

  async graphql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const { code, out, err } = await run(['api', 'graphql', '--input', '-'], JSON.stringify({ query, variables }));
    const parsed = out.trim() ? (JSON.parse(out) as { data?: T; errors?: unknown[] }) : {};
    if (code !== 0 || parsed.errors) {
      throw new Error(`GraphQL: ${JSON.stringify(parsed.errors ?? err).slice(0, 500)}`);
    }
    return parsed.data as T;
  }
}

/**
 * The HTTP status of a failed gh api call. gh prints "(HTTP 409)" on stderr, and GitHub's error body
 * often carries "status": "409"; either one is enough.
 */
export function httpStatus(out: string, err: string): number {
  const fromErr = /HTTP (\d{3})/.exec(err)?.[1];
  if (fromErr) return Number(fromErr);
  return Number(/"status"\s*:\s*"?(\d{3})/.exec(out)?.[1] ?? 0);
}
