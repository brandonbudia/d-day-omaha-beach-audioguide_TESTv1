import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PNG } from 'pngjs';
import workshop from '../tools/editorial/cloudflare-workshop';

const origin = 'https://dday-editorial-testv1.brandonbudia19.workers.dev';
const session = { access: { getIdentity: async () => ({ email: 'admin@example.test' }) } };

test('private uploads need a trusted session and origin, and retries verify and reuse one stored object', async (context) => {
  const sqlite = new DatabaseSync(':memory:');
  context.after(() => sqlite.close());
  sqlite.exec(readFileSync(new URL('../tools/editorial/d1/0002_media.sql', import.meta.url), 'utf8'));
  const database = { prepare(query: string) {
    const statement = sqlite.prepare(query);
    return {
      bind(...parameters: (number | string)[]) { return { bind: this.bind, first: async <Row>() => (statement.get(...parameters) ?? null) as Row | null }; },
      first: async <Row>() => (statement.get() ?? null) as Row | null,
    };
  } };
  const image = new PNG({ width: 4, height: 4 });
  image.data.fill(230);
  const bytes = Uint8Array.from(PNG.sync.write(image));
  const hash = createHash('sha256').update(bytes).digest('hex');
  const storage = 'https://testv1fixture.supabase.co';
  const object = `/storage/v1/object/dday-editorial-private/testv1/media/${hash}.png`;
  let write = 0;
  context.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.origin, storage);
    assert.equal(new Headers(init.headers).get('apikey'), 'fixture-key');
    assert.equal(new Headers(init.headers).has('Cookie'), false);
    if (init.method === 'POST') {
      assert.equal(url.pathname, object);
      assert.equal(new Headers(init.headers).get('x-upsert'), 'false');
      assert.deepEqual(init.body, bytes);
      write++;
      return new Response(null, { status: write === 1 ? 503 : 409 });
    }
    assert.equal(url.pathname, object.replace('/object/', '/object/authenticated/'));
    const range = new Headers(init.headers).get('Range');
    return new Response(range ? bytes.slice(0, 4) : bytes, range ? { status: 206, headers: { 'Content-Range': `bytes 0-3/${bytes.length}` } } : {});
  });
  const env = { ASSETS: { fetch: async () => assert.fail('API calls must not fetch assets') }, EDITORIAL_DRAFTS: database,
    MEDIA_STORAGE_URL: storage, MEDIA_STORAGE_KEY: 'fixture-key' };
  const upload = (context: Parameters<typeof workshop.fetch>[2] = session, source = origin) => workshop.fetch(new Request(origin + '/api/media?kind=image', {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Origin: source, 'X-Editorial-File': 'fixture.png' }, body: bytes,
  }), env, context);
  const get = (context: Parameters<typeof workshop.fetch>[2] = session) => workshop.fetch(new Request(origin + '/api/media/' + hash, {
    headers: { Range: 'bytes=0-3' },
  }), env, context);
  assert.equal((await upload({})).status, 403);
  assert.equal((await upload(session, 'https://other.example.test')).status, 403);
  assert.equal((await get({})).status, 403);
  assert.equal(write, 0);
  assert.equal((await upload()).status, 503);
  assert.equal((await get()).status, 404);
  const recovered = await upload();
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).sha256, hash);
  assert.equal((await upload()).status, 200);
  assert.equal(write, 2);
  assert.equal(sqlite.prepare('SELECT count(*) AS count FROM editorial_media').get()?.count, 1);
  const partial = await get();
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(partial.headers.get('Content-Range'), `bytes 0-3/${bytes.length}`);
  assert.deepEqual(new Uint8Array(await partial.arrayBuffer()), bytes.slice(0, 4));

  const reserve = sqlite.prepare('INSERT INTO editorial_media (sha256, mime, bytes) VALUES (?, ?, ?)');
  for (let index = 0; index < 24; index++) reserve.run(index.toString(16).padStart(64, '0'), 'audio/mpeg', 30 * 1024 ** 2);
  const another = new PNG({ width: 4, height: 4 });
  another.data.fill(55);
  const rejected = await workshop.fetch(new Request(origin + '/api/media?kind=image', {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Origin: origin, 'X-Editorial-File': 'another.png' },
    body: Uint8Array.from(PNG.sync.write(another)),
  }), env, session);
  assert.equal(rejected.status, 429);
  assert.equal(write, 2);
});
