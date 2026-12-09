import { createHash } from 'node:crypto';
import { editorialCatalog } from './catalogue';
import { editorialLanguageResponse } from './language-api';
import { readSharedDraft, writeSharedDraft, type DraftDatabase } from './d1-draft';
import { createCloudflareMedia } from './cloudflare-media';
import { cloudflarePublicationPlan, createCloudflarePublication, readPublicationCommand } from './cloudflare-publication';
import { codeCommit, createCloudflareBuildJobs, createGitHubBuildDispatch } from './cloudflare-build-jobs';
import { verifiesPrivateVersion, versionPreviewUrl } from './cloudflare-version-preview';

const workshopOrigin = 'https://dday-editorial-testv1.brandonbudia19.workers.dev';
const visitorOrigin = 'https://dday-audioguide-testv1.brandonbudia19.workers.dev';
const files = new Set(['/index.html', '/editor.css', '/editor.mjs', '/draft.mjs', '/media.mjs', '/language-editor.mjs']);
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

  if ((request.method === 'POST' || request.method === 'PUT') && url.pathname.startsWith('/api/') && request.headers.get('Origin') !== url.origin) {
    return Response.json({ error: 'Origine refusée.' }, { status: 403 });
  }
  const database = env.EDITORIAL_DRAFTS;
  const mediaStore = database && env.MEDIA_STORAGE_URL && env.MEDIA_STORAGE_KEY
    ? createCloudflareMedia(database, env.MEDIA_STORAGE_URL, env.MEDIA_STORAGE_KEY) : undefined;
  const publicationRoute = ['/api/studio', '/api/activate', '/api/prepare', '/api/preview'].includes(url.pathname);
  const buildJobs = publicationRoute && database && env.TESTV1_PUBLICATION_TOKEN && env.TESTV1_PREVIEW_PROTECTED === 'true' &&
      env.TESTV1_GITHUB_ACTIONS_TOKEN && codeCommit.test(env.TESTV1_WORKFLOW_COMMIT ?? '') ? createCloudflareBuildJobs(database) : undefined;
  if (buildJobs && url.pathname === '/api/prepare' && request.method === 'POST') {
    const body = await readPublicationCommand(request).catch(() => null);
    if (typeof body?.revision !== 'string') return Response.json({ error: 'Révision du brouillon requise.' }, { status: 400 });
    const dispatch = createGitHubBuildDispatch(env.TESTV1_GITHUB_ACTIONS_TOKEN!);
    const queued = await buildJobs.enqueue(body.revision, env.TESTV1_WORKFLOW_COMMIT!);
    if (!queued) return Response.json({ error: 'Brouillon modifié ou compilation déjà en cours.' }, { status: 409 });
    const waiting = await buildJobs.dispatching(queued.job.id);
    if (waiting) {
      if (!await dispatch.verifyRepository().catch(() => false)) {
        return Response.json({ error: 'Impossible de confirmer le périmètre GitHub TESTv1 public.' }, { status: 503 });
      }
      const run = await dispatch.start(waiting).catch(() => null);
      if (run) await buildJobs.dispatched(waiting.id, run);
    }
    return Response.json({ id: queued.job.id }, { status: 202 });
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
  const publication = database && plan && env.TESTV1_PUBLICATION_TOKEN
    ? createCloudflarePublication(database, plan, env.TESTV1_PUBLICATION_TOKEN) : undefined;
  if (url.pathname === '/api/draft' && request.method === 'PUT' && database) return writeSharedDraft(database, request);
  if (publication && url.pathname === '/api/activate' && request.method === 'POST') return publication.activate(request);
  if (mediaStore && url.pathname === '/api/media' && request.method === 'POST') return mediaStore.upload(request, url.searchParams.get('kind'));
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
      ...(shared && { ...shared, cloudflareSharedDrafts: true, cloudflareMedia: !!mediaStore, versions: [], active: null, unreadable: [],
        canBuild: !!buildJobs, build: build ?? null, previewVersion: candidate?.public_version ?? null, canPreview: !!candidate,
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
