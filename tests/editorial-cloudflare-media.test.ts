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
  sqlite.exec(readFileSync(new URL('../tools/editorial/d1/0001_draft.sql', import.meta.url), 'utf8'));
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
  let objectLost = false;
  context.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.origin, storage);
    assert.equal(new Headers(init.headers).get('apikey'), 'sb_secret_fixture');
    assert.equal(new Headers(init.headers).has('Authorization'), false);
    assert.equal(new Headers(init.headers).has('Cookie'), false);
    assert.equal(init.redirect, 'manual');
    if (init.method === 'POST') {
      assert.equal(url.pathname, object);
      assert.equal(new Headers(init.headers).get('x-upsert'), 'false');
      assert.deepEqual(init.body, bytes);
      write++;
      if (write === 1) throw new TypeError('internal upstream details');
      if (write === 3) return new Response(null, { status: 307, headers: { Location: 'https://other.example.test/' } });
      if (objectLost) { objectLost = false; return new Response(null, { status: 201 }); }
      return new Response(null, { status: write === 2 ? 401 : 409 });
    }
    assert.equal(url.pathname, object.replace('/object/', '/object/authenticated/'));
    if (objectLost) return new Response(null, { status: 404 });
    const range = new Headers(init.headers).get('Range');
    return new Response(range ? bytes.slice(0, 4) : bytes, range ? { status: 206, headers: { 'Content-Range': `bytes 0-3/${bytes.length}` } } : {});
  });
  const env = { ASSETS: { fetch: async () => assert.fail('API calls must not fetch assets') }, EDITORIAL_DRAFTS: database,
    MEDIA_STORAGE_URL: storage, MEDIA_STORAGE_KEY: ' sb_secret_fixture\n' };
  const upload = (context: Parameters<typeof workshop.fetch>[2] = session, source = origin, repair = false) => workshop.fetch(new Request(origin + '/api/media?kind=image' + (repair ? '&repair=1' : ''), {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Origin: source, 'X-Editorial-File': 'fixture.png' }, body: bytes,
  }), env, context);
  const get = (context: Parameters<typeof workshop.fetch>[2] = session) => workshop.fetch(new Request(origin + '/api/media/' + hash, {
    headers: { Range: 'bytes=0-3' },
  }), env, context);
  const usage = (context: Parameters<typeof workshop.fetch>[2] = session) => workshop.fetch(new Request(origin + '/api/media/usage'), env, context);
  assert.equal((await upload({})).status, 403);
  assert.equal((await upload(session, 'https://other.example.test')).status, 403);
  assert.equal((await get({})).status, 403);
  assert.equal((await usage({})).status, 403);
  assert.equal(write, 0);
  const disconnected = await upload();
  assert.equal(disconnected.status, 503);
  assert.deepEqual(await disconnected.json(), { error: 'La connexion au stockage privé a échoué.' });
  const rejectedKey = await upload();
  assert.equal(rejectedKey.status, 503);
  assert.deepEqual(await rejectedKey.json(), { error: 'La clé du stockage privé a été refusée.' });
  const unexpectedRedirect = await upload();
  assert.equal(unexpectedRedirect.status, 503);
  assert.deepEqual(await unexpectedRedirect.json(), { error: 'Le stockage privé a renvoyé une redirection inattendue.' });
  assert.equal((await get()).status, 404);
  const recovered = await upload();
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).sha256, hash);
  assert.equal((await upload()).status, 200);
  assert.equal(write, 4);
  assert.equal(sqlite.prepare('SELECT count(*) AS count FROM editorial_media').get()?.count, 1);
  const partial = await get();
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(partial.headers.get('Content-Range'), `bytes 0-3/${bytes.length}`);
  assert.deepEqual(new Uint8Array(await partial.arrayBuffer()), bytes.slice(0, 4));

  objectLost = true;
  assert.equal((await get()).status, 404);
  assert.equal((await upload(session, origin, true)).status, 200);
  assert.equal((await get()).status, 206);
  assert.equal(sqlite.prepare('SELECT count(*) AS count FROM editorial_media').get()?.count, 1);
  assert.deepEqual(await (await usage()).json(), { reservedBytes: bytes.length, stored: 1, outsideDraft: 1, limitBytes: 750_000_000 });
  sqlite.prepare('INSERT INTO editorial_draft (slot, revision, draft) VALUES (1, ?, ?)')
    .run('a'.repeat(64), JSON.stringify({ stations: [{ media: [{ sha256: hash }] }] }));
  assert.equal((await (await usage()).json()).outsideDraft, 0);

  const reserve = sqlite.prepare('INSERT INTO editorial_media (sha256, mime, bytes) VALUES (?, ?, ?)');
  for (let index = 0; index < 24; index++) reserve.run(index.toString(16).padStart(64, '0'), 'audio/mpeg', 30 * 1024 ** 2);
  const another = new PNG({ width: 4, height: 4 });
  another.data.fill(55);
  const rejected = await workshop.fetch(new Request(origin + '/api/media?kind=image', {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Origin: origin, 'X-Editorial-File': 'another.png' },
    body: Uint8Array.from(PNG.sync.write(another)),
  }), env, session);
  assert.equal(rejected.status, 429);
  assert.equal(write, 5);
});
