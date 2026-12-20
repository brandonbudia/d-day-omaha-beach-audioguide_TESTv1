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

type JobRequest = StudioSelection | Omit<AcousticRequest, 'bytes'> | null;
type JobInput = StudioSelection | AcousticRequest | null;
type StoredBuild = EditorialBuild & { alignment_input: string | null };

function comparableInput(input: JobRequest) {
  if (!input) return null;
  if ('studio' in input) return JSON.stringify({ ...input, languages: [...input.languages].sort(), fields: input.fields && [...input.fields].sort() });
  const { stationId, language, audioSha256, referenceSha256 } = input;
  return JSON.stringify({ stationId, language, audioSha256, referenceSha256 });
}

function matchesRequest(row: StoredBuild, revision: string | undefined, input: JobRequest) {
  return (revision === undefined || row.revision === revision) &&
    comparableInput(JSON.parse(row.alignment_input ?? 'null')) === comparableInput(input);
}

export type EditorialJobSummary = {
  id: string;
  kind: 'translate' | 'synthesize' | 'preview' | 'alignment' | 'build';
  station: string | null;
  languages: string[];
  status: EditorialBuild['status'] | 'cancelled';
  runId: number | null;
  createdAt: number;
  updatedAt: number;
  canCancel: boolean;
  resultAvailable: boolean;
  errorCount: number | null;
  audioSha256: string | null;
  revision: string;
  version: string | null;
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

  async function findRequest(id: string | undefined, revision: string | undefined, input: JobRequest) {
    if (!id || !buildId.test(id)) return null;
    const job = await database.prepare(`SELECT ${columns}, alignment_input FROM editorial_build WHERE id = ?`).bind(id).first<StoredBuild>();
    return job && { job, matches: matchesRequest(job, revision, input) };
  }

  // The existing unique pending slot is the cross-administrator lock. A request
  // UUID is also the job UUID, so a replay remains identifiable after completion.
  async function enqueueJob(revision: string, commit: string, input: JobInput, requestId?: string) {
    if (!draftRevision.test(revision) || !codeCommit.test(commit) || (requestId !== undefined && !buildId.test(requestId))) return null;
    await failExpired();
    const previous = await findRequest(requestId, revision, input);
    if (previous) return previous.matches ? { job: previous.job, created: false } : null;
    const time = now();
    const alignment = input && !('studio' in input);
    const job = await database.prepare(`INSERT INTO editorial_build (id, revision, draft, code_sha, status, created_at, updated_at, alignment_input)
      SELECT ?, revision, ${alignment ? "'{}'" : 'draft'}, ?, 'queued', ?, ?, NULLIF(?, '') FROM editorial_draft WHERE slot = 1 AND revision = ?
      ON CONFLICT DO NOTHING RETURNING ${columns}`)
      .bind(requestId ?? crypto.randomUUID(), commit, time, time, input ? JSON.stringify(input) : '', revision).first<EditorialBuild>();
    if (job) return { job, created: true };
    // Another request may have won the INSERT with the same UUID or the same
    // logical job. Return that record and leave dispatch to its atomic claimant.
    const replay = await findRequest(requestId, revision, input);
    if (replay) return replay.matches ? { job: replay.job, created: false } : null;
    const existing = await database.prepare(`SELECT ${columns}, alignment_input FROM editorial_build WHERE slot = 1 AND status IN ${pending}`).first<StoredBuild>();
    return existing && matchesRequest(existing, revision, input) ? { job: existing, created: false } : null;
  }

  return {
    load, latest, latestReady, active, failExpired, findRequest,
    async summaries(id?: string, studioEnabled = true): Promise<{ jobs: EditorialJobSummary[]; activeCount: number }> {
      await failExpired();
      const selected = id ? 'id = ?' : `id IN (SELECT id FROM editorial_build WHERE slot = 1 AND status IN ${pending}
        UNION SELECT id FROM (SELECT id FROM editorial_build ORDER BY created_at DESC, rowid DESC LIMIT 30))`;
      // Only select metadata. In particular, do not aggregate private snapshots,
      // reference text, synthesized media or raw result objects into this response.
      const row = await database.prepare(`SELECT json_group_array(json_object(
        'id', id, 'kind', kind, 'station', station, 'languages', json(languages), 'status', status,
        'runId', run_id, 'createdAt', created_at, 'updatedAt', updated_at, 'canCancel', can_cancel,
        'resultAvailable', result_available, 'errorCount', error_count, 'audioSha256', audio_sha, 'revision', revision, 'version', public_version)) AS jobs
        FROM (SELECT id, revision, run_id, public_version, created_at, updated_at,
          CASE WHEN alignment_input IS NULL THEN 'build' WHEN json_extract(alignment_input,'$.studio') = 1
            THEN json_extract(alignment_input,'$.operation') ELSE 'alignment' END AS kind,
          COALESCE(json_extract(alignment_input,'$.station'), json_extract(alignment_input,'$.stationId')) AS station,
          CASE WHEN alignment_input IS NULL THEN '[]' WHEN json_extract(alignment_input,'$.studio') = 1
            THEN json_extract(alignment_input,'$.languages') ELSE json_array(json_extract(alignment_input,'$.language')) END AS languages,
          CASE WHEN json_extract(alignment_input,'$.studio') = 1 AND status = 'failed'
            AND json_extract(alignment_result,'$.cancelled') = 1 THEN 'cancelled' ELSE status END AS status,
          COALESCE(? = 1 AND json_extract(alignment_input,'$.studio') = 1 AND status IN ${pending},0) AS can_cancel,
          CASE WHEN status <> 'ready' THEN 0 WHEN alignment_input IS NULL THEN public_version IS NOT NULL
            WHEN json_extract(alignment_input,'$.operation') = 'preview' AND updated_at < ? THEN 0
            ELSE alignment_result IS NOT NULL END AS result_available,
          CASE WHEN status = 'ready' AND json_extract(alignment_input,'$.studio') = 1 AND alignment_result IS NOT NULL
            AND (json_extract(alignment_input,'$.operation') <> 'preview' OR updated_at >= ?)
            THEN (SELECT COUNT(*) FROM json_each(alignment_result,'$.results') WHERE json_extract(value,'$.error') IS NOT NULL)
            ELSE NULL END AS error_count,
          json_extract(alignment_input,'$.audioSha256') AS audio_sha
          FROM editorial_build WHERE ${selected} ORDER BY (editorial_build.status IN ${pending}) DESC, created_at DESC, rowid DESC LIMIT 30)`)
        .bind(studioEnabled ? 1 : 0, now() - 3_600_000, now() - 3_600_000, ...(id ? [id] : [])).first<{ jobs: string }>();
      const jobs: EditorialJobSummary[] = JSON.parse(row?.jobs ?? '[]').map((job: EditorialJobSummary) => ({ ...job,
        canCancel: Boolean(job.canCancel), resultAvailable: Boolean(job.resultAvailable) }));
      // There is at most one active record. A filtered query may omit it.
      const activeCount = id ? Number(Boolean(await database.prepare(`SELECT id FROM editorial_build WHERE slot = 1 AND status IN ${pending}`).first()))
        : jobs.filter(({ status }) => status === 'queued' || status === 'dispatching' || status === 'running').length;
      return { jobs, activeCount };
    },
    latestStudio(station: string, id?: string) {
      return database.prepare(`SELECT ${columns}, alignment_input, alignment_result FROM editorial_build
        WHERE json_extract(alignment_input, '$.studio') = 1 AND json_extract(alignment_input, '$.station') = ?
          AND (? = '' OR id = ?) ORDER BY created_at DESC, rowid DESC LIMIT 1`).bind(station, id ?? '', id ?? '')
        .first<EditorialBuild & { alignment_input: string; alignment_result: string | null }>();
    },
    async enqueueStudio(revision: string, commit: string, input: StudioSelection, requestId?: string) {
      if (input.operation === 'preview') {
        const previous = await findRequest(requestId, revision, input);
        if (previous) return previous.matches ? previous.job : null;
        const reusable = await database.prepare(`SELECT ${columns} FROM editorial_build
          WHERE revision = ? AND code_sha = ? AND alignment_input = ? AND status = 'ready'
          AND updated_at > ? AND json_extract(alignment_result, '$.previews') IS NOT NULL
          AND EXISTS (SELECT 1 FROM editorial_draft WHERE slot = 1 AND revision = ?)
          ORDER BY updated_at DESC LIMIT 1`).bind(revision, commit, JSON.stringify(input), now() - 3_600_000, revision).first<EditorialBuild>();
        if (reusable) return reusable;
      }
      return (await enqueueJob(revision, commit, input, requestId))?.job ?? null;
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
    latestAlignment(selection: AcousticSelection, id?: string) {
      return database.prepare(`SELECT ${columns}, alignment_input, alignment_result FROM editorial_build
        WHERE json_extract(alignment_input, '$.stationId') = ? AND json_extract(alignment_input, '$.language') = ?
          AND json_extract(alignment_input, '$.audioSha256') = ? AND (? = '' OR id = ?) ORDER BY created_at DESC, rowid DESC LIMIT 1`)
        .bind(selection.stationId, selection.language, selection.audioSha256, id ?? '', id ?? '')
        .first<EditorialBuild & { alignment_input: string; alignment_result: string | null }>();
    },
    async enqueueAlignment(revision: string, commit: string, input: AcousticRequest, requestId?: string) {
      return (await enqueueJob(revision, commit, input, requestId))?.job ?? null;
    },
    async enqueue(revision: string, commit: string, requestId?: string) {
      return enqueueJob(revision, commit, null, requestId);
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
