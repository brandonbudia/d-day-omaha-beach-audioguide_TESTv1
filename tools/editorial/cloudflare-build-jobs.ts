import type { DraftDatabase } from './d1-draft';
import type { AcousticRequest, AcousticSelection } from './acoustic-alignment';
import type { StudioSelection } from './studio-jobs';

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
  const latest = () => database.prepare(`SELECT ${columns} FROM editorial_build WHERE alignment_input IS NULL
    ORDER BY created_at DESC, rowid DESC LIMIT 1`).first<EditorialBuild>();
  const latestReady = () => database.prepare(`SELECT ${columns} FROM editorial_build WHERE status = 'ready' AND baseline_version IS NOT NULL
    ORDER BY created_at DESC, rowid DESC LIMIT 1`).first<EditorialBuild>();
  const active = () => database.prepare(`SELECT ${columns} FROM editorial_build WHERE slot = 1 AND alignment_input IS NULL AND status IN ${pending}`).first<EditorialBuild>();

  function failExpired() {
    const time = now();
    return database.prepare(`UPDATE editorial_build SET status = 'failed', updated_at = ?,
      draft = CASE WHEN json_extract(alignment_input, '$.studio') = 1 THEN '{}' ELSE draft END,
      alignment_result = CASE WHEN json_extract(alignment_input, '$.studio') = 1 THEN NULL ELSE alignment_result END
      WHERE slot = 1 AND
      ((status IN ('queued', 'dispatching') AND run_id IS NULL AND updated_at < ?) OR
       (status IN ${pending} AND updated_at < ?)) RETURNING id`)
      .bind(time, time - dispatchLease, time - buildLease).first<{ id: string }>();
  }

  return {
    load, latest, latestReady, active, failExpired,
    latestStudio(station: string, id?: string) {
      return database.prepare(`SELECT ${columns}, alignment_input, alignment_result FROM editorial_build
        WHERE json_extract(alignment_input, '$.studio') = 1 AND json_extract(alignment_input, '$.station') = ?
          AND (? = '' OR id = ?) ORDER BY created_at DESC, rowid DESC LIMIT 1`).bind(station, id ?? '', id ?? '')
        .first<EditorialBuild & { alignment_input: string; alignment_result: string | null }>();
    },
    async enqueueStudio(revision: string, commit: string, input: StudioSelection) {
      if (!draftRevision.test(revision) || !codeCommit.test(commit)) return null;
      await failExpired();
      const time = now();
      return database.prepare(`INSERT INTO editorial_build (id, revision, draft, code_sha, status, created_at, updated_at, alignment_input)
        SELECT ?, revision, draft, ?, 'queued', ?, ?, ? FROM editorial_draft WHERE slot = 1 AND revision = ?
        ON CONFLICT DO NOTHING RETURNING ${columns}`)
        .bind(crypto.randomUUID(), commit, time, time, JSON.stringify(input), revision).first<EditorialBuild>();
    },
    cancelStudio(station: string, id: string) {
      return database.prepare(`UPDATE editorial_build SET status = 'failed', draft = '{}', alignment_result = '{"cancelled":true}', updated_at = ?
        WHERE id = ? AND json_extract(alignment_input, '$.studio') = 1 AND json_extract(alignment_input, '$.station') = ?
          AND status IN ${pending} RETURNING ${columns}`).bind(now(), id, station).first<EditorialBuild>();
    },
    expireStudioPreviews() {
      return database.prepare(`UPDATE editorial_build SET alignment_result = NULL
        WHERE json_extract(alignment_input, '$.studio') = 1 AND json_extract(alignment_input, '$.operation') = 'preview'
          AND updated_at < ? AND alignment_result IS NOT NULL AND status = 'ready' RETURNING id`).bind(now() - 3_600_000).first<{ id: string }>();
    },
    latestAlignment(selection: AcousticSelection) {
      return database.prepare(`SELECT ${columns}, alignment_input, alignment_result FROM editorial_build
        WHERE json_extract(alignment_input, '$.stationId') = ? AND json_extract(alignment_input, '$.language') = ?
          AND json_extract(alignment_input, '$.audioSha256') = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`)
        .bind(selection.stationId, selection.language, selection.audioSha256)
        .first<EditorialBuild & { alignment_input: string; alignment_result: string | null }>();
    },
    async enqueueAlignment(revision: string, commit: string, input: AcousticRequest) {
      if (!draftRevision.test(revision) || !codeCommit.test(commit)) return null;
      await failExpired();
      const time = now();
      return database.prepare(`INSERT INTO editorial_build (id, revision, draft, code_sha, status, created_at, updated_at, alignment_input)
        SELECT ?, revision, '{}', ?, 'queued', ?, ?, ? FROM editorial_draft WHERE slot = 1 AND revision = ?
        ON CONFLICT DO NOTHING RETURNING ${columns}`)
        .bind(crypto.randomUUID(), commit, time, time, JSON.stringify(input), revision).first<EditorialBuild>();
    },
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
    canRetryClaim(id: string, sha: string, runId: number) {
      return database.prepare(`SELECT id FROM editorial_build WHERE id = ? AND code_sha = ?
        AND status = 'dispatching' AND (run_id IS NULL OR run_id = ?) AND updated_at >= ?`)
        .bind(id, sha, runId, now() - dispatchLease).first<{ id: string }>();
    },
    claim(id: string, sha: string, runId: number, attempt: number) {
      const time = now();
      return database.prepare(`UPDATE editorial_build SET status = 'running', run_attempt = ?, updated_at = ?
        WHERE id = ? AND code_sha = ? AND run_id = ? AND updated_at >= ? AND
        (status = 'dispatching' OR (status = 'running' AND run_attempt <= ?))
        RETURNING ${columns}, draft, alignment_input`).bind(attempt, time, id, sha, runId, time - buildLease, attempt)
        .first<EditorialBuild & { draft: string; alignment_input: string | null }>();
    },
    async input(id: string, sha: string, runId: number, attempt: number) {
      return database.prepare(`SELECT draft, alignment_input, alignment_result FROM editorial_build WHERE id = ? AND status = 'running'
        AND code_sha = ? AND run_id = ? AND run_attempt = ?`).bind(id, sha, runId, attempt)
        .first<{ draft: string; alignment_input: string | null; alignment_result: string | null }>();
    },
    async finishAlignment(id: string, sha: string, runId: number, attempt: number, result: string) {
      return database.prepare(`UPDATE editorial_build SET status = 'ready', alignment_result = ?, updated_at = ?
        WHERE alignment_input IS NOT NULL AND id = ? AND status = 'running' AND code_sha = ? AND run_id = ? AND run_attempt = ?
        RETURNING id`).bind(result, now(), id, sha, runId, attempt).first<{ id: string }>();
    },
    async finishStudio(id: string, sha: string, runId: number, attempt: number, result: string) {
      return database.prepare(`UPDATE editorial_build SET status = 'ready', draft = '{}', alignment_result = ?, updated_at = ?
        WHERE json_extract(alignment_input, '$.studio') = 1 AND id = ? AND status = 'running' AND code_sha = ? AND run_id = ? AND run_attempt = ?
        RETURNING id`).bind(result, now(), id, sha, runId, attempt).first<{ id: string }>();
    },
    stageStudioMedia(id: string, sha: string, runId: number, attempt: number, language: string, upload: string) {
      return database.prepare(`UPDATE editorial_build SET alignment_result =
        json_set(COALESCE(alignment_result, '{"uploads":{}}'), ?, json(?)), updated_at = ?
        WHERE json_extract(alignment_input, '$.studio') = 1 AND id = ? AND status = 'running'
          AND code_sha = ? AND run_id = ? AND run_attempt = ? RETURNING id`)
        .bind('$.uploads.' + language, upload, now(), id, sha, runId, attempt).first<{ id: string }>();
    },
    async finish(id: string, sha: string, runId: number, attempt: number, version: string | null, baseline?: string) {
      if (version !== null && (!buildId.test(version) || (baseline !== undefined && (!buildId.test(baseline) || version === baseline)))) return null;
      return database.prepare(`UPDATE editorial_build SET status = ?, public_version = NULLIF(?, ''), baseline_version = NULLIF(?, ''), updated_at = ?,
        draft = CASE WHEN json_extract(alignment_input, '$.studio') = 1 THEN '{}' ELSE draft END,
        alignment_result = CASE WHEN json_extract(alignment_input, '$.studio') = 1 THEN NULL ELSE alignment_result END
        WHERE id = ? AND status = 'running' AND code_sha = ? AND run_id = ? AND run_attempt = ?
        AND (? = '' OR alignment_input IS NULL)
        RETURNING ${columns}`).bind(version ? 'ready' : 'failed', version ?? '', baseline ?? '', now(), id, sha, runId, attempt, version ?? '').first<EditorialBuild>();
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
    async cancel(run: number) {
      if (!Number.isSafeInteger(run) || run <= 0) return false;
      const response = await github(`/actions/runs/${run}/cancel`, {});
      return response.status === 202 || response.status === 409;
    },
  };
}
