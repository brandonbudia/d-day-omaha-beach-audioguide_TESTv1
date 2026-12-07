import { randomBytes } from 'node:crypto';
import { MAX_DRAFT_BYTES, validateDraft } from './draft.mjs';
import { editorialCatalog } from './catalogue';

interface DraftStatement {
  bind(...parameters: (number | string)[]): DraftStatement;
  first<Row>(): Promise<Row | null>;
}
export interface DraftDatabase {
  prepare(query: string): DraftStatement;
}

export async function readSharedDraft(database: DraftDatabase) {
  const row = await database.prepare('SELECT revision, draft FROM editorial_draft WHERE slot = 1')
    .first<{ revision: string; draft: string }>();
  return row ? { revision: row.revision, draft: JSON.parse(row.draft) as ReturnType<typeof validateDraft> }
    : { revision: null, draft: null };
}

class DraftRequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function boundedBody(request: Request) {
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new DraftRequestError(415, 'Format JSON attendu.');
  }
  const reader = request.body?.getReader();
  if (!reader) throw new DraftRequestError(400, 'Brouillon absent.');
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_DRAFT_BYTES + 256) throw new DraftRequestError(413, 'Brouillon trop volumineux.');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new DraftRequestError(400, 'Brouillon JSON invalide.'); }
}

export async function writeSharedDraft(database: DraftDatabase, request: Request) {
  try {
    const body = await boundedBody(request);
    const expected = body?.revision;
    if (expected !== null && (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected))) {
      throw new DraftRequestError(400, 'Révision du brouillon invalide.');
    }
    let data: string;
    try { data = JSON.stringify(validateDraft(body.draft, editorialCatalog)); }
    catch (error) { throw new DraftRequestError(422, error instanceof Error ? error.message : 'Brouillon invalide.'); }
    if (Buffer.byteLength(data) > MAX_DRAFT_BYTES) throw new DraftRequestError(413, 'Brouillon trop volumineux.');
    const revision = randomBytes(32).toString('hex');
    const update = expected === null
      ? database.prepare('INSERT INTO editorial_draft (slot, revision, draft) VALUES (1, ?, ?) ON CONFLICT(slot) DO NOTHING RETURNING revision').bind(revision, data)
      : database.prepare('UPDATE editorial_draft SET revision = ?, draft = ? WHERE slot = 1 AND revision = ? RETURNING revision').bind(revision, data, expected);
    const saved = await update.first<{ revision: string }>();
    if (!saved) throw new DraftRequestError(409, 'Le brouillon a changé sur un autre poste. Exportez votre travail avant de recharger.');
    return Response.json(saved);
  } catch (error) {
    if (!(error instanceof DraftRequestError)) throw error;
    return Response.json({ error: error.message }, { status: error.status });
  }
}
