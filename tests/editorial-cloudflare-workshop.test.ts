import assert from 'node:assert/strict';
import test from 'node:test';
import { editorialCatalog } from '../tools/editorial/catalogue';
import workshop from '../tools/editorial/cloudflare-workshop';
import type { DraftDatabase } from '../tools/editorial/d1-draft';

const origin = 'https://dday-editorial-testv1.brandonbudia19.workers.dev';
const signedIn = { access: { getIdentity: async () => ({ email: 'admin@example.test' }) } };

test('workshop requires the verified Access context before reading assets or APIs', async () => {
  const env = { ASSETS: { fetch: async () => assert.fail('an anonymous request must not read an asset') } };
  for (const path of ['/', '/editor.mjs', '/catalog.json', '/api/studio', '/api/languages?stationId=10&language=fr', '/api/alignment', '/api/statistics']) {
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
  assert.equal(studio.visitorUrl, 'https://dday-audioguide-testv1.brandonbudia19.workers.dev/');
  assert.match(studio.cloudflareDraftScope, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(studio), /admin@example\.test/);
});

test('workshop provides only the configured HTTPS home as logout destination', async () => {
  const env = { ASSETS: { fetch: async () => assert.fail('the session API does not read assets') },
    VISITOR_HOME_URL: 'https://musee.example.test/audioguide/' };
  const request = new Request(`${origin}/api/studio?returnTo=https://unexpected.example.test/`);
  const session = await workshop.fetch(request, env, signedIn);
  assert.equal((await session.json()).visitorUrl, env.VISITOR_HOME_URL);
  for (const invalid of ['http://musee.example.test/', 'https://admin:secret@musee.example.test/', 'https://musee.example.test/?a=b']) {
    assert.equal((await workshop.fetch(request, { ...env, VISITOR_HOME_URL: invalid }, signedIn)).status, 503);
  }
});

test('workshop rejects cross-origin editorial requests and shared draft writes in this deployment', async () => {
  const env = { ASSETS: { fetch: async () => assert.fail('the request must not read an asset') } };
  for (const path of ['/api/languages/compare', '/api/alignment']) {
    const request = new Request(origin + path, { method: 'POST', headers: { Origin: 'https://other.example.test' } });
    assert.equal((await workshop.fetch(request, env, signedIn)).status, 403);
  }
  const draft = new Request(`${origin}/api/draft`, { method: 'PUT', headers: { Origin: origin } });
  assert.equal((await workshop.fetch(draft, env, signedIn)).status, 405);
});

test('workshop does not follow or relay a redirect for a catalogue media request', async (context) => {
  const mediaPath = editorialCatalog.stations[0].imageUrl;
  context.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    assert.equal(url.href, new URL(mediaPath, 'https://dday-audioguide-testv1.brandonbudia19.workers.dev').href);
    assert.equal(init.redirect, 'manual');
    return new Response(null, { status: 307, headers: { Location: 'https://other.example.test/' } });
  });
  const env = { ASSETS: { fetch: async () => assert.fail('a catalogue media request does not read workshop assets') } };
  const response = await workshop.fetch(new Request(origin + mediaPath), env, signedIn);
  assert.equal(response.status, 502);
  assert.equal(response.headers.get('Location'), null);
});

test('studio exposes the candidate as soon as it reports a completed build', async (context) => {
  const baseline = '10000000-0000-4000-8000-000000000000';
  const candidate = '20000000-0000-4000-8000-000000000000';
  const revision = 'a'.repeat(64);
  const ready = { status: 'ready', public_version: candidate, baseline_version: baseline, revision };
  let visibleInReadyQuery = false;
  const database: DraftDatabase = {
    prepare(query) {
      return {
        bind() { return this; },
        async first<Row>() {
          if (query.startsWith('UPDATE editorial_build')) return null;
          if (query.includes('FROM editorial_draft')) return { revision, draft: '{}' } as Row;
          if (query.includes("WHERE status = 'ready'")) return visibleInReadyQuery ? ready as Row : null;
          if (query.includes('FROM editorial_build')) {
            visibleInReadyQuery = true;
            return ready as Row;
          }
          throw new Error('Unexpected query');
        },
      };
    },
  };
  context.mock.method(globalThis, 'fetch', async (url: string) => {
    const result = url.endsWith('/deployments')
      ? { deployments: [{ id: '30000000-0000-4000-8000-000000000000', versions: [{ version_id: baseline, percentage: 100 }] }] }
      : { items: [candidate, baseline].map(id => ({ id, metadata: { created_on: '2026-12-09T00:00:00Z' } })) };
    return Response.json({ success: true, result });
  });
  const env = { ASSETS: { fetch: async () => assert.fail('the studio does not read assets') }, EDITORIAL_DRAFTS: database,
    TESTV1_PUBLICATION_TOKEN: 'fixture', TESTV1_GITHUB_ACTIONS_TOKEN: 'fixture', TESTV1_PREVIEW_PROTECTED: 'true', TESTV1_WORKFLOW_COMMIT: 'b'.repeat(40) };
  const response = await workshop.fetch(new Request(origin + '/api/studio'), env, signedIn);
  const studio = await response.json();
  assert.equal(studio.build.status, 'ready');
  assert.equal(studio.previewVersion, candidate);
  assert.ok(studio.versions.some(({ id }: { id: string }) => id === candidate));
  assert.equal(studio.canActivate, true);
});
