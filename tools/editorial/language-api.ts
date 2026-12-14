import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { loadTranscript } from '../../src/data/loadTranscript';
import { LANGUAGES, type SupportedLanguage } from '../../src/i18n/translations';
import { compareAlignment, type AlignmentInput } from './alignment';
import { inspectEncodedMp3 } from './audio-duration';
import type { editorialCatalog } from './catalogue';
import type { EditorialDraft } from './releases';

type Context = {
  catalog: typeof editorialCatalog;
  draft: EditorialDraft | null;
  readMedia?: (sha256: string) => Promise<Response | null>;
  readTranscript?: typeof loadTranscript;
};
type Station = EditorialDraft['stations'][number];
type Proposal = Station['media'][number];
const maxBodyBytes = 512 * 1024;
const maxMediaBytes = 30 * 1024 * 1024;
const hashPattern = /^[a-f0-9]{64}$/;

class LanguageRequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

async function readBody(contentType: string | null | undefined, length: string | null | undefined,
  parts: AsyncIterable<Uint8Array | string>): Promise<Record<string, unknown>> {
  if (contentType?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new LanguageRequestError(415, 'Format JSON attendu.');
  }
  if (Number(length) > maxBodyBytes) throw new LanguageRequestError(413, 'Les observations dépassent 512 Kio.');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of parts) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBodyBytes) throw new LanguageRequestError(413, 'Les observations dépassent 512 Kio.');
    chunks.push(bytes);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.concat(chunks, size).toString('utf8')); }
  catch { throw new LanguageRequestError(400, 'Contenu JSON illisible.'); }
  if (!object(parsed)) throw new LanguageRequestError(400, 'Objet JSON attendu.');
  return parsed;
}

function languageCode(value: unknown): SupportedLanguage {
  const language = LANGUAGES.find(({ code }) => code === value)?.code;
  if (!language) throw new LanguageRequestError(400, 'Langue invalide.');
  return language;
}

function identity(station: unknown, language: unknown): { stationId: string; language: SupportedLanguage } {
  if (typeof station !== 'string' || !/^(0[1-9]|[1-9][0-9])$/.test(station)) throw new LanguageRequestError(400, 'Identifiant de station invalide.');
  return { stationId: station, language: languageCode(language) };
}

function sha256(value: unknown): string {
  if (typeof value !== 'string' || !hashPattern.test(value)) throw new LanguageRequestError(400, 'Empreinte SHA-256 invalide.');
  return value;
}

function observations(value: unknown): AlignmentInput['observations'] {
  if (!object(value) || (value.mode !== 'words' && value.mode !== 'phrases') || !object(value.engine) ||
      !Array.isArray(value.items) || value.items.length > 2_000) {
    throw new LanguageRequestError(400, 'Format des observations invalide ou plus de 2 000 unités.');
  }
  const { id, version, modelRevision } = value.engine;
  const label = (entry: unknown): entry is string => typeof entry === 'string' && !!entry.trim() && entry.length <= 128;
  if (!label(id) || !label(version) || (modelRevision !== undefined && !label(modelRevision))) {
    throw new LanguageRequestError(400, 'La provenance des observations est invalide.');
  }
  const language = languageCode(value.language);
  const audioSha256 = sha256(value.audioSha256);
  const items = value.items.map((item) => {
    if (!object(item) || typeof item.text !== 'string' || !item.text.trim() || item.text.length > (value.mode === 'words' ? 200 : 4_000) ||
        (item.uncertain !== undefined && typeof item.uncertain !== 'boolean')) {
      throw new LanguageRequestError(400, 'Une observation contient du texte ou un indicateur d’incertitude invalide.');
    }
    const timing = item.timing;
    if (timing !== undefined && (!object(timing) || typeof timing.startSeconds !== 'number' || typeof timing.endSeconds !== 'number')) {
      throw new LanguageRequestError(400, 'Une observation contient des bornes invalides.');
    }
    return {
      text: item.text,
      ...(item.uncertain === undefined ? {} : { uncertain: item.uncertain as boolean }),
      ...(object(timing) ? { timing: { startSeconds: timing.startSeconds as number, endSeconds: timing.endSeconds as number } } : {}),
    };
  });
  return { mode: value.mode, language, audioSha256, engine: { id, version, ...(typeof modelRevision === 'string' ? { modelRevision } : {}) }, items };
}

function selectedStation(context: Context, stationId: string, language: SupportedLanguage) {
  const published = context.catalog.stations.find(({ id }) => id === stationId);
  const draft = context.draft?.stations.find(({ id }) => id === stationId);
  if (!published && !draft) throw new LanguageRequestError(404, 'Station introuvable.');
  return {
    publishedAudio: published?.audio.find((entry) => entry.language === language) ?? null,
    editableAudio: draft?.media.find((entry) => entry.kind === 'audio' && entry.language === language) ?? null,
    editableTranscript: draft?.transcripts?.[language] ?? null,
  };
}

async function publishedTranscript(context: Context, stationId: string, language: SupportedLanguage, audio: ReturnType<typeof selectedStation>['publishedAudio']) {
  if (!audio) return null;
  const read = context.readTranscript ?? loadTranscript;
  const result = await read(stationId, language, { ...audio, id: stationId });
  if (result.contentLanguage !== language) return null;
  return {
    ...result,
    audioSha256: result.reason === 'matched' ? audio.sha256 : null,
  };
}

function orderedReference(transcript: NonNullable<ReturnType<typeof selectedStation>['editableTranscript']>) {
  const paragraphs = transcript.segments.map(({ text }) => text);
  [...transcript.untimedPhrases ?? []].sort((a, b) => a.beforeSegment - b.beforeSegment).forEach(({ beforeSegment, text }, index) => {
    paragraphs.splice(beforeSegment + index, 0, text);
  });
  return paragraphs;
}

function manualReference(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 2_000 ||
      !value.every((entry) => typeof entry === 'string' && entry.trim() && entry.length <= 4_000)) {
    throw new LanguageRequestError(400, 'Le texte de référence doit contenir de 1 à 2 000 passages de 4 000 caractères maximum chacun.');
  }
  return value;
}

async function privateDuration(readMedia: Context['readMedia'], media: Proposal) {
  if (!readMedia || media.bytes <= 0 || media.bytes > maxMediaBytes) throw new LanguageRequestError(422, 'Le MP3 proposé est indisponible.');
  const response = await readMedia(media.sha256);
  if (response?.status !== 200 || !response.body) throw new LanguageRequestError(422, 'Le MP3 proposé est indisponible.');
  const reader = response.body.getReader();
  const bytes = Buffer.alloc(media.bytes);
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (size + value.length > bytes.length) throw new LanguageRequestError(422, 'La taille du MP3 proposé a changé.');
      bytes.set(value, size);
      size += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (size !== bytes.length || createHash('sha256').update(bytes).digest('hex') !== media.sha256) {
    throw new LanguageRequestError(422, 'Les octets du MP3 proposé diffèrent de son empreinte ou de sa taille.');
  }
  try { return inspectEncodedMp3(bytes).encodedDurationSeconds; }
  catch { throw new LanguageRequestError(422, 'Impossible de déterminer la durée du MP3 proposé.'); }
}

async function languageResult(method: string | undefined, url: URL, readJson: () => Promise<Record<string, unknown>>, context: Context) {
  const read = method === 'GET' && url.pathname === '/api/languages';
  const compare = method === 'POST' && url.pathname === '/api/languages/compare';
  if (!read && !compare) return;
  try {
    const data = compare ? await readJson() : { stationId: url.searchParams.get('stationId'), language: url.searchParams.get('language') };
    const { stationId, language } = identity(data.stationId, data.language);
    const { publishedAudio, editableAudio, editableTranscript } = selectedStation(context, stationId, language);
    if (read) {
      const transcript = await publishedTranscript(context, stationId, language, publishedAudio);
      if (url.searchParams.get('summary') === '1') {
        return { status: 200, value: { mode: transcript?.mode ?? 'missing', reviewed: transcript?.provenance?.humanListeningReviewed === true } };
      }
      return { status: 200, value: { version: 1, stationId, language,
        published: { audio: publishedAudio, transcript }, draft: { audio: editableAudio, transcript: editableTranscript } } };
    }
    const { referenceSource } = data;
    if (referenceSource !== 'published' && referenceSource !== 'draft' && referenceSource !== 'manual') {
      throw new LanguageRequestError(400, 'Sélectionnez la transcription publiée, le brouillon enregistré ou le texte saisi.');
    }
    const audioSha256 = sha256(data.audioSha256);
    const imported = observations(data.observations);
    if (imported.audioSha256 !== audioSha256 || imported.language !== language) {
      throw new LanguageRequestError(409, 'La langue ou l’empreinte des observations diffère de la piste sélectionnée.');
    }
    const proposalMatches = editableAudio?.sha256 === audioSha256;
    const publishedMatches = publishedAudio?.sha256 === audioSha256 && publishedAudio.status === 'ready';
    if (!proposalMatches && !publishedMatches) throw new LanguageRequestError(409, 'Cette empreinte ne correspond à aucun MP3 de la station et de la langue.');
    if (referenceSource === 'draft' && editableTranscript && editableTranscript.audioSha256 !== audioSha256) {
      throw new LanguageRequestError(409, 'Le brouillon de transcription désigne un autre MP3.');
    }
    let reference: string[] | undefined;
    if (referenceSource === 'manual') reference = manualReference(data.referenceSegments);
    if (referenceSource === 'published') reference = (await publishedTranscript(context, stationId, language, publishedAudio))?.paragraphs;
    if (referenceSource === 'draft' && editableTranscript) reference = orderedReference(editableTranscript);
    if (!reference?.length) throw new LanguageRequestError(404, 'Aucun texte de narration dans la référence sélectionnée.');
    const durationSeconds = publishedMatches ? publishedAudio!.durationSeconds : await privateDuration(context.readMedia, editableAudio!);
    let comparison: ReturnType<typeof compareAlignment>;
    try { comparison = compareAlignment({ language, audio: { sha256: audioSha256, durationSeconds }, reference, observations: imported }); }
    catch (error) { throw new LanguageRequestError(422, (error as Error).message); }
    return { status: 200, value: { version: 1, stationId, language, referenceSource, comparison } };
  } catch (error) {
    if (!(error instanceof LanguageRequestError)) throw error;
    return { status: error.status, value: { error: error.message } };
  }
}

/** Mount only behind the normal editorial session and same-origin checks. */
export async function handleEditorialLanguages(request: IncomingMessage, response: ServerResponse, context: Context): Promise<boolean> {
  const url = new URL(request.url ?? '/', 'http://editor.invalid');
  const result = await languageResult(request.method, url, () => readBody(request.headers['content-type'],
    request.headers['content-length'], request.iterator({ destroyOnReturn: false })), context);
  if (!result) return false;
  json(response, result.status, result.value);
  return true;
}

async function* webBody(body: ReadableStream<Uint8Array> | null) {
  if (!body) return;
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Used by HTTPS hosts after verifying the session and the request origin. */
export async function editorialLanguageResponse(request: Request, context: Context) {
  const result = await languageResult(request.method, new URL(request.url), () => readBody(request.headers.get('content-type'),
    request.headers.get('content-length'), webBody(request.body)), context);
  return result && Response.json(result.value, { status: result.status, headers: { 'Cache-Control': 'no-store' } });
}
