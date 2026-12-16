import type { DraftDatabase } from './d1-draft';
import { inspectMedia } from './media.mjs';

const bucket = 'dday-editorial-private';
const bytesBudget = 750_000_000;
const formats = new Map([['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/webp', 'webp'], ['audio/mpeg', 'mp3']]);
const fingerprint = /^[a-f0-9]{64}$/;
type StoredMedia = { sha256: string; mime: string; bytes: number; ready: number };

class MediaRequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function privateStorageOrigin(value: string) {
  const url = new URL(value);
  if (!/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(url.origin) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('URL du projet de stockage TESTv1 invalide.');
  }
  return url.origin;
}

export async function readBytes(source: Request | Response, limit: number) {
  if (Number(source.headers.get('Content-Length')) > limit) throw new MediaRequestError(413, 'Le fichier proposé est trop volumineux.');
  const reader = source.body?.getReader();
  if (!reader) throw new MediaRequestError(400, 'Le fichier proposé est absent.');
  const parts: Uint8Array<ArrayBufferLike>[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw new MediaRequestError(413, 'Le fichier proposé est trop volumineux.');
      parts.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const result = new Uint8Array(bytes);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

export function createCloudflareMedia(database: DraftDatabase, url: string, key: string, transport = fetch) {
  const origin = privateStorageOrigin(url);
  const storage = '/storage/v1/object/';
  const lookup = (hash: string) => database.prepare('SELECT sha256, mime, bytes, ready FROM editorial_media WHERE sha256 = ?')
    .bind(hash).first<StoredMedia>();
  async function upstream(path: string, init: RequestInit) {
    const storageKey = key.trim();
    const headers = new Headers(init.headers);
    if (!storageKey || /\s/.test(storageKey)) throw new MediaRequestError(503, 'La clé du stockage privé est mal configurée.');
    try {
      headers.set('apikey', storageKey);
      if (!storageKey.startsWith('sb_secret_')) headers.set('Authorization', 'Bearer ' + storageKey);
    } catch {
      throw new MediaRequestError(503, 'La clé du stockage privé est mal configurée.');
    }
    let response: Response;
    try {
      response = await transport(origin + storage + path, { ...init, headers, redirect: 'manual', signal: AbortSignal.timeout(45_000) });
    } catch {
      throw new MediaRequestError(503, 'La connexion au stockage privé a échoué.');
    }
    if (response.status >= 300 && response.status < 400) throw new MediaRequestError(503, 'Le stockage privé a renvoyé une redirection inattendue.');
    if (response.status === 401 || response.status === 403) throw new MediaRequestError(503, 'La clé du stockage privé a été refusée.');
    return response;
  }
  function objectPath(mime: string, sha256: string) {
    return `${bucket}/testv1/media/${sha256}.${formats.get(mime)}`;
  }

  return {
    async usage() {
      const row = await database.prepare(`SELECT COALESCE(SUM(bytes), 0) AS reservedBytes,
        COUNT(CASE WHEN ready = 1 THEN 1 END) AS stored,
        COUNT(CASE WHEN ready = 1 AND sha256 NOT IN (
          SELECT json_extract(m.value, '$.sha256') FROM editorial_draft d, json_each(d.draft, '$.stations') s, json_each(s.value, '$.media') m
          UNION
          SELECT json_extract(m.value, '$.sha256') FROM editorial_draft d, json_each(d.draft, '$.museum.media') m
          WHERE d.slot = 1 AND json_extract(m.value, '$.sha256') IS NOT NULL
        ) THEN 1 END) AS outsideDraft FROM editorial_media`).first<{ reservedBytes: number; stored: number; outsideDraft: number }>();
      return Response.json({ reservedBytes: row?.reservedBytes ?? 0, stored: row?.stored ?? 0,
        outsideDraft: row?.outsideDraft ?? 0, limitBytes: bytesBudget });
    },
    async upload(request: Request, kind: string | null, repair = false, maximum?: number) {
      try {
        if (kind !== 'image' && kind !== 'audio') throw new MediaRequestError(422, 'Type de média invalide.');
        if (request.headers.get('Content-Type') !== 'application/octet-stream') throw new MediaRequestError(415, 'Un fichier binaire est attendu.');
        let name: string;
        try { name = decodeURIComponent(request.headers.get('X-Editorial-File') ?? ''); }
        catch { throw new MediaRequestError(422, 'Nom de fichier invalide.'); }
        if (!name || name.length > 255) throw new MediaRequestError(422, 'Nom de fichier invalide.');
        const content = await readBytes(request, Math.min(maximum ?? Infinity, (kind === 'image' ? 10 : 30) * 1024 ** 2));
        let media;
        try { media = await inspectMedia({ name, size: content.byteLength, arrayBuffer: async () => content.buffer }, kind); }
        catch (error) { throw new MediaRequestError(422, error instanceof Error ? error.message : 'Média invalide.'); }

        const reserved = await database.prepare(`INSERT INTO editorial_media (sha256, mime, bytes)
          SELECT ?, ?, ? WHERE (SELECT COALESCE(SUM(bytes), 0) FROM editorial_media) + ? <= ?
          ON CONFLICT(sha256) DO NOTHING RETURNING sha256, mime, bytes, ready`)
          .bind(media.sha256, media.mime, media.bytes, media.bytes, bytesBudget).first<StoredMedia>() ?? await lookup(media.sha256);
        if (!reserved) throw new MediaRequestError(429, 'Le quota de stockage privé TESTv1 est atteint.');
        if (reserved.bytes !== media.bytes || reserved.mime !== media.mime) throw new MediaRequestError(409, 'Métadonnées incompatibles pour ce média.');
        if (reserved.ready && !repair) return Response.json(media);

        const path = objectPath(media.mime, media.sha256);
        const saved = await upstream(path, { method: 'POST', headers: { 'Content-Type': media.mime, 'x-upsert': 'false' }, body: content });
        if (!saved.ok) {
          if (saved.status !== 400 && saved.status !== 409) throw new MediaRequestError(503, 'Le stockage privé est temporairement indisponible.');
          const previous = await upstream('authenticated/' + path, { method: 'GET' });
          if (!previous.ok) throw new MediaRequestError(503, 'Le transfert peut être réessayé.');
          const bytes = await readBytes(previous, media.bytes);
          const existing = await inspectMedia({ name, size: bytes.byteLength, arrayBuffer: async () => bytes.buffer }, kind);
          if (existing.sha256 !== media.sha256) throw new MediaRequestError(409, 'Le média enregistré diffère du fichier proposé.');
        }
        const ready = await database.prepare('UPDATE editorial_media SET ready = 1 WHERE sha256 = ? RETURNING sha256')
          .bind(media.sha256).first<{ sha256: string }>();
        if (!ready) throw new MediaRequestError(503, 'La confirmation de l’envoi est indisponible.');
        return Response.json(media);
      } catch (error) {
        if (!(error instanceof MediaRequestError)) throw error;
        return Response.json({ error: error.message }, { status: error.status });
      }
    },
    async read(sha256: string, method: 'GET' | 'HEAD' = 'GET', range?: string | null) {
      if (!fingerprint.test(sha256)) return null;
      const media = await lookup(sha256);
      if (!media?.ready || !formats.has(media.mime)) return null;
      if (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${media.bytes}` } });
      const response = await upstream('authenticated/' + objectPath(media.mime, media.sha256), { method, headers: range ? { Range: range } : {} });
      if (response.status === 404 || response.status === 400) return null;
      if (!response.ok && response.status !== 416) throw new MediaRequestError(503, 'Le média privé est temporairement indisponible.');
      const headers = new Headers({ 'Content-Type': media.mime });
      for (const name of ['Content-Length', 'Content-Range', 'Accept-Ranges']) {
        const value = response.headers.get(name);
        if (value) headers.set(name, value);
      }
      return new Response(response.body, { status: response.status, headers });
    },
  };
}
