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
const historyMigration = readFileSync(new URL('../tools/editorial/d1/0007_draft_history.sql', import.meta.url), 'utf8');

test('only authorized sessions can read and write the shared draft, with atomic revision checks', async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    sqlite.exec(migration);
    sqlite.exec(historyMigration);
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
        headers: { 'Content-Type': 'application/json', Origin: source }, body: JSON.stringify({
          draft: { ...draft, museum: { locales: { fr: { name: title } } } }, revision,
        }) }), env, context);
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
    assert.equal(saved.draft.museum.locales.fr.name, saved.draft.stations.at(-1).title);
    const next = await Promise.all([save('Mise à jour A', saved.revision), save('Mise à jour B', saved.revision, bob)]);
    assert.deepEqual(next.map((response) => response.status).sort(), [200, 409]);
    const current = await (await studio()).json();
    assert.notEqual(current.revision, saved.revision);
    assert.equal(current.draft.museum.locales.fr.name, current.draft.stations.at(-1).title);
    assert.equal((await save('Révision périmée', saved.revision)).status, 409);
    assert.deepEqual(await (await studio(bob)).json().then(({ revision, draft }) => ({ revision, draft })),
      { revision: current.revision, draft: current.draft });
    const historyUrl = `${origin}/api/draft/history`;
    assert.equal((await workshop.fetch(new Request(historyUrl), env, {})).status, 403);
    const history = await workshop.fetch(new Request(historyUrl), env, alice);
    assert.equal(history.headers.get('Cache-Control'), 'private, no-store');
    const { entries } = await history.json();
    assert.deepEqual(entries.map(({ revision }: { revision: string }) => revision), [current.revision, saved.revision]);
    assert.equal(entries[0].author, current.draft.stations.at(-1).title.endsWith('A') ? 'first@example.test' : 'second@example.test');
    assert(Number.isSafeInteger(entries[0].savedAt));
    const previous = await workshop.fetch(new Request(`${historyUrl}/${saved.revision}`), env, bob);
    assert.deepEqual(await previous.json(), saved.draft);
    let revision = current.revision;
    for (let index = 0; index < 21; index++) {
      const response = await save(`Sauvegarde ${index}`, revision);
      assert.equal(response.status, 200);
      revision = (await response.json()).revision;
    }
    assert.equal(sqlite.prepare('SELECT count(*) AS count FROM editorial_draft_history').get()?.count, 20);
    assert.equal((await workshop.fetch(new Request(`${historyUrl}/${saved.revision}`), env, alice)).status, 404);
  } finally { sqlite.close(); }
});
