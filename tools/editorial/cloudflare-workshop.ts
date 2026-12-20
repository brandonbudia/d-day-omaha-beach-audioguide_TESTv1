import { createHash } from 'node:crypto';
import { editorialCatalog } from './catalogue';
import { editorialLanguageResponse } from './language-api';
import { readDraftHistory, readSharedDraft, writeSharedDraft, type DraftDatabase } from './d1-draft';
import { createCloudflareMedia } from './cloudflare-media';
import { cloudflarePublicationPlan, createCloudflarePublication, readPublicationCommand } from './cloudflare-publication';
import { buildId, codeCommit, createCloudflareBuildJobs, createGitHubBuildDispatch } from './cloudflare-build-jobs';
import { verifiesPrivateVersion, versionPreviewUrl } from './cloudflare-version-preview';
import { acousticReference, acousticSelection, maxAcousticBytes, speechForAlignment, type AcousticRequest } from './acoustic-alignment';
import { studioTextSha256 } from './draft.mjs';
import type { EditorialDraft } from './releases';
import { serveStatisticsAdmin, serveStatisticsPrivacy, type StatisticsDatabase } from './statistics';
import { planStudioJob, studioCapabilities, studioSelection } from './studio-jobs';
import { readStudioPreview, studioJobView } from './studio-broker';

const workshopOrigin = 'https://dday-editorial-testv1.brandonbudia19.workers.dev';
const visitorOrigin = 'https://dday-audioguide-testv1.brandonbudia19.workers.dev';
const files = new Set(['/index.html', '/editor.css', '/editor.mjs', '/draft.mjs', '/media.mjs', '/language-editor.mjs', '/backup.mjs', '/backup-editor.mjs', '/museum-editor.mjs', '/statistics-dashboard.mjs', '/studio-editor.mjs', '/admin-shell.mjs', '/admin-guide.mjs', '/admin-jobs.mjs', '/admin.css']);
const media = new Set(editorialCatalog.stations.flatMap((station) => [
  station.imageUrl, ...station.photos.map((photo) => photo.url),
  ...station.audio.filter((audio) => audio.status !== 'unavailable').flatMap(({ url }) => [url, url.split('?')[0]]),
]));

type Context = { access?: { getIdentity(): Promise<{ email?: unknown; user_uuid?: unknown } | null> } };
type Env = {
  ASSETS: { fetch(request: Request): Promise<Response> };
  VISITOR_HOME_URL?: string;
  EDITORIAL_DRAFTS?: DraftDatabase;
  MEDIA_STORAGE_URL?: string;
  MEDIA_STORAGE_KEY?: string;
  TESTV1_PUBLICATION_PLAN?: string;
  TESTV1_PUBLICATION_TOKEN?: string;
  TESTV1_WORKFLOW_COMMIT?: string;
  TESTV1_GITHUB_ACTIONS_TOKEN?: string;
  TESTV1_PREVIEW_PROTECTED?: string;
  STATISTICS_DB?: StatisticsDatabase;
  STATISTICS_PRIVACY_APPROVED?: string;
  TESTV1_STUDIO_ENABLED?: string;
};

export function visitorHomeUrl(value = visitorOrigin) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('URL HTTPS de retour invalide.');
  }
  return url.href;
}

function protect(response: Response) {
  const headers = new Headers(response.headers);
  headers.delete('Set-Cookie');
  headers.set('Cache-Control', 'private, no-store');
  headers.set('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob:; media-src 'self' blob:; worker-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Robots-Tag', 'noindex, nofollow');
  return new Response(response.body, { status: response.status, headers });
}

async function serve(request: Request, env: Env, context: Context) {
  const url = new URL(request.url);
  const head = request.method === 'HEAD';
  const reply = (status: number, message: string, headers?: HeadersInit) => new Response(head ? null : message, { status, headers });
  if (url.origin !== workshopOrigin) return reply(404, 'Page introuvable.');
  if (!context?.access) return reply(403, 'Accès TESTv1 refusé.');

  let identity;
  try { identity = await context.access.getIdentity(); }
  catch { return reply(503, 'Vérification de la session indisponible.'); }
  if (typeof identity?.email !== 'string' || !identity.email.trim()) return reply(403, 'Accès TESTv1 refusé.');

  if (['POST', 'PUT', 'DELETE'].includes(request.method) && url.pathname.startsWith('/api/') && request.headers.get('Origin') !== url.origin) {
    return Response.json({ error: 'Origine refusée.' }, { status: 403 });
  }
  if (url.pathname === '/api/statistics') {
    return serveStatisticsAdmin(request, env.STATISTICS_DB, { requirePrivacy: true });
  }
  if (url.pathname === '/api/statistics/privacy') {
    return serveStatisticsPrivacy(request, env.STATISTICS_DB, identity.email, 'https://dday-audioguide-testv1.brandonbudia19.workers.dev');
  }
  const database = env.EDITORIAL_DRAFTS;
  const mediaStore = database && env.MEDIA_STORAGE_URL && env.MEDIA_STORAGE_KEY
    ? createCloudflareMedia(database, env.MEDIA_STORAGE_URL, env.MEDIA_STORAGE_KEY) : undefined;
  const alignmentRoute = url.pathname === '/api/alignment';
  const studioPreview = /^\/api\/studio-preview\/([a-f0-9-]{36})\/([a-z]{2})$/.exec(url.pathname);
  const studioRoute = url.pathname === '/api/studio-job' || !!studioPreview;
  const jobsRoute = url.pathname === '/api/jobs';
  const publicationRoute = ['/api/studio', '/api/activate', '/api/prepare', '/api/preview'].includes(url.pathname);
  const buildJobs = (publicationRoute || alignmentRoute || studioRoute || jobsRoute) && database && env.TESTV1_PUBLICATION_TOKEN && env.TESTV1_PREVIEW_PROTECTED === 'true' &&
      env.TESTV1_GITHUB_ACTIONS_TOKEN && codeCommit.test(env.TESTV1_WORKFLOW_COMMIT ?? '') ? createCloudflareBuildJobs(database) : undefined;
  async function dispatchBuild(id: string) {
    if (!buildJobs) return null;
    const waiting = await buildJobs.dispatching(id);
    // Existing requests (including uncertain dispatches and finished requests)
    // are observable without sending another workflow request.
    if (!waiting) return buildJobs.load(id);
    if (waiting.code_sha !== env.TESTV1_WORKFLOW_COMMIT) return waiting;
    const dispatch = createGitHubBuildDispatch(env.TESTV1_GITHUB_ACTIONS_TOKEN!);
    if (!await dispatch.verifyRepository().catch(() => false)) return waiting;
    const run = await dispatch.start(waiting).catch(() => null);
    if (run) await buildJobs.dispatched(id, run);
    // The D1 record remains pending even when GitHub's response is lost.
    // Its existing lease will mark it failed if no execution can be confirmed.
    return await buildJobs.load(id);
  }
  async function acceptedBuild(id: string, studio = false) {
    const job = await dispatchBuild(id);
    if (!job) return Response.json({ error: 'Le traitement ne peut pas être retrouvé.' }, { status: 503 });
    const details = { id: job.id, status: job.status, runId: job.run_id };
    return Response.json({ ...(studio ? { job: details } : details), dispatchConfirmed: Boolean(job.run_id) }, { status: 202 });
  }
  if (jobsRoute) {
    if (request.method !== 'GET') return reply(405, 'Méthode refusée.', { Allow: 'GET' });
    const id = url.searchParams.get('id') ?? undefined;
    if (id !== undefined && !buildId.test(id)) return Response.json({ error: 'Identification du traitement invalide.' }, { status: 400 });
    if (!buildJobs) return Response.json({ error: 'Suivi distant indisponible.' }, { status: 503 });
    return Response.json(await buildJobs.summaries(id, Boolean(mediaStore && env.TESTV1_STUDIO_ENABLED === 'true')));
  }
  if (studioRoute) {
    const fail = (status: number, error: string) => Response.json({ error }, { status });
    if (!database || !buildJobs || !mediaStore || env.TESTV1_STUDIO_ENABLED !== 'true') return fail(503, 'Génération distante indisponible.');
    const station = url.searchParams.get('station') ?? '';
    if (studioPreview) return readStudioPreview(request, studioPreview[1], station, studioPreview[2], buildJobs);
    if (request.method === 'GET' || request.method === 'DELETE') {
      const id = url.searchParams.get('id') ?? undefined;
      if (!/^\d{2}$/.test(station) || (id && !buildId.test(id)) || (request.method === 'DELETE' && !id)) {
        return fail(400, 'Identification du traitement invalide.');
      }
      if (request.method === 'GET') {
        await buildJobs.failExpired();
        await buildJobs.expireStudioPreviews();
        return Response.json({ job: studioJobView(await buildJobs.latestStudio(station, id)) });
      }
      const cancelled = await buildJobs.cancelStudio(station, id!);
      if (!cancelled) return fail(409, 'Le traitement n’est plus en cours.');
      if (cancelled.run_id) await createGitHubBuildDispatch(env.TESTV1_GITHUB_ACTIONS_TOKEN!).cancel(cancelled.run_id).catch(() => false);
      return Response.json({ cancelled: true });
    }
    if (request.method !== 'POST') return fail(405, 'Méthode refusée.');
    const body = await readPublicationCommand(request).catch(() => null);
    const selection = studioSelection(body);
    if (!selection) return fail(422, 'Sélection ou réglages du studio invalides.');
    const requestId = body?.requestId;
    if (requestId !== undefined && (typeof requestId !== 'string' || !buildId.test(requestId))) return fail(400, 'Identifiant de demande invalide.');
    if (typeof body?.revision !== 'string' || !/^[a-f0-9]{64}$/.test(body.revision)) return fail(400, 'Révision du brouillon requise.');
    if (requestId) {
      await buildJobs.failExpired();
      const previous = await buildJobs.findRequest(requestId, body.revision, selection);
      if (previous) return previous.matches ? acceptedBuild(previous.job.id, true) : fail(409, 'Cette demande correspond à un autre traitement.');
    }
    const { revision, draft } = await readSharedDraft(database) as { revision: string | null; draft: EditorialDraft | null };
    if (!draft || !revision || body?.revision !== revision) return fail(409, 'Enregistrez le brouillon actuel avant de lancer ce traitement.');
    if (!await planStudioJob(selection, draft)) return fail(422, 'Renseignez le texte des langues et champs sélectionnés.');
    await buildJobs.expireStudioPreviews();
    const job = await buildJobs.enqueueStudio(revision, env.TESTV1_WORKFLOW_COMMIT!, selection, requestId);
    if (!job) return fail(409, 'Un traitement est déjà en cours ou le brouillon a changé.');
    return acceptedBuild(job.id, true);
  }
  if (alignmentRoute) {
    const reject = (status: number, error: string) => Response.json({ error }, { status });
    if (!buildJobs || !database || !mediaStore) return reject(503, 'Génération de la synchronisation indisponible.');
    if (request.method !== 'POST' && request.method !== 'GET') return reject(405, 'Méthode refusée.');
    const value = request.method === 'POST' ? await readPublicationCommand(request).catch(() => null) : Object.fromEntries(url.searchParams);
    const selection = acousticSelection(value);
    if (!selection) return reject(400, 'Station, langue ou empreinte audio invalide.');
    const reference = request.method === 'POST' ? acousticReference(value?.reference) : null;
    if (request.method === 'POST' && !reference) return reject(422, 'Saisissez un passage par ligne, dans la limite de 3 600 octets et 900 mots.');
    const requestId = request.method === 'POST' ? value?.requestId : undefined;
    if (requestId !== undefined && (typeof requestId !== 'string' || !buildId.test(requestId))) return reject(400, 'Identifiant de demande invalide.');
    const expectedRevision = request.method === 'POST' ? value?.revision : undefined;
    if (expectedRevision !== undefined && (typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRevision))) return reject(400, 'Révision du brouillon invalide.');
    if (requestId && reference) {
      await buildJobs.failExpired();
      const previous = await buildJobs.findRequest(requestId, expectedRevision, { ...selection, ...reference });
      if (previous) return previous.matches ? acceptedBuild(previous.job.id) : reject(409, 'Cette demande correspond à un autre traitement.');
    }
    const jobId = url.searchParams.get('id') ?? undefined;
    if (request.method === 'GET' && jobId !== undefined && !buildId.test(jobId)) return reject(400, 'Identification du traitement invalide.');
    const { revision, draft } = await readSharedDraft(database) as { revision: string | null; draft: EditorialDraft | null };
    const station = draft?.stations.find(item => item.id === selection.stationId && !item.archived);
    const media = station?.media.find(item => item.kind === 'audio' && item.language === selection.language && item.sha256 === selection.audioSha256);
    if (!media || !revision) return reject(409, 'Enregistrez le MP3 proposé pour cette station et cette langue.');
    if (request.method === 'GET') {
      await buildJobs.failExpired();
      const job = await buildJobs.latestAlignment(selection, jobId);
      const input: AcousticRequest | null = job && JSON.parse(job.alignment_input);
      return Response.json({ job: job && { id: job.id, status: job.status, runId: job.run_id,
        reference: input?.reference, referenceSha256: input?.referenceSha256,
        result: job.status === 'ready' && job.alignment_result ? JSON.parse(job.alignment_result) : null } });
    }
    if (expectedRevision !== undefined && expectedRevision !== revision) return reject(409, 'Le brouillon a changé, vérifiez la station avant de relancer.');
    if (media.bytes <= 0 || media.bytes > maxAcousticBytes) return reject(422, 'Limitez le MP3 à 12 Mio et trois minutes par demande.');
    if (!reference) return reject(422, 'Saisissez un passage par ligne, dans la limite de 3 600 octets et 900 mots.');
    const track = station?.studio?.audio?.[selection.language];
    const narration = station?.studio?.narrations?.[selection.language]?.text;
    const speechReview = !!track?.speech && track.sha256 === media.sha256;
    const speechPassages = speechReview && narration && track.textSha256 === await studioTextSha256(narration)
      ? speechForAlignment(reference.reference, narration, track.speech!) : undefined;
    const job = await buildJobs.enqueueAlignment(revision, env.TESTV1_WORKFLOW_COMMIT!,
      { ...selection, ...reference, bytes: media.bytes, ...(speechReview ? { speechReview, speechPassages } : {}) }, requestId);
    if (!job) return reject(409, 'Un traitement est déjà en cours ou le brouillon a changé.');
    return acceptedBuild(job.id);
  }
  if (buildJobs && url.pathname === '/api/prepare' && request.method === 'POST') {
    const body = await readPublicationCommand(request).catch(() => null);
    if (typeof body?.revision !== 'string') return Response.json({ error: 'Révision du brouillon requise.' }, { status: 400 });
    const requestId = body?.requestId;
    if (requestId !== undefined && (typeof requestId !== 'string' || !buildId.test(requestId))) return Response.json({ error: 'Identifiant de demande invalide.' }, { status: 400 });
    const queued = await buildJobs.enqueue(body.revision, env.TESTV1_WORKFLOW_COMMIT!, requestId);
    if (!queued) return Response.json({ error: 'Brouillon modifié ou préparation d’un aperçu déjà en cours.' }, { status: 409 });
    return acceptedBuild(queued.job.id);
  }
  const isStudio = url.pathname === '/api/studio';
  if (isStudio && buildJobs) await buildJobs.failExpired();
  const build = isStudio && buildJobs ? await buildJobs.latest() : null;
  const candidate = build?.status === 'ready' && build.public_version && build.baseline_version
    ? build : buildJobs && await buildJobs.latestReady();
  if (buildJobs && url.pathname === '/api/preview' && request.method === 'POST') {
    const body = await readPublicationCommand(request).catch(() => null);
    if (!candidate?.public_version || body?.id !== candidate.public_version) return Response.json({ error: 'Aperçu introuvable.' }, { status: 404 });
    if (!await verifiesPrivateVersion(candidate.public_version).catch(() => false)) return Response.json({ error: 'Protection de l’aperçu à vérifier.' }, { status: 503 });
    return Response.json({ url: versionPreviewUrl(candidate.public_version) });
  }
  const plan = candidate?.public_version && candidate.baseline_version
    ? { baseline: candidate.baseline_version, candidate: candidate.public_version, revision: candidate.revision }
    : publicationRoute && env.TESTV1_PUBLICATION_PLAN ? cloudflarePublicationPlan(env.TESTV1_PUBLICATION_PLAN) : undefined;
  const publication = database && publicationRoute && env.TESTV1_PUBLICATION_TOKEN
    ? createCloudflarePublication(database, plan ?? null, env.TESTV1_PUBLICATION_TOKEN) : undefined;
  if (url.pathname === '/api/draft' && request.method === 'PUT' && database) return writeSharedDraft(database, request, identity.email);
  if (request.method === 'GET' && database) {
    if (url.pathname === '/api/draft/history') return readDraftHistory(database);
    const previousRevision = /^\/api\/draft\/history\/([a-f0-9]{64})$/.exec(url.pathname)?.[1];
    if (previousRevision) return readDraftHistory(database, previousRevision);
  }
  if (publication && url.pathname === '/api/activate' && request.method === 'POST') return publication.activate(request);
  if (mediaStore && url.pathname === '/api/media' && request.method === 'POST') {
    return mediaStore.upload(request, url.searchParams.get('kind'), url.searchParams.get('repair') === '1');
  }
  if (mediaStore && url.pathname === '/api/media/usage' && request.method === 'GET') return mediaStore.usage();
  const mediaHash = /^\/api\/media\/([a-f0-9]{64})$/.exec(url.pathname)?.[1];
  if (mediaStore && mediaHash && (request.method === 'GET' || head)) {
    return await mediaStore.read(mediaHash, head ? 'HEAD' : 'GET', request.headers.get('Range')) ?? reply(404, 'Média introuvable.');
  }
  if (url.pathname === '/api/languages' || url.pathname === '/api/languages/compare') {
    const language = await editorialLanguageResponse(request, { catalog: editorialCatalog, draft: database ? (await readSharedDraft(database)).draft : null,
      readMedia: mediaStore ? (sha256) => mediaStore.read(sha256) : undefined });
    if (language) return language;
  }
  if (request.method !== 'GET' && !head) return reply(405, 'Méthode refusée.', { Allow: 'GET, HEAD' });
  if (url.pathname === '/connexion') return new Response(null, { status: 303, headers: { Location: '/' } });
  if (url.pathname === '/catalog.json') return reply(200, JSON.stringify(editorialCatalog), { 'Content-Type': 'application/json; charset=utf-8' });
  if (url.pathname === '/api/studio') {
    const subject = typeof identity.user_uuid === 'string' && identity.user_uuid ? identity.user_uuid : identity.email.trim().toLowerCase();
    const cloudflareDraftScope = createHash('sha256').update(subject).digest('hex');
    const shared = database && !head ? await readSharedDraft(database) : undefined;
    const deployment = shared && publication ? await publication.state(shared.revision).catch(() => undefined) : undefined;
    return reply(200, JSON.stringify({ enabled: !!database, cloudflareDraftScope, visitorUrl: visitorHomeUrl(env.VISITOR_HOME_URL),
      cloudflareStatistics: !!env.STATISTICS_DB,
      ...(buildJobs && mediaStore && env.TESTV1_STUDIO_ENABLED === 'true' ? { studioCapabilities: studioCapabilities() } : {}),
      ...(shared && { ...shared, cloudflareSharedDrafts: true, cloudflareMedia: !!mediaStore, versions: [], active: null, unreadable: [],
        canBuild: !!buildJobs, canListJobs: !!buildJobs, canAlign: !!(buildJobs && mediaStore), build: build ?? null, previewVersion: candidate?.public_version ?? null,
        previewRevision: candidate?.revision ?? null, canPreview: !!candidate,
        canActivate: false, ...deployment }) }),
      { 'Content-Type': 'application/json; charset=utf-8' });
  }
  const path = url.pathname === '/' ? '/index.html' : url.pathname;
  if (files.has(path)) {
    return env.ASSETS.fetch(new Request(new URL(path, url.origin), { method: request.method }));
  }
  if (media.has(url.pathname + url.search)) {
    const headers = new Headers();
    for (const name of ['Range', 'If-Range']) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    const publicMedia = new URL(visitorOrigin);
    publicMedia.pathname = url.pathname;
    publicMedia.search = url.search;
    const response = await fetch(publicMedia, { method: request.method, headers, redirect: 'manual' });
    if (response.status >= 300 && response.status < 400) return reply(502, 'Redirection inattendue du média public.');
    return response;
  }
  return reply(404, 'Page introuvable.');
}

export default {
  async fetch(request: Request, env: Env, context: Context) {
    try { return protect(await serve(request, env, context)); }
    catch { return protect(Response.json({ error: 'Service éditorial temporairement indisponible.' }, { status: 503 })); }
  },
};
