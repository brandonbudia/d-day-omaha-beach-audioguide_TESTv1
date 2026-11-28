import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createDraft } from '../tools/editorial/draft.mjs';
import { handleEditorialLanguages } from '../tools/editorial/language-api';

type Context = Parameters<typeof handleEditorialLanguages>[2];
const publishedSha = 'a'.repeat(64);
const audio = { language: 'fr' as const, status: 'ready' as const, url: '/audio/fr/stop-01.mp3', bytes: 3_000, sha256: publishedSha, durationSeconds: 5 };
const catalog = { revision: 'b'.repeat(64), stations: [{ id: '01', title: 'Station', subtitle: '', description: '', sector: '',
  imageUrl: '', photos: [], englishTitle: '', audio: [audio, { ...audio, language: 'en' as const }] }] };
const readTranscript: NonNullable<Context['readTranscript']> = async (_id, language) => ({
  mode: language === 'fr' ? 'synchronized' : 'french-fallback', requestedLanguage: language,
  contentLanguage: 'fr', reason: 'matched', segments: [{ text: 'Un lieu.', startSeconds: 0, endSeconds: 2 }],
  paragraphs: ['Un lieu.'], referenceOnlyParagraphs: ['Texte non narré.'], provenance: null,
});
const context = { catalog, draft: null, readTranscript };

async function request(path: string, setup: Context, options?: { body: unknown; headers?: Record<string, string> }) {
  const body = options ? Buffer.from(JSON.stringify(options.body)) : undefined;
  const incoming = Object.assign(Readable.from(body ? [body] : []), { method: options ? 'POST' : 'GET', url: path,
    headers: options ? { 'content-type': 'application/json', ...options.headers } : {} });
  let status = 0;
  let headers: Record<string, string> = {};
  let data: any;
  const response = { writeHead(code: number, values: Record<string, string>) { status = code; headers = values; },
    end(value: string) { data = JSON.parse(value); } };
  const handled = await handleEditorialLanguages(incoming as unknown as IncomingMessage, response as unknown as ServerResponse, setup);
  return { status, headers, data, handled };
}

function comparisonBody(sha256 = publishedSha) {
  return { stationId: '01', language: 'fr', audioSha256: sha256, referenceSource: 'published', observations: {
    audioSha256: sha256, language: 'fr', mode: 'words', engine: { id: 'fixture', version: '1' },
    items: [{ text: 'lieu.', timing: { startSeconds: .01, endSeconds: .04 } }],
  } };
}

test('language read keeps the published audio, original text and draft separate without language fallback', async () => {
  const path = '/api/languages?stationId=01&language=';
  const french = await request(`${path}fr`, context);
  assert.equal(french.status, 200);
  assert.equal(french.headers['Cache-Control'], 'no-store');
  assert.deepEqual(french.data, { version: 1, stationId: '01', language: 'fr', published: { audio,
    transcript: { ...await readTranscript('01', 'fr', { ...audio, id: '01' }), audioSha256: publishedSha } },
  draft: { audio: null, transcript: null } });
  assert.equal((await request(`${path}en`, context)).data.published.transcript, null);
  assert.equal((await request('/api/unrelated', context)).handled, false);
});

test('comparison exposes gaps and observed times while excluding published reference-only paragraphs', async () => {
  const { status, data } = await request('/api/languages/compare', context, { body: comparisonBody() });
  assert.equal(status, 200);
  assert.equal(data.comparison.status, 'review-required');
  assert.deepEqual(data.comparison.audio, { sha256: publishedSha, durationSeconds: 5 });
  assert.deepEqual(data.comparison.reference, ['Un lieu.']);
  assert.deepEqual(data.comparison.units.map(({ status }: { status: string }) => status), ['omitted', 'timed']);
});

test('saved references retain untimed narration in order and reject a stale audio fingerprint', async () => {
  const base = createDraft(catalog);
  const transcript = { id: '01', language: 'fr' as const, audioSha256: publishedSha, review: 'draft' as const,
    corpusRevision: catalog.revision, segments: [{ text: 'Un lieu.', startSeconds: 1 }],
    untimedPhrases: [{ text: 'Une introduction.', beforeSegment: 0 }, { text: 'La fin.', beforeSegment: 1 }],
    referenceOnlyParagraphs: ['Texte non narré.'] };
  const setup = (value: typeof transcript) => ({ ...context, draft: { ...base, stations: [{ ...base.stations[0], transcripts: { fr: value } }] } });
  const input = { body: { ...comparisonBody(), referenceSource: 'draft' } };
  const { status, data } = await request('/api/languages/compare', setup(transcript), input);
  assert.equal(status, 200);
  assert.deepEqual(data.comparison.reference, ['Une introduction.', 'Un lieu.', 'La fin.']);
  assert.equal((await request('/api/languages/compare', setup({ ...transcript, audioSha256: 'd'.repeat(64) }), input)).status, 409);
});

test('comparison uses an imported reference for a new station and verifies the proposed MP3', async () => {
  const frame = Buffer.alloc(417);
  frame.set([0xff, 0xfb, 0x90, 0]);
  const bodyBytes = Buffer.concat([frame, frame]);
  const sha256 = createHash('sha256').update(bodyBytes).digest('hex');
  const base = createDraft(catalog);
  const draft = { ...base, stations: [...base.stations, { ...base.stations[0], id: '02', media: [{ kind: 'audio' as const,
    language: 'fr', sha256, bytes: bodyBytes.length, name: 'fixture.mp3', mime: 'audio/mpeg', credit: '' }] }] };
  const setup = { ...context, draft, readMedia: async (key: string) => {
    assert.equal(key, sha256);
    return new Response(bodyBytes);
  } };
  const input = { ...comparisonBody(sha256), stationId: '02', referenceSource: 'manual', referenceSegments: ['Un lieu.'] };
  const ok = await request('/api/languages/compare', setup, { body: input });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.comparison.audio.durationSeconds, 2304 / 44100);
  assert.equal(ok.data.comparison.reference[0], 'Un lieu.');
  const corrupt = Buffer.from(bodyBytes);
  corrupt[50] ^= 1;
  const bad = await request('/api/languages/compare', { ...setup, readMedia: async () => new Response(corrupt) }, { body: input });
  assert.equal(bad.status, 422);
  assert.match(bad.data.error, /empreinte/);
});

test('the handler rejects identity conflicts, malformed observations and oversized requests', async () => {
  const input = comparisonBody();
  const path = '/api/languages/compare';
  assert.equal((await request(path, context, { body: { ...input, stationId: 'FR01' } })).status, 400);
  assert.equal((await request(path, context, { body: { ...input, language: 'jp' } })).status, 400);
  assert.equal((await request(path, context, { body: { ...input, stationId: '99' } })).status, 404);
  assert.equal((await request(path, context, { body: comparisonBody('c'.repeat(64)) })).status, 409);
  assert.equal((await request(path, context, { body: { ...input, observations: { ...input.observations, language: 'en' } } })).status, 409);
  assert.equal((await request(path, context, { body: { ...input, observations: { ...input.observations, items: [{ text: 'a', uncertain: 'no' }] } } })).status, 400);
  assert.equal((await request(path, context, { body: input, headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await request(path, context, { body: { ...input, padding: 'x'.repeat(512 * 1024) } })).status, 413);
});
