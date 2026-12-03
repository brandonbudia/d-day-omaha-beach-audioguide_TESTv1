import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { editorialPermission, type EditorialSession, type ResolveEditorialSession } from './access';
import { MAX_DRAFT_BYTES, validateDraft } from './draft.mjs';
import { createEditorialReleases, ReleaseConflict, ReleaseInvalid, type CandidateBuilder, type EditorialDraft } from './releases';
import { createEditorialWorkspace, EditorialDraftConflict, EditorialWorkspaceBusy } from './workspace';
import { editorialSessionToken } from './session';
import { RemotePublicationAccessError, RemotePublicationConflict, RemotePublicationInvalid, type createRemotePublication } from './remote-publication';
import { SupabaseEditorialError } from './supabase';
import type { PublicationFiles } from './vercel-staging';
import { handleEditorialLanguages } from './language-api';
import { createReadStream } from 'node:fs';
import { inspectEditorialMp3 } from './audio-duration';

export type EditorialPublisher = Pick<ReturnType<typeof createRemotePublication>, 'read' | 'request' | 'cancel'>;
export type EditorialPublicationRunner = EditorialPublisher & Pick<ReturnType<typeof createRemotePublication>, 'step'>;

const mediaLimit = 30 * 1024 * 1024;

export interface RemoteEditorialWorkspace {
  readDraft(): Promise<{ draft: unknown; revision: string | null }>;
  saveDraft(draft: EditorialDraft, expectedRevision: string | null): Promise<{ revision: string }>;
  createMediaUpload(input: { kind: 'image' | 'audio'; name: string; bytes: number }): Promise<{ id: string; url: string; mime: string; expiresAt: unknown }>;
  finishMediaUpload(id: string): Promise<{ name: string; mime: string; bytes: number; sha256: string }>;
  readMedia(sha256: string, options?: { method?: 'GET' | 'HEAD'; range?: string }): Promise<Response | null>;
}

class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

async function body(request: IncomingMessage, limit: number) {
  if (Number(request.headers['content-length']) > limit) throw new RequestError(413, 'Le fichier est trop volumineux.');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new RequestError(413, 'Le fichier est trop volumineux.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function jsonBody(request: IncomingMessage) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') throw new RequestError(415, 'Format JSON attendu.');
  const bytes = await body(request, MAX_DRAFT_BYTES + 256);
  let value: unknown;
  try { value = JSON.parse(bytes.toString('utf8')); }
  catch { throw new RequestError(400, 'Contenu JSON illisible.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RequestError(400, 'Objet JSON attendu.');
  return value as Record<string, unknown>;
}

function revision(value: unknown) {
  if (value !== null && (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value))) throw new RequestError(400, 'Révision invalide.');
  return value as string | null;
}

export async function createEditorialApi({
  directory, catalog, build, getCodeRevision, authorize, workspaceId = 'museum', preview, privatePreview, serveMedia, remoteWorkspace,
  publisher: injectedPublisher, configurePublication, onPublicationRunner, protectedLocalPreview = false, demo = false, visitorUrl, exclusiveHostedWorkspace,
}: {
  directory: string;
  catalog: Parameters<typeof handleEditorialLanguages>[2]['catalog'];
  build: CandidateBuilder;
  getCodeRevision: () => Promise<string>;
  authorize?: ResolveEditorialSession;
  workspaceId?: string;
  remoteWorkspace?: (token: string) => RemoteEditorialWorkspace;
  publisher?: EditorialPublisher;
  configurePublication?: (readRelease: (id: string) => Promise<PublicationFiles>) => EditorialPublicationRunner;
  onPublicationRunner?: (runner: EditorialPublicationRunner) => void;
  preview: (id: string, output: string, files: string[]) => Promise<string>;
  protectedLocalPreview?: boolean;
  demo?: boolean;
  visitorUrl?: string;
  exclusiveHostedWorkspace?: boolean;
  privatePreview?: (token: string, output: string, files: string[]) => string;
  serveMedia: (request: IncomingMessage, response: ServerResponse, path: string, mime: string) => Promise<void>;
}) {
  const workspace = await createEditorialWorkspace(directory);
  const localOperator: EditorialSession = { subject: 'poste-local', workspace: workspaceId, role: 'administrator', expiresAt: Number.MAX_SAFE_INTEGER };
  const releases = await createEditorialReleases(directory, {
    build, getCodeRevision, lookupMedia: workspace.getMediaPath, exclusiveHostedWorkspace,
  });
  const runner = configurePublication?.(async (id) => {
    const { release, outputDirectory } = await releases.verifyRelease(id);
    return { outputDirectory, files: release.files };
  });
  if (runner) onPublicationRunner?.(runner);
  const publisher = runner ?? injectedPublisher;
  let uploading = false;
  let inspectingAudio = false;

  const checkedDraft = (raw: unknown): EditorialDraft => {
    try { return validateDraft(raw, catalog); }
    catch (error) { throw new RequestError(422, (error as Error).message); }
  };

  async function readCurrent(store: Pick<RemoteEditorialWorkspace, 'readDraft'>, expected: unknown) {
    const { draft, revision: current } = await store.readDraft();
    if (revision(expected) !== current) throw new RequestError(409, 'Le brouillon a changé. Rechargez son état avant de continuer.');
    if (!draft) throw new RequestError(409, 'Enregistrez un brouillon avant la vérification.');
    return checkedDraft(draft);
  }

  async function stageRemoteMedia(store: RemoteEditorialWorkspace, draft: EditorialDraft) {
    const staged = new Set<string>();
    for (const station of draft.stations) for (const proposal of station.media) {
      if (staged.has(proposal.sha256)) continue;
      const response = await store.readMedia(proposal.sha256);
      if (!response?.ok || !response.body) throw new RequestError(422, 'Un média privé référencé par le brouillon est indisponible.');
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > proposal.bytes || size > mediaLimit) throw new RequestError(422, 'Un média privé dépasse sa taille déclarée.');
          chunks.push(value);
        }
      } finally { await reader.cancel().catch(() => undefined); }
      const payload = Uint8Array.from(Buffer.concat(chunks, size));
      const validated = await workspace.saveMedia({ name: proposal.name, size, arrayBuffer: async () => payload.buffer }, proposal.kind);
      if (validated.sha256 !== proposal.sha256 || validated.bytes !== proposal.bytes || validated.mime !== proposal.mime) {
        throw new RequestError(422, 'Les octets d’un média privé ne correspondent pas au brouillon.');
      }
      staged.add(proposal.sha256);
    }
  }

  return async function api(request: IncomingMessage, response: ServerResponse, origin: string) {
    try {
      const path = request.url ?? '';
      const method = request.method;
      const mutation = method === 'POST' || method === 'PUT';
      if (mutation && (request.headers.origin !== origin || request.headers['sec-fetch-site'] === 'cross-site')) {
        throw new RequestError(403, 'Cette opération doit être demandée depuis l’atelier.');
      }
      let session: EditorialSession | null;
      try { session = authorize ? await authorize(request) : localOperator; }
      catch { throw new RequestError(503, 'La vérification de session est indisponible.'); }
      const right = editorialPermission(session, path === '/api/activate' ? 'activate' : 'edit', workspaceId);
      if (right !== 200) throw new RequestError(right, 'Accès à l’atelier refusé.');
      const token = remoteWorkspace ? editorialSessionToken(request) : null;
      if (remoteWorkspace && !token) throw new RequestError(401, 'Reconnectez-vous à l’atelier.');
      const remote = remoteWorkspace && token ? remoteWorkspace(token) : null;
      const store = remote ?? workspace;

      if ((path.startsWith('/api/languages?') && method === 'GET') || (path === '/api/languages/compare' && method === 'POST')) {
        const { draft } = await store.readDraft();
        await handleEditorialLanguages(request, response, {
          catalog, draft: draft ? checkedDraft(draft) : null,
          readMedia: async (sha256) => {
            if (remote) return remote.readMedia(sha256);
            const media = await workspace.getMediaPath(sha256);
            return media ? new Response(Readable.toWeb(createReadStream(media.path)) as ReadableStream) : null;
          },
        });
        return;
      }

      if (path === '/api/studio' && method === 'GET') {
        return json(response, 200, { ...await store.readDraft(), ...await releases.list(), remote: !!remote, demo, visitorUrl, canPreview: !authorize || !!privatePreview || protectedLocalPreview,
          canActivate: (!remote || !!publisher) && session?.role === 'administrator',
          publication: remote && publisher ? await publisher.read(session) : undefined });
      }
      if (path === '/api/draft' && method === 'PUT') {
        const input = await jsonBody(request);
        return json(response, 200, await store.saveDraft(checkedDraft(input.draft), revision(input.revision)));
      }
      if (method === 'POST' && (path === '/api/validate' || path === '/api/prepare')) {
        const input = await jsonBody(request);
        const draft = await readCurrent(store, input.revision);
        if (remote) await stageRemoteMedia(remote, draft);
        if (path === '/api/validate') return json(response, 200, await releases.validate(draft));
        const publicPredecessor = remote && publisher ? (await publisher.read(session)).active?.releaseId ?? null : undefined;
        return json(response, 200, { id: await releases.prepare(draft, publicPredecessor) });
      }
      if (path === '/api/activate' && method === 'POST') {
        if (remote && !publisher) throw new RequestError(501, 'La publication distante nécessite une destination activée.');
        const input = await jsonBody(request);
        if (typeof input.id !== 'string') throw new RequestError(400, 'Version invalide.');
        if (remote && publisher) {
          if (input.kind !== 'restore' && input.kind !== 'publish') throw new RequestError(400, 'Opération de version invalide.');
          if (typeof input.generation !== 'number' || typeof input.key !== 'string') throw new RequestError(400, 'Demande de version invalide.');
          if (input.kind === 'publish') await releases.verifyRelease(input.id);
          const job = await publisher.request(session, { kind: input.kind, releaseId: input.id, expectedActive: revision(input.active), expectedGeneration: input.generation, idempotencyKey: input.key });
          return json(response, 202, { id: job.id, status: job.status });
        }
        return json(response, 200, await releases.activate(input.id, revision(input.active)));
      }
      if (remote && publisher && path === '/api/publication/cancel' && method === 'POST') {
        const { id } = await jsonBody(request);
        if (typeof id !== 'string') throw new RequestError(400, 'Demande de version invalide.');
        const job = await publisher.cancel(session, id);
        return json(response, 200, { id: job.id, status: job.status });
      }
      if (path === '/api/preview' && method === 'POST') {
        if (authorize && !protectedLocalPreview && !(privatePreview && token)) throw new RequestError(501, 'L’aperçu de session partagée nécessite une origine privée configurée.');
        const input = await jsonBody(request);
        if (typeof input.id !== 'string') throw new RequestError(400, 'Version invalide.');
        const { release, outputDirectory } = await releases.verifyRelease(input.id);
        const files = release.files.map(({ path }) => path);
        return json(response, 200, { url: privatePreview && token ? privatePreview(token, outputDirectory, files) : await preview(release.id, outputDirectory, files) });
      }
      if (remote && path === '/api/media/upload' && method === 'POST') {
        const input = await jsonBody(request);
        const { kind, name, bytes } = input;
        if ((kind !== 'image' && kind !== 'audio') || typeof name !== 'string' || !name || name.length > 255 ||
          typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > (kind === 'image' ? 10 * 1024 * 1024 : mediaLimit)) {
          throw new RequestError(422, 'Nom, type ou taille du média invalide.');
        }
        return json(response, 200, await remote.createMediaUpload({ kind, name, bytes }));
      }
      if (remote && path === '/api/media/finish' && method === 'POST') {
        const { id } = await jsonBody(request);
        if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw new RequestError(400, 'Transfert inconnu.');
        return json(response, 200, await remote.finishMediaUpload(id));
      }
      if (path === '/api/media/inspect-audio' && method === 'POST') {
        const { sha256 } = await jsonBody(request);
        if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) throw new RequestError(400, 'Empreinte audio invalide.');
        if (inspectingAudio) throw new RequestError(429, 'Attendez la fin du décodage en cours.');
        inspectingAudio = true;
        try {
          const upstream = remote ? await remote.readMedia(sha256) : null;
          const media = remote ? null : await workspace.getMediaPath(sha256);
          const source = media?.mime === 'audio/mpeg' ? createReadStream(media.path) : upstream?.ok && upstream.body &&
            upstream.headers.get('content-type')?.split(';')[0] === 'audio/mpeg' ? Readable.from(upstream.body) : null;
          if (!source) {
            await upstream?.body?.cancel();
            throw new RequestError(404, 'MP3 vérifié introuvable.');
          }
          const chunks: Buffer[] = [];
          let bytes = 0;
          for await (const chunk of source) {
            bytes += chunk.length;
            if (bytes > mediaLimit) throw new RequestError(413, 'Le fichier est trop volumineux.');
            chunks.push(Buffer.from(chunk));
          }
          const result = await inspectEditorialMp3(Buffer.concat(chunks, bytes)).catch(() => null);
          if (result?.sha256 !== sha256) throw new RequestError(422, 'Durée indépendante indisponible. Vérifiez que le fichier se décode entièrement.');
          return json(response, 200, result);
        } finally { inspectingAudio = false; }
      }
      if (!remote && (path === '/api/media?kind=image' || path === '/api/media?kind=audio') && method === 'POST') {
        if (request.headers['content-type'] !== 'application/octet-stream') throw new RequestError(415, 'Fichier binaire attendu.');
        const encodedName = request.headers['x-editorial-file'];
        if (typeof encodedName !== 'string' || encodedName.length > 2048) throw new RequestError(400, 'Nom du fichier invalide.');
        let name: string;
        try { name = decodeURIComponent(encodedName); }
        catch { throw new RequestError(400, 'Nom du fichier invalide.'); }
        if (uploading) throw new RequestError(409, 'Un fichier est déjà en cours de vérification.');
        uploading = true;
        try {
          const kind = path.endsWith('image') ? 'image' : 'audio';
          const bytes = await body(request, kind === 'image' ? 10 * 1024 * 1024 : mediaLimit);
          const file = { name, size: bytes.length, async arrayBuffer() {
            const { buffer, byteOffset, byteLength } = bytes;
            if (buffer instanceof ArrayBuffer && byteOffset === 0 && byteLength === buffer.byteLength) return buffer;
            return new Uint8Array(bytes).buffer;
          } };
          try { return json(response, 200, await workspace.saveMedia(file, kind)); }
          catch (error) {
            if ('code' in (error as Error)) throw error;
            throw new RequestError(422, (error as Error).message);
          }
        } finally { uploading = false; }
      }
      const media = /^\/api\/media\/([a-f0-9]{64})$/.exec(path);
      if (media && (method === 'GET' || method === 'HEAD')) {
        if (remote) {
          const upstream = await remote.readMedia(media[1], { method, range: request.headers.range });
          if (!upstream) throw new RequestError(404, 'Fichier vérifié introuvable.');
          if (![200, 206, 416].includes(upstream.status)) throw new RequestError(502, 'Stockage privé temporairement indisponible.');
          for (const name of ['content-type', 'content-range', 'content-length', 'accept-ranges']) {
            const value = upstream.headers.get(name);
            if (value) response.setHeader(name, value);
          }
          response.writeHead(upstream.status);
          if (method === 'HEAD' || !upstream.body) response.end();
          else await pipeline(Readable.from(upstream.body), response);
          return;
        }
        const file = await workspace.getMediaPath(media[1]);
        if (!file) throw new RequestError(404, 'Fichier vérifié introuvable.');
        return await serveMedia(request, response, file.path, file.mime);
      }
      throw new RequestError(404, 'Action inconnue.');
    } catch (error) {
      if (response.headersSent || response.destroyed) { response.destroy(); return; }
      if (error instanceof RequestError) return json(response, error.status, { error: error.message });
      if (error instanceof EditorialDraftConflict) return json(response, 409, { error: 'Le brouillon a été modifié ailleurs. Exportez votre travail avant de recharger.', revision: error.currentRevision });
      if (error instanceof EditorialWorkspaceBusy) return json(response, 423, { error: error.message });
      if (error instanceof ReleaseConflict) return json(response, 409, { error: error.message });
      if (error instanceof ReleaseInvalid) return json(response, 422, { error: error.message });
      if (error instanceof RemotePublicationAccessError || error instanceof SupabaseEditorialError) return json(response, error.status, { error: error.message });
      if (error instanceof RemotePublicationConflict) return json(response, 409, { error: error.message });
      if (error instanceof RemotePublicationInvalid) return json(response, 422, { error: error.message });
      return json(response, 500, { error: 'Opération interrompue. La dernière version active a été conservée.' });
    }
  };
}
