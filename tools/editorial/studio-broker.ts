import { inspectMedia } from './media.mjs';
import { audioRange } from './audio-range';
import { createCloudflareMedia, readBytes } from './cloudflare-media';
import { buildId, createCloudflareBuildJobs } from './cloudflare-build-jobs';
import { checkedSpeech, checkedTranslation, narrationEngine, studioFailure, studioReviewNotes, type StudioPlan, type StudioResult } from './studio-jobs';
import type { EditorialMedia } from './releases';

type Jobs = ReturnType<typeof createCloudflareBuildJobs>;
type Media = ReturnType<typeof createCloudflareMedia>;
type Identity = { commit: string; runId: number; attempt: number };
type Upload = { media: EditorialMedia; attempt: number; preview?: string };
type Stored = { uploads?: Record<string, Upload>; results?: StudioResult[]; previews?: Record<string, string>; cancelled?: boolean };
type Produced = { language: string; fields?: unknown; error?: string; durationSeconds?: number; warnings?: unknown; spokenText?: unknown; mapping?: unknown };
export const maxStudioPreviewBytes = 180_000;
export const studioPreviewLifetime = 3_600_000;
const reply = (value: object, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'private, no-store' } });

export async function receiveStudioMedia(request: Request, language: string, id: string, plan: StudioPlan, identity: Identity,
  jobs: Jobs, store: Media) {
  if (request.method !== 'POST' || plan.operation === 'translate' || !plan.entries.some((entry) => entry.language === language)) {
    return reply({ error: 'Unexpected studio media' }, 409);
  }
  if (request.headers.get('Content-Type') !== 'application/octet-stream' ||
      request.headers.get('X-Editorial-File') !== `studio-${language}.mp3`) return reply({ error: 'Invalid MP3 upload' }, 415);
  let upload: Upload;
  const name = `studio-${language}.mp3`;
  if (plan.operation === 'preview') {
    const bytes = await readBytes(request, maxStudioPreviewBytes);
    const checked = await inspectMedia(new File([bytes], name), 'audio');
    upload = { media: { ...checked, kind: 'audio', language, credit: 'Préécoute privée' },
      attempt: identity.attempt, preview: Buffer.from(bytes).toString('base64') };
  } else {
    if (Number(request.headers.get('Content-Length')) > 12 * 1024 ** 2) return reply({ error: 'Studio audio too large' }, 413);
    const response = await store.upload(request, 'audio', false, 12 * 1024 ** 2);
    if (!response.ok) return reply({ error: 'Private storage rejected the media' }, response.status);
    const checked = await response.json() as { sha256: string; bytes: number; mime: string };
    upload = { media: { ...checked, kind: 'audio', language, name, credit: 'Synthèse vocale · Supertonic 3' }, attempt: identity.attempt };
  }
  const { commit, runId, attempt } = identity;
  const saved = await jobs.stageStudioMedia(id, commit, runId, attempt, language, JSON.stringify(upload));
  return saved ? reply({ uploaded: true }) : reply({ error: 'Studio attempt superseded' }, 409);
}

export async function finishStudioResult(id: string, plan: StudioPlan, identity: Identity, raw: unknown, previous: string | null, jobs: Jobs) {
  const payload = raw as { results?: Produced[] } | null;
  if (!payload || !Array.isArray(payload.results) || payload.results.length !== plan.entries.length ||
    payload.results.some((item) => !item || typeof item.language !== 'string')) return reply({ error: 'Invalid studio result' }, 422);
  const produced = new Map(payload.results.map((item) => [item.language, item]));
  const staged: Stored = previous ? JSON.parse(previous) : {};
  const results: StudioResult[] = [];
  const previews: Record<string, string> = {};
  for (const entry of plan.entries) {
    const value = produced.get(entry.language);
    if (!value) return reply({ error: 'Studio result is missing a language' }, 422);
    const { language } = entry;
    if (value.error) {
      results.push({ language, error: studioFailure(value.error) });
      continue;
    }
    if ('fields' in entry) {
      const translation = checkedTranslation(value.fields, entry, value.warnings);
      results.push(translation ? { language, translation } : { language, error: studioFailure('invalid-output') });
      continue;
    }
    const upload = staged.uploads?.[language];
    const duration = value.durationSeconds;
    const preview = plan.operation === 'preview';
    if (!upload || upload.attempt !== identity.attempt || typeof duration !== 'number' ||
      !Number.isFinite(duration) || duration <= 0 || duration > (preview ? 15 : 600) || (preview && !upload.preview)) {
      results.push({ language, error: studioFailure('invalid-output') });
      continue;
    }
    const speech = value.spokenText === undefined ? undefined : checkedSpeech(entry, value.spokenText, value.mapping);
    if (speech === null) {
      results.push({ language, error: studioFailure('invalid-output') });
      continue;
    }
    const reviewNotes = studioReviewNotes(value.warnings);
    if (preview) previews[language] = upload.preview!;
    results.push({ language, audio: { media: upload.media, baseAudioSha256: entry.baseAudioSha256,
      provenance: { sha256: upload.media.sha256, origin: 'generated', textSha256: entry.textSha256,
        engine: narrationEngine, voice: entry.voice, speed: entry.speed, pauseMs: entry.pauseMs, gainDb: entry.gainDb, durationSeconds: duration,
        preferencesSha256: entry.preferencesSha256, speech },
      ...(reviewNotes.length ? { reviewNotes } : {}),
      ...(preview ? { preview: true, privateUrl: `/api/studio-preview/${id}/${language}?station=${plan.station}` } : {}) } });
  }
  // The stored payload is separate from preview bytes sent to the authenticated player.
  const serialized = JSON.stringify({ results, ...(Object.keys(previews).length ? { previews } : {}) });
  if (new TextEncoder().encode(serialized).length > 262_144) return reply({ error: 'Studio result exceeds storage allowance' }, 422);
  const saved = await jobs.finishStudio(id, identity.commit, identity.runId, identity.attempt, serialized);
  return saved ? reply({ recorded: true }) : reply({ error: 'Studio attempt superseded' }, 409);
}

export function studioJobView(job: Awaited<ReturnType<Jobs['latestStudio']>>, now = Date.now()) {
  if (!job) return null;
  const stored: Stored = job.alignment_result ? JSON.parse(job.alignment_result) : {};
  const previewExpired = now - job.updated_at > studioPreviewLifetime;
  return { id: job.id, status: stored.cancelled ? 'cancelled' : job.status, runId: job.run_id,
    results: job.status === 'ready' ? (stored.results ?? []).filter(({ audio }) => !audio?.preview || !previewExpired) : [] };
}

export async function readStudioPreview(request: Request, jobId: string, station: string, language: string, jobs: Jobs, now = Date.now()) {
  const absent = () => reply({ error: 'Préécoute indisponible.' }, 404);
  if (!buildId.test(jobId) || !/^\d{2}$/.test(station) || !/^[a-z]{2}$/.test(language) ||
      (request.method !== 'GET' && request.method !== 'HEAD')) return absent();
  const job = await jobs.latestStudio(station, jobId);
  if (!job?.alignment_result || job.status !== 'ready' || now - job.updated_at > studioPreviewLifetime) return absent();
  const stored: Stored = JSON.parse(job.alignment_result);
  const encoded = stored.previews?.[language];
  if (!encoded) return absent();
  const bytes = Buffer.from(encoded, 'base64');
  const range = audioRange(request.headers.get('Range'), bytes.length);
  const headers = new Headers({ 'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store' });
  if (range === null) {
    headers.set('Content-Range', `bytes */${bytes.length}`);
    return new Response(null, { status: 416, headers });
  }
  if (range) headers.set('Content-Range', `bytes ${range.start}-${range.end}/${bytes.length}`);
  const body = range ? bytes.subarray(range.start, range.end + 1) : bytes;
  headers.set('Content-Length', String(body.length));
  return new Response(request.method === 'HEAD' ? null : body, { status: range ? 206 : 200, headers });
}
