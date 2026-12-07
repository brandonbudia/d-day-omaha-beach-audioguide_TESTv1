import assert from 'node:assert/strict';
import test from 'node:test';
import workshop from '../tools/editorial/cloudflare-workshop';

const origin = 'https://dday-editorial-testv1.brandonbudia19.workers.dev';
const signedIn = { access: { getIdentity: async () => ({ email: 'admin@example.test' }) } };

test('workshop requires the verified Access context before reading assets or APIs', async () => {
  const env = { ASSETS: { fetch: async () => assert.fail('an anonymous request must not read an asset') } };
  for (const path of ['/', '/editor.mjs', '/catalog.json', '/api/studio', '/api/languages?stationId=10&language=fr']) {
    const response = await workshop.fetch(new Request(origin + path), env, {});
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  }
  assert.equal((await workshop.fetch(new Request('https://preview.example.test/'), env, signedIn)).status, 404);
});

test('the normal sign-in goes to the existing editor and the protected API reuses the catalogue and transcript', async () => {
  const env = { ASSETS: { fetch: async (request: Request) => new Response(new URL(request.url).pathname) } };
  const get = (path: string) => workshop.fetch(new Request(origin + path), env, signedIn);
  const login = await get('/connexion');
  assert.equal(login.status, 303);
  assert.equal(login.headers.get('Location'), '/');
  assert.equal(await (await get('/')).text(), '/index.html');
  assert.equal((await (await get('/catalog.json')).json()).stations.length, 22);
  const language = await (await get('/api/languages?stationId=10&language=fr')).json();
  assert.equal(language.language, 'fr');
  assert.ok(language.published.transcript.paragraphs.length);
  const studio = await (await get('/api/studio')).json();
  assert.equal(studio.enabled, false);
  assert.match(studio.cloudflareDraftScope, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(studio), /admin@example\.test/);
});

test('workshop rejects cross-origin comparison and shared draft writes in this deployment', async () => {
  const env = { ASSETS: { fetch: async () => assert.fail('the request must not read an asset') } };
  const compare = new Request(`${origin}/api/languages/compare`, { method: 'POST', headers: { Origin: 'https://other.example.test' } });
  assert.equal((await workshop.fetch(compare, env, signedIn)).status, 403);
  const draft = new Request(`${origin}/api/draft`, { method: 'PUT' });
  assert.equal((await workshop.fetch(draft, env, signedIn)).status, 405);
});
