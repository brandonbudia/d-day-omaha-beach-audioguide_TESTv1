import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { request } from 'node:http';
import test from 'node:test';
import { getMediaResource } from '../src/data/mediaCatalog';
import { ENGLISH_STOP_LABELS } from '../src/data/stopLabels';
import { STOPS } from '../src/data/stops';
import { LANGUAGES } from '../src/i18n/translations';
import { startEditorialServer } from '../tools/editorial/serve';

function customHostStatus(origin: string, host: string): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const req = request(`${origin}/catalog.json`, { headers: { Host: host } }, (response) => {
      response.resume();
      response.once('end', () => resolve(response.statusCode));
    });
    req.once('error', reject);
    req.end();
  });
}

test('the local editorial server exposes a read-only catalogue and curated media', async (context) => {
  const { origin, close } = await startEditorialServer(0);
  const stop = STOPS.find(({ id }) => id === '10')!;
  const french = getMediaResource(stop.id, 'fr');
  try {
    await context.test('exact loopback authority and methods are required', async () => {
      assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.equal(await customHostStatus(origin, new URL(origin).host.replace('127.0.0.1', 'localhost')), 421);
      assert.equal(await customHostStatus(origin, 'example.invalid'), 421);
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
        const response = await fetch(`${origin}/catalog.json`, { method });
        assert.equal(response.status, 405);
        assert.equal(response.headers.get('allow'), 'GET, HEAD');
        assert.equal(response.headers.get('access-control-allow-origin'), null);
      }
    });

    await context.test('the catalogue has a deterministic revision and preserves station and audio identities', async () => {
      const response = await fetch(`${origin}/catalog.json`, { headers: { Origin: 'https://example.invalid' } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('access-control-allow-origin'), null);
      assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin');
      const policy = response.headers.get('content-security-policy') ?? '';
      for (const directive of ["script-src 'self'", "style-src 'self'", "img-src 'self' blob:", "media-src 'self' blob:", "worker-src 'none'", "frame-ancestors 'none'"]) {
        assert(policy.includes(directive));
      }
      const text = await response.text();
      const { revision, stations } = JSON.parse(text);
      assert.equal(revision, createHash('sha256').update(JSON.stringify(stations)).digest('hex'));
      assert.equal(stations.length, 22);
      assert.deepEqual(stations.map(({ id }: { id: string }) => id), STOPS.map(({ id }) => id));
      for (const item of stations) assert.deepEqual(item.audio.map(({ language }: { language: string }) => language), LANGUAGES.map(({ code }) => code));
      const entry = stations.find(({ id }: { id: string }) => id === stop.id);
      assert.equal(entry.description, stop.detailDescription);
      assert.equal(entry.englishTitle, ENGLISH_STOP_LABELS[stop.id].title);
      assert.deepEqual(entry.photos, stop.photos);
      assert(entry.audio.some(({ url, sha256 }: { url: string; sha256: string }) => url === french.url && sha256 === french.sha256));
      assert.equal(await (await fetch(`${origin}/catalog.json`)).text(), text);
      const head = await fetch(`${origin}/catalog.json`, { method: 'HEAD' });
      assert.equal(head.headers.get('content-length'), String(Buffer.byteLength(text)));
      assert.equal(await head.text(), '');
    });

    await context.test('only declared editorial assets and approved public media are served', async () => {
      for (const [path, type] of [
        ['/', /^text\/html/], ['/editor.css', /^text\/css/], ['/editor.mjs', /^text\/javascript/],
        ['/draft.mjs', /^text\/javascript/], ['/media.mjs', /^text\/javascript/], [stop.imageUrl, /^image\//],
      ] as const) {
        const response = await fetch(`${origin}${path}`, { method: 'HEAD' });
        assert.equal(response.status, 200, path);
        assert.match(response.headers.get('content-type') ?? '', type);
        assert.equal(response.headers.get('cache-control'), 'no-store');
      }
      for (const path of ['/index.html', '/sw.js', '/manifest.json', '/serve.ts', '/package.json', '/src/data/stops.ts', '/editor.mjs?arbitrary=1', french.url.replace(french.sha256, 'different')]) {
        const response = await fetch(`${origin}${path}`, { method: 'HEAD' });
        assert.equal(response.status, 404, path);
      }
    });

    await context.test('audio previews honor bounded single ranges without rewriting the source', async () => {
      const head = await fetch(`${origin}${french.url}`, { method: 'HEAD' });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get('content-length'), String(french.bytes));
      assert.equal(head.headers.get('accept-ranges'), 'bytes');
      const response = await fetch(`${origin}${french.url}`, { headers: { Range: 'bytes=0-7' } });
      assert.equal(response.status, 206);
      assert.equal(response.headers.get('content-type'), 'audio/mpeg');
      assert.equal(response.headers.get('content-range'), `bytes 0-7/${french.bytes}`);
      const source = await open(new URL(`../public${french.url.split('?')[0]}`, import.meta.url), 'r');
      try {
        const expected = Buffer.alloc(8);
        assert.equal((await source.read(expected)).bytesRead, 8);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected);
      } finally {
        await source.close();
      }
      const invalid = await fetch(`${origin}${french.url}`, { headers: { Range: `bytes=${french.bytes}-` } });
      assert.equal(invalid.status, 416);
      assert.equal(invalid.headers.get('content-range'), `bytes */${french.bytes}`);
    });
  } finally {
    await close();
  }
});
