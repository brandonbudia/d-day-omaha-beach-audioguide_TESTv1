import type { DraftDatabase } from './d1-draft';

export const buildRepository = 'brandonbudia/d-day-omaha-beach-audioguide_TESTv1';
export const buildRepositoryId = '1436951526';
export const buildBranch = 'codex/overnight-audio-highlight';
export const buildWorkflow = 'testv1-editorial-build.yml';
export const buildAudience = 'https://dday-editorial-builder-testv1.brandonbudia19.workers.dev';
export const buildId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const codeCommit = /^[a-f0-9]{40}$/;
const draftRevision = /^[a-f0-9]{64}$/;
const pending = "('queued', 'dispatching', 'running')";
const columns = 'id, revision, code_sha, status, run_id, run_attempt, public_version, baseline_version, created_at, updated_at';
const dispatchLease = 90_000;
const buildLease = 30 * 60_000;

export type EditorialBuild = {
  id: string;
  revision: string;
  code_sha: string;
  status: 'queued' | 'dispatching' | 'running' | 'ready' | 'failed';
  run_id: number | null;
  run_attempt: number | null;
  public_version: string | null;
  baseline_version: string | null;
  created_at: number;
  updated_at: number;
};

export function createCloudflareBuildJobs(database: DraftDatabase, now = Date.now) {
  const load = (id: string) => database.prepare(`SELECT ${columns} FROM editorial_build WHERE id = ?`).bind(id).first<EditorialBuild>();
  const latest = () => database.prepare(`SELECT ${columns} FROM editorial_build ORDER BY created_at DESC, rowid DESC LIMIT 1`).first<EditorialBuild>();
  const latestReady = () => database.prepare(`SELECT ${columns} FROM editorial_build WHERE status = 'ready' AND baseline_version IS NOT NULL
    ORDER BY created_at DESC, rowid DESC LIMIT 1`).first<EditorialBuild>();
  const active = () => database.prepare(`SELECT ${columns} FROM editorial_build WHERE slot = 1 AND status IN ${pending}`).first<EditorialBuild>();

  function failExpired() {
    const time = now();
    return database.prepare(`UPDATE editorial_build SET status = 'failed', updated_at = ? WHERE slot = 1 AND
      ((status IN ('queued', 'dispatching') AND run_id IS NULL AND updated_at < ?) OR
       (status IN ${pending} AND updated_at < ?)) RETURNING id`)
      .bind(time, time - dispatchLease, time - buildLease).first<{ id: string }>();
  }

  return {
    load, latest, latestReady, active, failExpired,
    async enqueue(revision: string, commit: string) {
      if (!draftRevision.test(revision) || !codeCommit.test(commit)) return null;
      await failExpired();
      const time = now();
      const job = await database.prepare(`INSERT INTO editorial_build (id, revision, draft, code_sha, status, created_at, updated_at)
        SELECT ?, revision, draft, ?, 'queued', ?, ? FROM editorial_draft WHERE slot = 1 AND revision = ?
        ON CONFLICT DO NOTHING RETURNING ${columns}`)
        .bind(crypto.randomUUID(), commit, time, time, revision).first<EditorialBuild>();
      if (job) return { job, created: true };
      const existing = await active();
      return existing?.revision === revision ? { job: existing, created: false } : null;
    },
    dispatching(id: string) {
      return database.prepare(`UPDATE editorial_build SET status = 'dispatching', updated_at = ?
        WHERE id = ? AND status = 'queued' RETURNING ${columns}`).bind(now(), id).first<EditorialBuild>();
    },
    dispatched(id: string, runId: number) {
      return database.prepare(`UPDATE editorial_build SET run_id = ?, updated_at = ?
        WHERE id = ? AND status IN ('dispatching', 'running') AND (run_id IS NULL OR run_id = ?)
        RETURNING ${columns}`).bind(runId, now(), id, runId).first<EditorialBuild>();
    },
    claim(id: string, sha: string, runId: number, attempt: number) {
      const time = now();
      return database.prepare(`UPDATE editorial_build SET status = 'running', run_id = ?, run_attempt = ?, updated_at = ?
        WHERE id = ? AND code_sha = ? AND (run_id IS NULL OR run_id = ?) AND
        (status = 'dispatching' OR (status = 'running' AND run_attempt <= ?))
        RETURNING ${columns}, draft`).bind(runId, attempt, time, id, sha, runId, attempt)
        .first<EditorialBuild & { draft: string }>();
    },
    async input(id: string, sha: string, runId: number, attempt: number) {
      return database.prepare(`SELECT draft FROM editorial_build WHERE id = ? AND status = 'running'
        AND code_sha = ? AND run_id = ? AND run_attempt = ?`).bind(id, sha, runId, attempt).first<{ draft: string }>();
    },
    async finish(id: string, sha: string, runId: number, attempt: number, version: string | null, baseline?: string) {
      if (version !== null && (!buildId.test(version) || (baseline !== undefined && (!buildId.test(baseline) || version === baseline)))) return null;
      return database.prepare(`UPDATE editorial_build SET status = ?, public_version = NULLIF(?, ''), baseline_version = NULLIF(?, ''), updated_at = ?
        WHERE id = ? AND status = 'running' AND code_sha = ? AND run_id = ? AND run_attempt = ?
        RETURNING ${columns}`).bind(version ? 'ready' : 'failed', version ?? '', baseline ?? '', now(), id, sha, runId, attempt).first<EditorialBuild>();
    },
  };
}

export function createGitHubBuildDispatch(token: string, transport: typeof fetch = fetch) {
  const api = `https://api.github.com/repos/${buildRepository}`;

  async function github(path: string, body?: unknown) {
    return transport(api + path, { method: body === undefined ? 'GET' : 'POST', redirect: 'manual', signal: AbortSignal.timeout(10_000),
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10',
        'User-Agent': 'Dday-Editorial-TESTv1', ...(body !== undefined && { 'Content-Type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }) });
  }

  return {
    async verifyRepository() {
      const response = await github('');
      if (!response.ok) return false;
      const repo = await response.json() as { id?: number; private?: boolean; archived?: boolean };
      return String(repo.id) === buildRepositoryId && repo.private === false && repo.archived === false;
    },
    async start(job: EditorialBuild) {
      const response = await github(`/actions/workflows/${buildWorkflow}/dispatches`, {
        ref: buildBranch, inputs: { build_id: job.id },
      });
      if (response.status !== 200) return null;
      const { workflow_run_id: run } = await response.json() as { workflow_run_id?: number };
      return Number.isSafeInteger(run) && run! > 0 ? run! : null;
    },
  };
}
