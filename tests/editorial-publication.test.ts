import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { editorialCatalog } from '../tools/editorial/catalogue';
import { createDraft } from '../tools/editorial/draft.mjs';
import type { EditorialSession } from '../tools/editorial/access';
import type { CandidateBuilder } from '../tools/editorial/releases';
import { startEditorialServer } from '../tools/editorial/serve';

const buildFixture: CandidateBuilder = async ({ outputDirectory, draft }) => {
  await mkdir(outputDirectory);
  await writeFile(join(outputDirectory, 'index.html'), draft.stations[0].title);
  if (draft.stations[0].title === 'Construction échouée') throw new Error('Diagnostic privé de fixture');
  await writeFile(join(outputDirectory, 'sw.js'), '/* worker fixture */');
  await writeFile(join(outputDirectory, 'manifest.json'), '{"scope":"/"}');
};

async function fixture<T>(work: (directory: string) => Promise<T>) {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'dday-editorial-publication-'));
  try { return await work(directory); }
  finally {
    const owned = await realpath(directory);
    assert.equal(dirname(owned), temp);
    assert(basename(owned).startsWith('dday-editorial-publication-'));
    await rm(owned, { recursive: true, maxRetries: 3 });
  }
}

function request(origin: string, name: string, value?: Record<string, unknown>, actor?: string, source = origin) {
  return fetch(`${origin}/api/${name}`, {
    method: value ? name === 'draft' ? 'PUT' : 'POST' : 'GET',
    headers: { ...(value ? { Origin: source, 'Content-Type': 'application/json' } : {}), ...(actor ? { 'X-Test-Actor': actor } : {}) },
    body: value && JSON.stringify(value),
  });
}

test('a version is prepared idempotently, activated, kept on failure and restored after checking the files', async () => fixture(async (directory) => {
  const { origin, close } = await startEditorialServer(0, { workspaceDirectory: directory, build: buildFixture, codeRevision: 'test' });
  try {
    const save = async (title: string, revision: string | null) => {
      const draft = createDraft(editorialCatalog);
      draft.stations[0].title = title;
      const response = await request(origin, 'draft', { draft, revision });
      assert.equal(response.status, 200);
      return (await response.json()).revision;
    };
    const stage = async (revision: string) => {
      const response = await request(origin, 'prepare', { revision });
      assert.equal(response.status, 200);
      return (await response.json()).id;
    };
    const revisionA = await save('Version A', null);
    const a = await stage(revisionA);
    assert.equal(await stage(revisionA), a);
    assert.equal((await request(origin, 'activate', { id: a, active: null })).status, 200);
    const revisionB = await save('Version B', revisionA);
    assert.equal((await request(origin, 'prepare', { revision: revisionA })).status, 409);
    const b = await stage(revisionB);
    assert.notEqual(b, a);
    assert.equal((await request(origin, 'activate', { id: b, active: null })).status, 409);
    assert.equal((await request(origin, 'activate', { id: b, active: a })).status, 200);

    const invalidRevision = await save('Construction échouée', revisionB);
    const failure = await request(origin, 'prepare', { revision: invalidRevision });
    assert.equal(failure.status, 500);
    assert.doesNotMatch(await failure.text(), /Diagnostic privé/);
    const studio = await (await request(origin, 'studio')).json();
    assert.equal(studio.active, b);
    assert.equal(studio.versions.length, 2);

    assert.equal((await request(origin, 'activate', { id: a, active: b })).status, 200);
    const previews = await Promise.all([request(origin, 'preview', { id: a }), request(origin, 'preview', { id: a })]);
    assert(previews.every(({ status }) => status === 200));
    const [{ url }, otherPreview] = await Promise.all(previews.map((response) => response.json()));
    assert.equal(otherPreview.url, url);
    assert.notEqual(url, origin);
    assert.equal(await (await fetch(url + '/stop/01')).text(), 'Version A');
    assert.equal((await fetch(url + '/api/studio')).status, 404);

    await writeFile(join(directory, 'versions', b, 'site', 'index.html'), 'Fichier altéré');
    assert.equal((await request(origin, 'activate', { id: b, active: a })).status, 422);
    assert.equal((await (await request(origin, 'studio')).json()).active, a);
    await writeFile(join(directory, 'versions', b, 'release.json'), 'Métadonnées illisibles');
    const recovered = await (await request(origin, 'studio')).json();
    assert.deepEqual(recovered.unreadable, [b]);
    assert.equal(recovered.draft.stations[0].title, 'Construction échouée');
  } finally { await close(); }
}));

test('the server checks identity, workspace, expiry, revocation, origin and role on operations', async () => fixture(async (directory) => {
  const valid: EditorialSession = { subject: 'fixture', workspace: 'museum', expiresAt: Date.now() + 60000 };
  const { origin, close } = await startEditorialServer(0, {
    workspaceDirectory: directory, build: buildFixture, codeRevision: 'test',
    authorize: async (request) => {
      switch (request.headers['x-test-actor']) {
        case 'member': return valid;
        case 'editor': return { ...valid, role: 'editor' };
        case 'admin': return { ...valid, role: 'administrator' };
        case 'expired': return { ...valid, role: 'administrator', expiresAt: 0 };
        case 'revoked': return { ...valid, role: 'administrator', revoked: true };
        case 'other': return { ...valid, role: 'administrator', workspace: 'another-workspace' };
        case 'outage': throw new Error('Simulated provider outage');
        default: return null;
      }
    },
  });
  try {
    for (const [actor, status] of [[undefined, 401], ['member', 403], ['expired', 401], ['revoked', 401], ['other', 403], ['outage', 503]] as const) {
      assert.equal((await request(origin, 'studio', undefined, actor)).status, status);
      assert.equal((await request(origin, 'draft', { draft: {}, revision: null }, actor)).status, status);
    }
    const draft = createDraft(editorialCatalog);
    assert.equal((await request(origin, 'draft', { draft, revision: null }, 'editor', 'https://example.invalid')).status, 403);
    const saved = await request(origin, 'draft', { draft, revision: null }, 'editor');
    assert.equal(saved.status, 200);
    const { revision } = await saved.json();
    assert.equal((await request(origin, 'draft', { draft, revision: null }, 'editor')).status, 409);
    const prepared = await request(origin, 'prepare', { revision }, 'editor');
    assert.equal(prepared.status, 200);
    const { id } = await prepared.json();
    assert.equal((await request(origin, 'activate', { id, active: null }, 'editor')).status, 403);
    assert.equal((await request(origin, 'preview', { id }, 'admin')).status, 501);
    assert.equal((await request(origin, 'activate', { id, active: null }, 'admin')).status, 200);
    assert.equal((await request(origin, 'activate', { id, active: null })).status, 401);
  } finally { await close(); }
}));
