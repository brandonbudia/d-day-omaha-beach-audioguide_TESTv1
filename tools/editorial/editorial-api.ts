import type { IncomingMessage, ServerResponse } from 'node:http';
import { editorialPermission, type EditorialSession, type ResolveEditorialSession } from './access';
import { MAX_DRAFT_BYTES, validateDraft } from './draft.mjs';
import { createEditorialReleases, ReleaseConflict, ReleaseInvalid, type CandidateBuilder, type EditorialDraft } from './releases';
import { createEditorialWorkspace, EditorialDraftConflict, EditorialWorkspaceBusy } from './workspace';

const mediaLimit = 30 * 1024 * 1024;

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
  directory, catalog, build, getCodeRevision, authorize, workspaceId = 'museum', preview, serveMedia,
}: {
  directory: string;
  catalog: Parameters<typeof validateDraft>[1];
  build: CandidateBuilder;
  getCodeRevision: () => Promise<string>;
  authorize?: ResolveEditorialSession;
  workspaceId?: string;
  preview: (id: string, output: string, files: string[]) => Promise<string>;
  serveMedia: (request: IncomingMessage, response: ServerResponse, path: string, mime: string) => Promise<void>;
}) {
  const workspace = await createEditorialWorkspace(directory);
  const localOperator: EditorialSession = { subject: 'poste-local', workspace: workspaceId, role: 'administrator', expiresAt: Number.MAX_SAFE_INTEGER };
  const releases = await createEditorialReleases(directory, {
    build, getCodeRevision, lookupMedia: workspace.getMediaPath,
  });
  let uploading = false;

  const checkedDraft = (raw: unknown): EditorialDraft => {
    try { return validateDraft(raw, catalog); }
    catch (error) { throw new RequestError(422, (error as Error).message); }
  };

  async function readCurrent(expected: unknown) {
    const { draft, revision: current } = await workspace.readDraft();
    if (revision(expected) !== current) throw new RequestError(409, 'Le brouillon a changé. Rechargez son état avant de continuer.');
    if (!draft) throw new RequestError(409, 'Enregistrez un brouillon avant la vérification.');
    return checkedDraft(draft);
  }

  return async function api(request: IncomingMessage, response: ServerResponse, origin: string) {
    try {
      const path = request.url ?? '';
      const method = request.method;
      const mutation = method === 'POST' || method === 'PUT';
      if (mutation && (request.headers.origin !== origin || request.headers['sec-fetch-site'] === 'cross-site')) {
        throw new RequestError(403, 'Cette opération doit être demandée depuis l’atelier local.');
      }
      let session: EditorialSession | null;
      try { session = authorize ? await authorize(request) : localOperator; }
      catch { throw new RequestError(503, 'La vérification de session est indisponible.'); }
      const right = editorialPermission(session, path === '/api/activate' ? 'activate' : 'edit', workspaceId);
      if (right !== 200) throw new RequestError(right, 'Accès à l’atelier refusé.');

      if (path === '/api/studio' && method === 'GET') {
        return json(response, 200, { ...await workspace.readDraft(), ...await releases.list(), canActivate: session?.role === 'administrator' });
      }
      if (path === '/api/draft' && method === 'PUT') {
        const input = await jsonBody(request);
        return json(response, 200, await workspace.saveDraft(checkedDraft(input.draft), revision(input.revision)));
      }
      if (method === 'POST' && (path === '/api/validate' || path === '/api/prepare')) {
        const input = await jsonBody(request);
        const draft = await readCurrent(input.revision);
        if (path === '/api/validate') return json(response, 200, await releases.validate(draft));
        return json(response, 200, { id: await releases.prepare(draft) });
      }
      if (path === '/api/activate' && method === 'POST') {
        const input = await jsonBody(request);
        if (typeof input.id !== 'string') throw new RequestError(400, 'Version invalide.');
        return json(response, 200, await releases.activate(input.id, revision(input.active)));
      }
      if (path === '/api/preview' && method === 'POST') {
        if (authorize) throw new RequestError(501, 'L’aperçu de session partagée nécessite une origine privée configurée.');
        const input = await jsonBody(request);
        if (typeof input.id !== 'string') throw new RequestError(400, 'Version invalide.');
        const { release, outputDirectory } = await releases.verifyRelease(input.id);
        return json(response, 200, { url: await preview(release.id, outputDirectory, release.files.map(({ path }) => path)) });
      }
      if ((path === '/api/media?kind=image' || path === '/api/media?kind=audio') && method === 'POST') {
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
      return json(response, 500, { error: 'Opération interrompue. La dernière version active a été conservée.' });
    }
  };
}
