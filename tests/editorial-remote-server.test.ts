import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import type { RemoteEditorialWorkspace } from '../tools/editorial/editorial-api';
import { editorialCatalog } from '../tools/editorial/catalogue';
import { createDraft } from '../tools/editorial/draft.mjs';
import { startEditorialServer } from '../tools/editorial/serve';
import { EditorialDraftConflict } from '../tools/editorial/workspace';
import { createRemotePublication, type RemoteArtifact, type RemotePublicationState } from '../tools/editorial/remote-publication';
import { startEditorialGateway } from '../tools/editorial/hosted';

test('the authenticated atelier isolates the editor, verifies each request and persists a shared draft', async () => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'dday-editorial-remote-'));
  const adminOrigin = 'https://atelier.example.test';
  const previewOrigin = 'https://preview.example.test';
  const token = 'fixture.header.signature';
  const revision = 'f'.repeat(64);
  let role: 'editor' | 'administrator' | undefined = 'editor';
  let jwtActive = true;
  let saved: Awaited<ReturnType<RemoteEditorialWorkspace['readDraft']>> = { draft: null, revision: null };
  let publication: RemotePublicationState = { active: null, generation: 0, jobs: [], revision: 0 };
  let deployed: RemoteArtifact | null = null;
  let writes = 0;
  const calls: string[] = [];
  const remoteWorkspace: RemoteEditorialWorkspace = {
    readDraft: async () => saved,
    async saveDraft(draft, expected) {
      if (saved.revision !== expected) throw new EditorialDraftConflict(saved.revision);
      saved = { draft, revision };
      return { revision };
    },
    async createMediaUpload() { throw new Error('unexpected upload'); },
    async finishMediaUpload() { throw new Error('unexpected upload'); },
    async readMedia() { throw new Error('unexpected media read'); },
  };
  try {
    // A previous process may have left its legacy marker. Hosted mode takes an OS lock at startup.
    await mkdir(join(directory, 'versions', '.operation'), { recursive: true });
    const server = await startEditorialServer(0, {
      workspaceDirectory: directory, codeRevision: 'fixture', publicationPollMs: 20, exclusiveHostedWorkspace: true,
      async build({ outputDirectory, draft }) {
        await mkdir(outputDirectory);
        await Promise.all([
          writeFile(join(outputDirectory, 'index.html'), draft.stations[0].title),
          writeFile(join(outputDirectory, 'manifest.json'), '{}'),
          writeFile(join(outputDirectory, 'sw.js'), 'fixture worker'),
        ]);
      },
      remote: {
        previewOrigin,
        visitorOrigin: 'https://visite.example.test',
        configurePublication: (readRelease) => createRemotePublication({
          workspace: 'museum', canActivate: async (subject) => subject === 'staff' && role === 'administrator',
          store: {
            async read() { return structuredClone(publication); },
            async compareAndSwap(expected, next) {
              if (publication.revision !== expected) return false;
              publication = structuredClone(next);
              return true;
            },
          },
          provider: {
            async prepare(releaseId) {
              assert.equal((await readRelease(releaseId)).files.length, 3);
              return { releaseId, deploymentId: `dpl_${releaseId.slice(0, 6)}`, artifactSha256: revision };
            },
            async verifyCandidate() { return true; },
            async readActive() { return deployed; },
            async activate(candidate) { deployed = candidate; writes++; if (writes === 1) throw new Error('Acknowledgment lost after mutation'); },
          },
        }),
        identity: {
          url: 'https://identity.example.test', publishableKey: 'fixture', workspaceId: 'museum', origin: adminOrigin,
          resolveToken: async (value) => value === token && jwtActive ? { subject: 'staff', workspace: 'museum', role, expiresAt: Date.now() + 30_000 } : null,
          fetch: async (resource, init) => {
            const url = new URL(String(resource));
            calls.push(url.pathname + url.search);
            if (url.pathname.endsWith('/otp')) {
              assert.deepEqual(JSON.parse(String(init?.body)), { email: 'editor@example.test', create_user: false });
              return Response.json({});
            }
            if (url.pathname.endsWith('/verify')) {
              const data = JSON.parse(String(init?.body));
              return data.token === '123456' ? Response.json({ access_token: token }) : Response.json({}, { status: 403 });
            }
            if (url.pathname.endsWith('/logout')) {
              assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${token}`);
              jwtActive = false;
              return new Response(null, { status: 204 });
            }
            throw new Error('unexpected provider route');
          },
        },
        workspace: (value) => { assert.equal(value, token); return remoteWorkspace; },
      },
    });
    let gateway: Awaited<ReturnType<typeof startEditorialGateway>> | undefined;
    try {
      gateway = await startEditorialGateway({ hosts: [new URL(adminOrigin).host, new URL(previewOrigin).host],
        upstream: server.origin, port: 0, bind: '127.0.0.1' });
      const gatewayOrigin = `http://127.0.0.1:${gateway.port}`;
      const send = (path: string, { method = 'GET', data, cookie, origin = adminOrigin, host = 'atelier.example.test' }: {
        method?: string; data?: object | string; cookie?: string; origin?: string; host?: string;
      } = {}) => new Promise<Response>((resolve, reject) => {
        const req = request(gatewayOrigin + path, {
          method, headers: { Host: host, Origin: origin, 'Content-Type': typeof data === 'string' ? 'text/plain' : 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
        }, async (res) => {
          try {
            const chunks = [];
            for await (const chunk of res) chunks.push(chunk);
            const headers = new Headers();
            for (const [name, value] of Object.entries(res.headers)) {
              if (typeof value === 'string') headers.set(name, value);
              else for (const item of value ?? []) headers.append(name, item);
            }
            resolve(new Response(chunks.length ? Buffer.concat(chunks) : null, { status: res.statusCode, headers }));
          } catch (error) { reject(error); }
        });
        req.on('error', reject);
        req.end(typeof data === 'string' ? data : data && JSON.stringify(data));
      });
      assert.equal((await send('/', { host: 'other.example.test' })).status, 421);
      assert.equal((await send('/')).headers.get('location'), '/connexion');
      assert.match(await (await send('/connexion')).text(), /Connexion à l’atelier/);
      assert.deepEqual(await (await send('/api/session/context')).json(), { mode: 'email', visitorUrl: 'https://visite.example.test/' });
      assert.equal((await send('/api/session/demo', { method: 'POST', data: { username: 'admin', password: 'admin' } })).status, 401);
      assert.equal((await send('/api/studio')).status, 401);
      assert.equal((await send('/catalog.json')).status, 401);
      const email = 'editor@example.test';
      assert.equal((await send('/api/session/code', { method: 'POST', data: { email }, origin: 'https://other.example.test' })).status, 403);
      assert.equal(calls.length, 0);
      assert.equal((await send('/api/session/code', { method: 'POST', data: { email } })).status, 200);
      assert.equal((await send('/api/session/verify', { method: 'POST', data: { email, code: '999999' } })).status, 401);
      const login = await send('/api/session/verify', { method: 'POST', data: { email, code: '123456' } });
      assert.equal(login.status, 200);
      assert.deepEqual(await login.json(), { signedIn: true });
      const setCookie = login.headers.get('set-cookie') ?? '';
      assert.match(setCookie, /Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=\d+/);
      const [cookie] = setCookie.split(';');
      assert.equal((await send('/', { cookie })).status, 200);
      const draft = createDraft(editorialCatalog);
      draft.stations[0].title = 'Titre partagé';
      assert.equal((await send('/api/draft', { cookie, method: 'PUT', data: { draft, revision: null } })).status, 200);
      assert.equal((await send('/api/draft', { cookie, method: 'PUT', data: { draft, revision: null } })).status, 409);
      const studio = await send('/api/studio', { cookie });
      assert.equal(studio.headers.get('cache-control'), 'no-store');
      assert.equal((await studio.json()).draft.stations[0].title, 'Titre partagé');
      const staged = await send('/api/prepare', { cookie, method: 'POST', data: { revision } });
      assert.equal(staged.status, 200);
      const { id } = await staged.json();
      const preview = await send('/api/preview', { cookie, method: 'POST', data: { id } });
      const previewLink = new URL((await preview.json()).url);
      assert.equal(previewLink.origin, previewOrigin);
      const previewRequest = { host: previewLink.host, origin: previewOrigin };
      assert.equal((await send('/', { ...previewRequest, cookie })).status, 403);
      const redeem = { ...previewRequest, method: 'POST', data: previewLink.hash.slice(1) };
      const opened = await send('/api/preview/redeem', redeem);
      assert.equal(opened.status, 204);
      const previewCookie = opened.headers.get('set-cookie')?.split(';')[0];
      assert.match(previewCookie ?? '', /^__Host-dday-preview=/);
      assert.equal((await send('/api/preview/redeem', redeem)).status, 403);
      const candidate = await send('/stop/01', { ...previewRequest, cookie: previewCookie });
      assert.equal(await candidate.text(), 'Titre partagé');
      assert.match(candidate.headers.get('content-security-policy') ?? '', /worker-src 'none'/);
      assert.equal((await send('/sw.js', { ...previewRequest, cookie: previewCookie })).status, 404);
      assert.equal((await send('/api/activate', { cookie, method: 'POST', data: {} })).status, 403);
      role = 'administrator';
      const publish = async (releaseId: string, active: string | null, generation: number, kind: 'publish' | 'restore') => {
        const response = await send('/api/activate', { cookie, method: 'POST', data: { id: releaseId, active, generation, kind, key: `operation-${generation}` } });
        assert.equal(response.status, 202);
        assert.equal((await response.json()).status, 'queued');
        for (let i = 0; i < 60; i++) {
          const latest = (await (await send('/api/studio', { cookie })).json()).publication;
          if (latest.active?.releaseId === releaseId) return latest.jobs.at(-1).status;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        throw new Error('publication did not complete');
      };
      assert.equal(await publish(id, null, 0, 'publish'), 'published');
      // The mock needs a fresh CAS revision for the next candidate.
      saved = { revision: null, draft: null };
      draft.stations[0].title = 'Deuxième candidat';
      assert.equal((await send('/api/draft', { cookie, method: 'PUT', data: { draft, revision: null } })).status, 200);
      const second = await (await send('/api/prepare', { cookie, method: 'POST', data: { revision } })).json();
      assert.equal(await publish(second.id, id, 1, 'publish'), 'published');
      assert.equal(await publish(id, second.id, 2, 'restore'), 'restored');
      assert.equal(writes, 3);
      role = undefined;
      assert.equal((await send('/api/studio', { cookie })).status, 403);
      const logout = await send('/api/session/logout', { cookie, method: 'POST' });
      assert.match(logout.headers.get('set-cookie') ?? '', /Max-Age=0/);
      assert.equal((await send('/api/studio', { cookie })).status, 401);
      assert.equal((await send('/', { ...previewRequest, cookie: previewCookie })).status, 403);
    } finally { await Promise.all([gateway?.close(), server.close()]); }
  } finally {
    const owned = await realpath(directory);
    assert.equal(dirname(owned), temp);
    assert(basename(owned).startsWith('dday-editorial-remote-'));
    await rm(owned, { recursive: true, maxRetries: 3 });
  }
});
