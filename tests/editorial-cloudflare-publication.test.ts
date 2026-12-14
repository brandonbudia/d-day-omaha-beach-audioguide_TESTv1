import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createCloudflarePublication } from '../tools/editorial/cloudflare-publication';

const baseline = '00000000-0000-0000-0000-000000000001';
const candidate = '00000000-0000-0000-0000-000000000002';
const revision = 'a'.repeat(64);
const generation = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;

test('a Cloudflare publication requires the approved draft and current deployment and preserves rollback after edits', async (context) => {
  const sqlite = new DatabaseSync(':memory:');
  context.after(() => sqlite.close());
  for (const migration of ['0001_draft.sql', '0003_publication_lock.sql']) {
    sqlite.exec(readFileSync(new URL('../tools/editorial/d1/' + migration, import.meta.url), 'utf8'));
  }
  sqlite.prepare('INSERT INTO editorial_draft(slot,revision,draft) VALUES(1,?,?)').run(revision, '{}');
  const database = { prepare(query: string) {
    const statement = sqlite.prepare(query);
    return {
      bind(...parameters: (number | string)[]) { return { bind: this.bind, first: async <Row>() => (statement.get(...parameters) ?? null) as Row | null }; },
      first: async <Row>() => (statement.get() ?? null) as Row | null,
    };
  } };
  let version = baseline;
  let deployment = 10;
  const changes: string[] = [];
  const publicDeployment = () => ({ id: generation(deployment), versions: [{ version_id: version, percentage: 100 }] });
  const publication = createCloudflarePublication(database, { baseline, candidate, revision }, 'test-token', async (url, init) => {
    const path = new URL(String(url)).pathname;
    assert.ok(path.startsWith('/client/v4/accounts/99c7ae1f863e0451d885182a87552902/workers/scripts/dday-audioguide-testv1/'));
    assert.equal(init?.redirect, 'manual');
    const success = (result: unknown) => Response.json({ success: true, result });
    if (path.endsWith('/deployments') && init?.method === 'POST') {
      const request = JSON.parse(String(init.body));
      assert.equal(request.strategy, 'percentage');
      assert.equal(request.versions[0].percentage, 100);
      version = request.versions[0].version_id;
      changes.push(version);
      deployment++;
      return success({ deployment_id: generation(deployment) });
    }
    if (path.endsWith('/deployments')) return success({ deployments: [publicDeployment()] });
    if (path.endsWith('/versions')) return success({ items: [baseline, candidate].map((id) => ({ id, metadata: { created_on: '2026-12-08T00:00:00Z' } })) });
    return success({ id: path.split('/').at(-1) });
  });
  const activate = (id: string, active: string, liveDeployment: number) => publication.activate(new Request('https://workshop.example.test/api/activate',
    { method: 'POST', body: JSON.stringify({ id, active, generation: generation(liveDeployment) }) }));
  assert.equal((await publication.state(revision)).canActivate, true);
  assert.equal((await activate(candidate, baseline, 9)).status, 409);
  const edit = sqlite.prepare('UPDATE editorial_draft SET revision = ? WHERE slot = 1');
  edit.run('b'.repeat(64));
  assert.equal((await activate(candidate, baseline, 10)).status, 409);
  assert.deepEqual(changes, []);
  edit.run(revision);
  assert.equal((await activate(candidate, baseline, 10)).status, 200);
  assert.equal((await publication.state(revision)).active, candidate);
  edit.run('b'.repeat(64));
  assert.equal((await activate(baseline, candidate, 11)).status, 200);
  assert.deepEqual(changes, [candidate, baseline]);
  assert.equal((await publication.state('b'.repeat(64))).canActivate, false);
  version = '40000000-0000-4000-8000-000000000000';
  deployment++;
  assert.deepEqual(await publication.state(revision), { publicVersion: version });
  assert.equal((await activate(candidate, baseline, deployment)).status, 409);
  assert.deepEqual(changes, [candidate, baseline]);
});
