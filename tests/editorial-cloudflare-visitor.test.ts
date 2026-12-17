import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import visitor from '../tools/editorial/cloudflare-visitor';
import { visitorAudioLengthBindings, type VisitorAudioLengths } from '../tools/editorial/visitor-audio-lengths';

const origin = 'https://dday-audioguide-testv1.brandonbudia19.workers.dev';
const path = '/audio/fr/stop-10.mp3?v=fixture';
const bytes = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]);

test('public audio responds to byte ranges and preserves the exact full audio for Workbox', async () => {
  const env = { ASSETS: { async fetch(request: Request) {
    assert.equal(request.url, origin + path);
    assert.equal(request.headers.get('Range'), null);
    assert.equal(request.headers.get('If-Range'), null);
    const body = request.method === 'HEAD' ? null : new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(bytes.slice(0, 3));
      controller.enqueue(bytes.slice(3, 6));
      controller.enqueue(bytes.slice(6));
      controller.close();
    } });
    return new Response(body, { headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': String(bytes.length), ETag: '"v1"' } });
  } } };
  const get = (range?: string, guard?: string, method = 'GET') => visitor.fetch(new Request(origin + path, { method, headers: {
    ...(range && { Range: range }), ...(guard && { 'If-Range': guard }),
  } }), env);
  const complete = await get();
  assert.equal(complete.status, 200);
  assert.equal(complete.headers.get('Accept-Ranges'), 'bytes');
  assert.equal(complete.headers.get('Content-Range'), null);
  assert.equal(complete.headers.get('Content-Length'), '8');
  const sha256 = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
  assert.equal(sha256(new Uint8Array(await complete.arrayBuffer())), sha256(bytes));
  for (const [range, start, end] of [['bytes=2-6', 2, 6], ['bytes=4-', 4, 7], ['bytes=-3', 5, 7], ['bytes=6-99', 6, 7]] as const) {
    const response = await get(range, '"v1"');
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), `bytes ${start}-${end}/8`);
    assert.equal(response.headers.get('Content-Length'), String(end - start + 1));
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes.slice(start, end + 1));
  }
  for (const invalid of ['bytes=8-', 'bytes=-0', 'bytes=6-3']) {
    const rejected = await get(invalid);
    assert.equal(rejected.status, 416);
    assert.equal(rejected.headers.get('Content-Range'), 'bytes */8');
    assert.equal(rejected.headers.get('Content-Length'), '0');
  }
  const changed = await get('bytes=2-6', '"old"');
  assert.equal(changed.status, 200);
  assert.equal(changed.headers.get('Content-Range'), null);
  const head = await get('bytes=2-6', undefined, 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.body, null);
  assert.equal(head.headers.get('Content-Length'), '8');
});

test('a missing MP3 returns an uncacheable 404, while SPA navigation keeps its HTML', async () => {
  const env = { ASSETS: { fetch: async () => new Response('<!doctype html>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } }) } };
  for (const [method, headers] of [
    ['GET', {}], ['GET', { Range: 'bytes=0-1' }], ['HEAD', { Range: 'bytes=0-1' }],
  ] as const) {
    const missing = await visitor.fetch(new Request(origin + '/audio/fr/missing.mp3', { method, headers }), env);
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('Cache-Control'), 'no-store');
    assert.equal(missing.headers.get('Content-Range'), null);
    assert.equal(missing.body, null);
  }
  const station = await visitor.fetch(new Request(origin + '/stop/15'), env);
  assert.equal(station.status, 200);
  assert.equal(await station.text(), '<!doctype html>');
});

test('the uploaded manifest supplies the size if the Assets binding omits Content-Length', async () => {
  const response = await visitor.fetch(new Request(origin + path, { headers: { Range: 'bytes=3-5' } }),
    { ASSETS: { fetch: async () => new Response(bytes, { headers: { 'Content-Type': 'audio/mpeg' } }) },
      VISITOR_AUDIO_LENGTHS: { [path.split('?')[0]]: 8 } });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('Content-Range'), 'bytes 3-5/8');
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes.slice(3, 6));
});

test('a candidate splits audio metadata within the Workers Free limit and serves a range from the next binding', async () => {
  const languages = ['fr', 'en', 'de', 'it', 'es', 'nl', 'pl'];
  const historical = Object.fromEntries(languages.flatMap(language => Array.from({ length: 22 }, (_, index) =>
    [`/audio/${language}/stop-${String(index + 1).padStart(2, '0')}.mp3`, 2_500_000])));
  const additions = Object.fromEntries(languages.map(language => [`/audio/${language}/${'a'.repeat(64)}/stop-23.mp3`, 8]));
  const lengths = { ...historical, ...additions };
  const bindings = visitorAudioLengthBindings(lengths);
  assert.equal(bindings.length, 2);
  assert.equal(bindings[0].name, 'VISITOR_AUDIO_LENGTHS');
  assert(bindings.every(({ json }) => Buffer.byteLength(JSON.stringify(json)) <= 5_000));
  assert.deepEqual(Object.assign({}, ...bindings.map(({ json }) => json)), lengths);
  const media = Object.keys(bindings[1].json).at(-1);
  const env = Object.fromEntries(bindings.map(({ name, json }) => [name, json])) as VisitorAudioLengths;
  const response = await visitor.fetch(new Request(origin + media, { headers: { Range: 'bytes=3-5' } }),
    { ...env, ASSETS: { fetch: async () => new Response(bytes, { headers: { 'Content-Type': 'audio/mpeg' } }) } });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('Content-Range'), 'bytes 3-5/8');
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes.slice(3, 6));
});
