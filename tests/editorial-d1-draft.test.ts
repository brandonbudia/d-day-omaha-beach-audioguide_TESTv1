import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { editorialCatalog } from '../tools/editorial/catalogue';
import workshop from '../tools/editorial/cloudflare-workshop';
import { addStation, createDraft } from '../tools/editorial/draft.mjs';

const origin = 'https://dday-editorial-testv1.brandonbudia19.workers.dev';
const session = (email: string) => ({ access: { getIdentity: async () => ({ email }) } });
const alice = session('first@example.test');
const bob = session('second@example.test');
const migration = readFileSync(new URL('../tools/editorial/d1/0001_draft.sql', import.meta.url), 'utf8');

test('only authorized sessions can read and write the shared draft, with atomic revision checks', async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    sqlite.exec(migration);
    const database = { prepare(query: string) {
      const statement = sqlite.prepare(query);
      return {
        bind(...parameters: (number | string)[]) {
          return { bind: this.bind, first: async <Row>() => (statement.get(...parameters) ?? null) as Row | null };
        },
        first: async <Row>() => (statement.get() ?? null) as Row | null,
      };
    } };
    const env = { ASSETS: { fetch: async () => assert.fail('API calls must not fetch assets') }, EDITORIAL_DRAFTS: database };
    const studio = (context = alice) => workshop.fetch(new Request(origin + '/api/studio'), env, context);
    const save = (title: string, revision: string | null, context: Parameters<typeof workshop.fetch>[2] = alice, source = origin) => {
      const draft = createDraft(editorialCatalog);
      addStation(draft);
      draft.stations.at(-1)!.title = title;
      return workshop.fetch(new Request(origin + '/api/draft', { method: 'PUT',
        headers: { 'Content-Type': 'application/json', Origin: source }, body: JSON.stringify({ draft, revision }) }), env, context);
    };
    assert.equal((await workshop.fetch(new Request(origin + '/api/studio'), env, {})).status, 403);
    assert.equal((await save('Anonyme', null, {})).status, 403);
    assert.equal((await save('Origine externe', null, alice, 'https://other.example.test')).status, 403);
    assert.equal((await (await studio()).json()).revision, null);
    const first = await Promise.all([save('Premier brouillon', null), save('Brouillon concurrent', null, bob)]);
    assert.deepEqual(first.map((response) => response.status).sort(), [200, 409]);
    const saved = await (await studio(bob)).json();
    assert.equal(saved.cloudflareSharedDrafts, true);
    assert.match(saved.draft.stations.at(-1).title, /^(Premier brouillon|Brouillon concurrent)$/);
    const next = await Promise.all([save('Mise à jour A', saved.revision), save('Mise à jour B', saved.revision, bob)]);
    assert.deepEqual(next.map((response) => response.status).sort(), [200, 409]);
    const current = await (await studio()).json();
    assert.notEqual(current.revision, saved.revision);
    assert.equal((await save('Révision périmée', saved.revision)).status, 409);
    assert.deepEqual(await (await studio(bob)).json().then(({ revision, draft }) => ({ revision, draft })),
      { revision: current.revision, draft: current.draft });
  } finally { sqlite.close(); }
});
