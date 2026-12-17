import { createCloudflareBuildJobs, buildAudience, buildId } from './cloudflare-build-jobs';
import { createGitHubBuildIdentity } from './github-build-identity';
import { createCloudflareMedia } from './cloudflare-media';
import { isVisitorAsset, statisticsCollectorBinding, visitorAssetsWithStatistics } from './visitor-assets';
import { visitorAudioLengthBindings } from './visitor-audio-lengths';
import { editorialCatalog } from './catalogue';
import { draftMedia } from './draft.mjs';
import type { DraftDatabase } from './d1-draft';
import type { EditorialDraft } from './releases';
import { verifiesPrivateVersion } from './cloudflare-version-preview';
import { acousticReference, maxAcousticResultBytes, type AcousticRequest, type reviewAcousticEvidence } from './acoustic-alignment';
import type { StatisticsDatabase } from './statistics';
import { planStudioJob, studioSelection } from './studio-jobs';
import { finishStudioResult, receiveStudioMedia } from './studio-broker';

const provider = 'https://api.cloudflare.com/client/v4/accounts/99c7ae1f863e0451d885182a87552902/workers';
const visitorScript = '/scripts/dday-audioguide-testv1';
const sha256 = /^[a-f0-9]{64}$/;
const baseAudio = new Set(editorialCatalog.stations.flatMap((station) => station.audio
  .filter((audio) => audio.status !== 'unavailable').map(({ url }) => url.split('?')[0])));
const maxManifest = 256 * 1024;
const verifyIdentity = createGitHubBuildIdentity();
type Asset = { hash: string; size: number };
type Upload = { upload_token: string | null; completion_token: string | null; audio_lengths: string };
type Environment = { EDITORIAL_DRAFTS?: DraftDatabase; MEDIA_STORAGE_URL?: string; MEDIA_STORAGE_KEY?: string;
  TESTV1_PUBLICATION_TOKEN?: string; TESTV1_PREVIEW_PROTECTED?: string; STATISTICS_DB?: StatisticsDatabase; TESTV1_STUDIO_ENABLED?: string };

const reply = (value: object, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'private, no-store' } });
class CloudflareBuildRequestError extends Error {
  constructor(readonly status: number, readonly providerCode?: number) { super('Cloudflare did not confirm the build operation'); }
}

async function boundedJSON<T>(request: Request, maximum: number) {
  if (Number(request.headers.get('Content-Length')) > maximum) throw new Error('Build request too large');
  const reader = request.body?.getReader();
  if (!reader) throw new Error('Missing manifest');
  const decoded = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(text + decoded.decode()) as T;
      bytes += value.byteLength;
      if (bytes > maximum) throw new Error('Build request too large');
      text += decoded.decode(value, { stream: true });
    }
  } finally { await reader.cancel().catch(() => undefined); }
}

async function cloudflare<T>(path: string, token: string, options: RequestInit) {
  const headers = new Headers(options.headers);
  headers.set('Authorization', 'Bearer ' + token);
  const response = await fetch(provider + path, { ...options, headers, redirect: 'manual', signal: AbortSignal.timeout(45_000) });
  const value = await response.json().catch(() => null) as { success?: boolean; result: T; errors?: { code: number }[] } | null;
  if (!response.ok || !value?.success) {
    const providerCode = value?.errors?.[0]?.code;
    throw new CloudflareBuildRequestError(response.status, Number.isInteger(providerCode) ? providerCode : undefined);
  }
  return value.result;
}

export async function serveCloudflareBuild(request: Request, env: Environment, visitorModule: string) {
  const url = new URL(request.url);
  const route = /^\/builds\/([a-f0-9-]{36})\/(claim|media\/[a-f0-9]{64}|manifest|assets|complete|alignment|studio|studio-media\/[a-z]{2}|failed)$/.exec(url.pathname);
  if (url.origin !== buildAudience || url.search || !route || !buildId.test(route[1])) return reply({ error: 'Not found' }, 404);
  const identity = await verifyIdentity(request);
  if (!identity) return reply({ error: 'GitHub Actions identity required' }, 403);
  const { EDITORIAL_DRAFTS: db, MEDIA_STORAGE_URL: storage, MEDIA_STORAGE_KEY: key, TESTV1_PUBLICATION_TOKEN: publisher } = env;
  if (!db || !storage || !key || !publisher || env.TESTV1_PREVIEW_PROTECTED !== 'true') return reply({ error: 'TESTv1 builds are disabled' }, 503);
  const [, id, step] = route;
  const { commit, runId, attempt } = identity;
  const jobs = createCloudflareBuildJobs(db);
  try {
    if (step === 'claim' && request.method === 'POST') {
      const job = await jobs.claim(id, commit, runId, attempt);
      if (!job && await jobs.canRetryClaim(id, commit, runId)) return reply({ error: 'GitHub run registration pending' }, 425);
      if (!job) return reply({ error: 'Build is no longer available' }, 409);
      const instruction = job.alignment_input && JSON.parse(job.alignment_input);
      if (instruction?.studio === 1) {
        const selection = studioSelection(instruction);
        const plan = env.TESTV1_STUDIO_ENABLED === 'true' && selection && await planStudioJob(selection, JSON.parse(job.draft));
        if (!plan) {
          await jobs.finish(id, commit, runId, attempt, null);
          return reply({ error: 'Studio is unavailable for this job' }, 409);
        }
        return reply({ studio: plan });
      }
      return reply(instruction ? { alignment: instruction } : { revision: job.revision, draft: JSON.parse(job.draft) });
    }
    const input = await jobs.input(id, commit, runId, attempt);
    if (!input) return reply({ error: 'Build identity changed' }, 409);
    const instruction = input.alignment_input && JSON.parse(input.alignment_input);
    if (instruction?.studio === 1 && step !== 'failed') {
      const selection = studioSelection(instruction);
      const plan = env.TESTV1_STUDIO_ENABLED === 'true' && selection && await planStudioJob(selection, JSON.parse(input.draft));
      if (!plan || request.method !== 'POST') return reply({ error: 'Unexpected studio operation' }, 409);
      const studioIdentity = { commit, runId, attempt };
      if (step.startsWith('studio-media/')) {
        return await receiveStudioMedia(request, step.slice('studio-media/'.length), id, plan, studioIdentity,
          jobs, createCloudflareMedia(db, storage, key));
      }
      if (step === 'studio') {
        return await finishStudioResult(id, plan, studioIdentity, await boundedJSON(request, 240_000), input.alignment_result, jobs);
      }
      return reply({ error: 'Unexpected studio operation' }, 409);
    }
    const alignment: AcousticRequest | null = instruction;
    const draft: EditorialDraft | null = alignment ? null : JSON.parse(input.draft);
    if (step.startsWith('media/') && request.method === 'GET') {
      const checksum = step.slice(6);
      const available = alignment ? checksum === alignment.audioSha256 : draft && draftMedia(draft).some(asset => asset.sha256 === checksum);
      if (!sha256.test(checksum) || !available) return reply({ error: 'Media not in this build' }, 404);
      const file = await createCloudflareMedia(db, storage, key).read(checksum);
      if (!file) return reply({ error: 'Media unavailable' }, 404);
      const headers = new Headers(file.headers);
      headers.set('Cache-Control', 'private, no-store');
      return new Response(file.body, { status: file.status, headers });
    }
    if (request.method !== 'POST') return reply({ error: 'Method not permitted' }, 405);
    if (step === 'failed') {
      await jobs.finish(id, commit, runId, attempt, null);
      await db.prepare('DELETE FROM editorial_build_upload WHERE build_id = ? AND run_attempt = ? RETURNING build_id').bind(id, attempt).first();
      return reply({ recorded: true });
    }
    if (alignment) {
      if (step !== 'alignment') return reply({ error: 'Unexpected alignment operation' }, 409);
      const result = await boundedJSON<ReturnType<typeof reviewAcousticEvidence>>(request, maxAcousticResultBytes);
      if (result?.referenceSha256 !== alignment.referenceSha256 || result.comparison?.audio?.sha256 !== alignment.audioSha256 ||
          result.comparison?.language !== alignment.language || result.comparison?.status !== 'review-required' ||
          acousticReference(result.comparison.reference)?.referenceSha256 !== alignment.referenceSha256) {
        return reply({ error: 'Acoustic result identity mismatch' }, 422);
      }
      const finished = await jobs.finishAlignment(id, commit, runId, attempt, JSON.stringify(result));
      return finished ? reply({ recorded: true }) : reply({ error: 'Build attempt was superseded' }, 409);
    }
    if (step === 'alignment' || !draft) return reply({ error: 'Unexpected build operation' }, 409);
    if (step === 'manifest') {
      const manifest = await boundedJSON<Record<string, Asset>>(request, maxManifest);
      const allowedAudio = new Set(baseAudio);
      for (const station of draft.stations) for (const item of station.media) {
        if (item.kind === 'audio') allowedAudio.add(`/audio/${item.language}/${item.sha256}/stop-${station.id}.mp3`);
      }
      const entries = Object.entries(manifest ?? {});
      if (entries.length > 1500 || !['/index.html', '/manifest.json', '/sw.js', ...allowedAudio].every(path => Object.hasOwn(manifest, path)) ||
          entries.some(([path, asset]) => !isVisitorAsset(path, allowedAudio) || !asset || !/^[a-f0-9]{32}$/.test(asset.hash) ||
            !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > 25 * 1024 ** 2)) return reply({ error: 'Unexpected file in manifest' }, 422);
      const session = await cloudflare<{ jwt: string; buckets: string[][] }>(visitorScript + '/assets-upload-session', publisher,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ manifest }) });
      const noFiles = session.buckets.every((bucket) => !bucket.length);
      const lengths = Object.fromEntries(entries.filter(([path]) => allowedAudio.has(path)).map(([path, asset]) => [path, asset.size]));
      const saved = await db.prepare(`INSERT INTO editorial_build_upload (build_id, run_attempt, upload_token, completion_token, audio_lengths)
        VALUES (?, ?, ?, NULLIF(?, ''), ?) ON CONFLICT(build_id) DO UPDATE SET run_attempt = excluded.run_attempt,
        upload_token = excluded.upload_token, completion_token = excluded.completion_token, audio_lengths = excluded.audio_lengths
        WHERE editorial_build_upload.run_attempt <= excluded.run_attempt RETURNING run_attempt`)
        .bind(id, attempt, session.jwt, noFiles ? session.jwt : '', JSON.stringify(lengths)).first();
      return saved ? reply({ buckets: session.buckets }) : reply({ error: 'Build attempt was superseded' }, 409);
    }
    const upload = await db.prepare('SELECT upload_token, completion_token, audio_lengths FROM editorial_build_upload WHERE build_id = ? AND run_attempt = ?')
      .bind(id, attempt).first<Upload>();
    if (!upload) return reply({ error: 'Asset upload session not found' }, 409);
    if (step === 'assets') {
      const type = request.headers.get('Content-Type');
      if (!type?.startsWith('multipart/form-data; boundary=') || !request.body || !upload.upload_token || upload.completion_token) {
        return reply({ error: 'Unexpected upload batch' }, 409);
      }
      if (Number(request.headers.get('Content-Length')) > 36 * 1024 ** 2) return reply({ error: 'Upload batch too large' }, 413);
      const result = await cloudflare<{ jwt?: string } | null>('/assets/upload?base64=true', upload.upload_token,
        { method: 'POST', headers: { 'Content-Type': type }, body: request.body });
      if (result?.jwt) await db.prepare(`UPDATE editorial_build_upload SET completion_token = ?, upload_token = NULL
        WHERE build_id = ? AND run_attempt = ? RETURNING build_id`).bind(result.jwt, id, attempt).first();
      return reply({ complete: !!result?.jwt });
    }
    if (step !== 'complete' || !upload.completion_token) return reply({ error: 'Asset upload incomplete', code: 'asset-upload-incomplete' }, 409);
    const active = await cloudflare<{ deployments: { versions: { version_id: string; percentage: number }[] }[] }>(visitorScript + '/deployments', publisher, { method: 'GET' });
    const deployed = active.deployments[0]?.versions;
    if (deployed?.length !== 1 || deployed[0].percentage !== 100 || !buildId.test(deployed[0].version_id)) {
      return reply({ error: 'One public baseline is required', code: 'public-baseline' }, 409);
    }
    if (!await verifiesPrivateVersion(deployed[0].version_id).catch(() => false)) {
      return reply({ error: 'Private version URLs are not available', code: 'private-preview' }, 503);
    }
    const form = new FormData();
    const statistics = !!env.STATISTICS_DB;
    form.set('metadata', JSON.stringify({ main_module: 'visitor.mjs', compatibility_date: '2026-12-07',
      annotations: { 'workers/message': `TESTv1 · GitHub Actions ${runId}` }, bindings: [{ name: 'ASSETS', type: 'assets' },
        ...visitorAudioLengthBindings(JSON.parse(upload.audio_lengths)),
        ...(statistics ? [statisticsCollectorBinding] : [])],
      assets: { jwt: upload.completion_token, config: visitorAssetsWithStatistics(statistics) } }));
    form.set('visitor.mjs', new Blob([visitorModule], { type: 'application/javascript+module' }), 'visitor.mjs');
    const version = await cloudflare<{ id: string }>(visitorScript + '/versions', publisher, { method: 'POST', body: form });
    const job = await jobs.finish(id, commit, runId, attempt, version.id, deployed[0].version_id);
    await db.prepare('DELETE FROM editorial_build_upload WHERE build_id = ? AND run_attempt = ? RETURNING build_id').bind(id, attempt).first();
    return job ? reply({ version: job.public_version }) : reply({ error: 'Build attempt was superseded' }, 409);
  } catch (error) {
    const code = error instanceof CloudflareBuildRequestError
      ? `cloudflare-http-${error.status}${error.providerCode ? `-${error.providerCode}` : ''}` : 'build-service';
    return reply({ error: 'Build operation could not be completed', code }, 503);
  }
}
