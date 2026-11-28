import type { EditorialSession } from './access';
import { MAX_DRAFT_BYTES } from './draft.mjs';
import { inspectMedia } from './media.mjs';
import { EditorialDraftConflict } from './workspace';

export const EDITORIAL_MEDIA_BUCKET = 'dday-editorial-private';
const workspacePattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const shaPattern = /^[a-f0-9]{64}$/;
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const types = new Map([
  ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['webp', 'image/webp'], ['mp3', 'audio/mpeg'],
]);
const extensions = new Map([
  ['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/webp', 'webp'], ['audio/mpeg', 'mp3'],
]);

type MediaInput = { kind: 'image' | 'audio'; name: string; bytes: number };
type MediaMetadata = { name: string; mime: string; bytes: number; sha256: string };
type JsonRecord = Record<string, unknown>;
type Credentials = { subject: string; sessionId: string; expiresAt: number };
type SupabaseConfig = {
  url: string;
  publishableKey: string;
  secretKey: string;
  workspaceId: string;
  fetch?: typeof globalThis.fetch;
};

export class SupabaseEditorialError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'SupabaseEditorialError';
  }
}

function record(value: unknown): value is JsonRecord {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function credentials(token: string): Credentials | null {
  if (typeof token !== 'string' || token.length > 16_384 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return null;
  try {
    const claims: unknown = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    if (!record(claims) || typeof claims.sub !== 'string' || !uuidPattern.test(claims.sub) ||
        typeof claims.session_id !== 'string' || !uuidPattern.test(claims.session_id) || claims.role !== 'authenticated' ||
        typeof claims.exp !== 'number' || !Number.isSafeInteger(claims.exp)) return null;
    const expiresAt = claims.exp * 1000;
    return expiresAt > Date.now() && expiresAt <= 8.64e15 ? { subject: claims.sub, sessionId: claims.session_id, expiresAt } : null;
  } catch { return null; }
}

function mediaType({ kind, name, bytes }: MediaInput) {
  const extension = typeof name === 'string' ? /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase() : undefined;
  const mime = extension && types.get(extension);
  if ((kind !== 'image' && kind !== 'audio') || !mime?.startsWith(`${kind}/`) || !name.trim() || name.length > 255 ||
      /[/\\\u0000-\u001f\u007f]/u.test(name) || !Number.isSafeInteger(bytes) || bytes <= 0 ||
      bytes > (kind === 'image' ? 10 : 30) * 1024 ** 2) {
    throw new SupabaseEditorialError(422, 'Le nom, le format ou la taille du média est invalide.');
  }
  return mime;
}

async function readExact(response: Response, length: number) {
  if (Number(response.headers.get('content-length')) > length || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new SupabaseEditorialError(422, 'Le média reçu ne correspond pas à la taille annoncée.');
  }
  const bytes = new ArrayBuffer(length);
  const reader = response.body.getReader();
  let offset = 0;
  try {
    const view = new Uint8Array(bytes);
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length > length - offset) throw new SupabaseEditorialError(422, 'Le média reçu ne correspond pas à la taille annoncée.');
      view.set(value, offset);
      offset += value.length;
    }
    if (offset === length) return bytes;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  throw new SupabaseEditorialError(422, 'Le média reçu ne correspond pas à la taille annoncée.');
}

export function createSupabaseEditorial(config: SupabaseConfig) {
  const origin = new URL(config.url);
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash ||
      !workspacePattern.test(config.workspaceId) || !config.publishableKey || !config.secretKey || config.publishableKey === config.secretKey) {
    throw new Error('Configuration Supabase éditoriale invalide.');
  }
  const send = config.fetch ?? globalThis.fetch;
  const service = new Headers({ apikey: config.secretKey });
  if (!config.secretKey.startsWith('sb_secret_')) service.set('Authorization', `Bearer ${config.secretKey}`);
  const workspaceId = config.workspaceId;

  async function call(path: string, init: RequestInit, timeoutMs = 10_000) {
    try {
      return await send(new URL(path, origin), { ...init, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new SupabaseEditorialError(503, 'Le service éditorial distant est indisponible.');
    }
  }

  async function json(response: Response): Promise<unknown> {
    try { return await response.json(); }
    catch { throw new SupabaseEditorialError(503, 'Le service éditorial distant a renvoyé une réponse invalide.'); }
  }

  async function rpc(name: string, body: JsonRecord): Promise<JsonRecord> {
    const headers = new Headers(service);
    headers.set('Content-Type', 'application/json');
    const response = await call(`/rest/v1/rpc/dday_editorial_${name}`, { method: 'POST', headers, body: JSON.stringify(body) });
    if (response.status === 401 || response.status === 403) throw new SupabaseEditorialError(403, 'Accès éditorial refusé.');
    if (response.status === 429) throw new SupabaseEditorialError(429, 'Trop d’opérations éditoriales. Réessayez plus tard.');
    if (!response.ok) throw new SupabaseEditorialError(503, 'Le stockage éditorial distant est indisponible.');
    const result = await json(response);
    if (!record(result)) throw new SupabaseEditorialError(503, 'Le stockage éditorial distant a renvoyé une réponse invalide.');
    return result;
  }

  async function authenticate(token: string) {
    const decoded = credentials(token);
    if (!decoded) return null;
    const response = await call('/auth/v1/user', {
      method: 'GET', headers: { apikey: config.publishableKey, Authorization: `Bearer ${token}` },
    });
    if (response.status === 400 || response.status === 401 || response.status === 403) return null;
    if (!response.ok) throw new SupabaseEditorialError(503, 'La vérification de session est indisponible.');
    const user = await json(response);
    if (!record(user) || user.id !== decoded.subject || user.is_anonymous === true || decoded.expiresAt <= Date.now()) return null;
    return {
      p_workspace: workspaceId, p_subject: decoded.subject, p_session: decoded.sessionId,
      p_expires_at: new Date(decoded.expiresAt).toISOString(),
    };
  }

  async function resolveToken(token: string): Promise<EditorialSession | null> {
    const trusted = await authenticate(token);
    if (!trusted) return null;
    const membership = await rpc('session', trusted);
    if (membership.active !== true) return null;
    const role = membership.role === 'editor' || membership.role === 'administrator' ? membership.role : undefined;
    return { subject: trusted.p_subject, workspace: workspaceId, role, expiresAt: Date.parse(trusted.p_expires_at) };
  }

  async function canPublish(subject: string) {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(subject)) return false;
    return (await rpc('can_publish', { p_workspace: workspaceId, p_subject: subject })).allowed === true;
  }

  function workspace(token: string) {
    async function owner() {
      const trusted = await authenticate(token);
      if (!trusted) throw new SupabaseEditorialError(401, 'Votre session a expiré ou est révoquée.');
      return trusted;
    }

    return {
      async readDraft() {
        const result = await rpc('read_draft', await owner());
        if (result.revision === null && result.draft === null) return { revision: null, draft: null };
        if (typeof result.revision !== 'string' || !shaPattern.test(result.revision) || !record(result.draft)) {
          throw new SupabaseEditorialError(503, 'Le brouillon distant a renvoyé un format invalide.');
        }
        return { revision: result.revision, draft: result.draft };
      },

      async saveDraft(draft: unknown, expectedRevision: string | null) {
        if (!record(draft) || Buffer.byteLength(JSON.stringify(draft)) > MAX_DRAFT_BYTES ||
            (expectedRevision !== null && (typeof expectedRevision !== 'string' || !shaPattern.test(expectedRevision)))) {
          throw new SupabaseEditorialError(422, 'Le brouillon ou sa révision est invalide.');
        }
        const result = await rpc('save_draft', { ...await owner(), p_draft: draft, p_expected: expectedRevision });
        if (result.invalid === true) throw new SupabaseEditorialError(422, 'Le brouillon ou sa révision est invalide.');
        const { revision } = result;
        if (revision !== null && (typeof revision !== 'string' || !shaPattern.test(revision))) {
          throw new SupabaseEditorialError(503, 'La révision distante renvoyée est invalide.');
        }
        if (result.conflict === true) throw new EditorialDraftConflict(revision as string | null);
        if (typeof revision !== 'string') throw new SupabaseEditorialError(503, 'La révision distante renvoyée est invalide.');
        return { revision };
      },

      async createMediaUpload(input: MediaInput) {
        const mime = mediaType(input);
        const ticket = await rpc('issue_upload', {
          ...await owner(), p_kind: input.kind, p_name: input.name, p_mime: mime, p_bytes: input.bytes,
        });
        if (ticket.limit === true) throw new SupabaseEditorialError(429, 'Le quota d’envoi temporaire est atteint.');
        if (ticket.invalid === true) throw new SupabaseEditorialError(422, 'Le fichier proposé est invalide.');
        const { id, expiresAt } = ticket;
        if (typeof id !== 'string' || !uuidPattern.test(id) || typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt))) {
          throw new SupabaseEditorialError(503, 'Le service d’envoi a renvoyé une autorisation invalide.');
        }
        const path = `/storage/v1/object/upload/sign/${EDITORIAL_MEDIA_BUCKET}/${workspaceId}/incoming/${id}`;
        const headers = new Headers(service);
        headers.set('Content-Type', 'application/json');
        const response = await call(path, { method: 'POST', headers, body: '{}' });
        if (!response.ok) throw new SupabaseEditorialError(503, 'L’autorisation d’envoi est indisponible.');
        const signed = await json(response);
        if (!record(signed) || typeof signed.url !== 'string') throw new SupabaseEditorialError(503, 'L’autorisation d’envoi est invalide.');
        const url = new URL(signed.url.startsWith('/object/') ? `/storage/v1${signed.url}` : signed.url, origin);
        if (url.origin !== origin.origin || url.pathname !== path || !url.searchParams.get('token') || url.hash || url.username || url.password) {
          throw new SupabaseEditorialError(503, 'L’autorisation d’envoi est invalide.');
        }
        return { id, url: url.href, mime, expiresAt };
      },

      async finishMediaUpload(id: string): Promise<MediaMetadata> {
        if (typeof id !== 'string' || !uuidPattern.test(id)) throw new SupabaseEditorialError(400, 'Identifiant d’envoi invalide.');
        const trusted = await owner();
        const ticket = await rpc('read_upload', { ...trusted, p_id: id });
        if (ticket.missing === true) throw new SupabaseEditorialError(404, 'Envoi temporaire introuvable ou expiré.');
        const { name, kind, bytes, mime } = ticket;
        if (typeof name !== 'string' || typeof bytes !== 'number' || (kind !== 'image' && kind !== 'audio') || mediaType({ name, kind, bytes }) !== mime) {
          throw new SupabaseEditorialError(503, 'Le fichier temporaire a des métadonnées invalides.');
        }
        if (typeof ticket.sha256 === 'string' && shaPattern.test(ticket.sha256)) return { name, mime, bytes, sha256: ticket.sha256 } as MediaMetadata;
        const temporary = `${workspaceId}/incoming/${id}`;
        const response = await call(`/storage/v1/object/authenticated/${EDITORIAL_MEDIA_BUCKET}/${temporary}`, { method: 'GET', headers: service }, 60_000);
        if (response.status === 404 || response.status === 400) throw new SupabaseEditorialError(404, 'Le média envoyé est absent.');
        if (!response.ok) throw new SupabaseEditorialError(503, 'Impossible de relire le média envoyé.');
        const payload = await readExact(response, bytes);
        let verified: MediaMetadata;
        try { verified = await inspectMedia({ name, size: bytes, arrayBuffer: async () => payload }, kind); }
        catch (error) { throw new SupabaseEditorialError(422, error instanceof Error ? error.message : 'Média invalide.'); }
        if (verified.mime !== mime || !shaPattern.test(verified.sha256)) throw new SupabaseEditorialError(422, 'Le type du média reçu diffère du format annoncé.');

        const finalPath = `${workspaceId}/media/${verified.sha256}.${extensions.get(verified.mime)}`;
        const headers = new Headers(service);
        headers.set('Content-Type', verified.mime);
        headers.set('x-upsert', 'false');
        const saved = await call(`/storage/v1/object/${EDITORIAL_MEDIA_BUCKET}/${finalPath}`, { method: 'POST', headers, body: payload }, 60_000);
        if (!saved.ok) {
          if (saved.status !== 409 && saved.status !== 400) throw new SupabaseEditorialError(503, 'Le stockage définitif du média est indisponible.');
          const existing = await call(`/storage/v1/object/authenticated/${EDITORIAL_MEDIA_BUCKET}/${finalPath}`, { method: 'GET', headers: service }, 60_000);
          if (!existing.ok) throw new SupabaseEditorialError(503, 'Le stockage définitif du média est indisponible.');
          const previous = await readExact(existing, bytes);
          if (!Buffer.from(payload).equals(Buffer.from(previous))) throw new SupabaseEditorialError(409, 'Un autre contenu existe à cette adresse.');
        }
        const registered = await rpc('finish_upload', { ...trusted, p_id: id, p_sha256: verified.sha256 });
        if (registered.missing === true) throw new SupabaseEditorialError(404, 'L’autorisation d’envoi a expiré.');
        if (registered.verified !== true) throw new SupabaseEditorialError(409, 'Le média n’a pas pu être associé à cet envoi.');
        return verified;
      },

      async readMedia(sha256: string, { method = 'GET', range }: { method?: 'GET' | 'HEAD'; range?: string } = {}) {
        if (typeof sha256 !== 'string' || !shaPattern.test(sha256)) return null;
        const media = await rpc('read_media', { ...await owner(), p_sha256: sha256 });
        if (media.missing === true) return null;
        const extension = typeof media.mime === 'string' && extensions.get(media.mime);
        if (!extension) throw new SupabaseEditorialError(503, 'Le type du média stocké est invalide.');
        const headers = new Headers(service);
        if (range) headers.set('Range', range);
        const response = await call(`/storage/v1/object/authenticated/${EDITORIAL_MEDIA_BUCKET}/${workspaceId}/media/${sha256}.${extension}`, { method, headers }, 60_000);
        if (response.status === 404 || response.status === 400) return null;
        if (!response.ok && response.status !== 416) throw new SupabaseEditorialError(503, 'Le stockage de médias est indisponible.');
        return response;
      },
    };
  }

  return { resolveToken, workspace, canPublish };
}
