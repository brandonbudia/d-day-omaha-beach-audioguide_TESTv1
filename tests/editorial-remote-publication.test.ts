import assert from 'node:assert/strict';
import test from 'node:test';
import type { EditorialSession } from '../tools/editorial/access';
import {
  createRemotePublication, createSupabasePublicationStore, createVercelPublicationProvider,
  RemoteActivationRefused, RemotePublicationAccessError, RemotePublicationConflict,
  type RemoteArtifact, type RemotePublicationRequest, type RemotePublicationState, type RemotePublicationStore,
} from '../tools/editorial/remote-publication';

const workspace = 'museum-test';
const administrator: EditorialSession = { subject: 'staff-admin', workspace, role: 'administrator', expiresAt: Date.now() + 3_600_000 };
const editor: EditorialSession = { ...administrator, subject: 'staff-editor', role: 'editor' };
const A: RemoteArtifact = { releaseId: 'a'.repeat(64), artifactSha256: '1'.repeat(64), deploymentId: 'dpl_aaa' };
const B: RemoteArtifact = { releaseId: 'b'.repeat(64), artifactSha256: '2'.repeat(64), deploymentId: 'dpl_bbb' };

function memory() {
  let state: RemotePublicationState = { revision: 0, generation: 0, active: null, jobs: [] };
  return {
    read: async () => structuredClone(state),
    async compareAndSwap(expected, next) {
      if (state.revision !== expected) return false;
      state = structuredClone(next);
      return true;
    },
  } satisfies RemotePublicationStore;
}

function fixture(store = memory()) {
  let active: RemoteArtifact | null = null;
  let allowed = true;
  let lostAcknowledgment = false;
  const prepared: string[] = [];
  const activated: string[] = [];
  const service = () => createRemotePublication({ workspace, store, canActivate: async () => allowed, provider: {
    prepare: async (releaseId) => { prepared.push(releaseId); return [A, B].find((item) => item.releaseId === releaseId) ?? null; },
    verifyCandidate: async () => true,
    readActive: async () => active,
    activate: async (candidate) => {
      activated.push(candidate.deploymentId);
      active = candidate;
      if (lostAcknowledgment) throw new Error('Timeout after alias change');
    },
  } });
  return { service, store, prepared, activated, setActive: (value: RemoteArtifact) => { active = value; },
    revoke: () => { allowed = false; }, loseAcknowledgment: () => { lostAcknowledgment = true; } };
}

const firstRequest: RemotePublicationRequest = {
  releaseId: A.releaseId, kind: 'publish', expectedActive: null, expectedGeneration: 0, idempotencyKey: 'first-request',
};

test('approval is administrative, idempotent and bound to the observed active generation', async () => {
  const { service, activated } = fixture();
  const remote = service();
  await assert.rejects(() => remote.read(null), RemotePublicationAccessError);
  await assert.rejects(() => remote.request(editor, firstRequest), RemotePublicationAccessError);
  await assert.rejects(() => remote.request({ ...administrator, workspace: 'other' }, firstRequest), RemotePublicationAccessError);
  const [first, repeated] = await Promise.all([remote.request(administrator, firstRequest), remote.request(administrator, firstRequest)]);
  assert.equal(first.id, repeated.id);
  assert.equal(first.status, 'queued');
  assert.deepEqual(activated, []);
  await assert.rejects(() => remote.request(administrator, { ...firstRequest, releaseId: B.releaseId }), RemotePublicationConflict);
  await assert.rejects(() => remote.request(administrator, { ...firstRequest, idempotencyKey: 'second-request' }), RemotePublicationConflict);
  assert.equal((await remote.read(editor)).jobs.length, 1);
});

test('a lost activation acknowledgment is reconciled after restart without a second mutation', async () => {
  const { service, store, activated, setActive, loseAcknowledgment } = fixture();
  const remote = service();
  await remote.request(administrator, firstRequest);
  assert.equal((await remote.step())?.status, 'building');
  assert.equal((await remote.step())?.status, 'verifying');
  assert.equal((await remote.step())?.status, 'activating');
  loseAcknowledgment();
  const [first, parallel] = await Promise.all([remote.step(), remote.step()]);
  assert.deepEqual([first, parallel].filter(Boolean).map((job) => job?.status), ['confirming']);
  assert.deepEqual(activated, [A.deploymentId]);
  assert.equal((await store.read()).active, null);
  const restarted = service();
  await assert.rejects(() => restarted.cancel(administrator, first?.id ?? parallel!.id), RemotePublicationConflict);
  setActive(B);
  assert.equal((await restarted.step())?.issue, 'activation-unconfirmed');
  assert.equal((await restarted.read(editor)).active, null);
  assert.deepEqual(activated, [A.deploymentId]);
  setActive(A);
  assert.equal((await restarted.step())?.status, 'published');
  assert.deepEqual((await restarted.read(editor)).active, A);
  assert.equal((await restarted.read(editor)).generation, 1);
  assert.deepEqual(activated, [A.deploymentId]);
});

test('restoration reuses a retained, reverified deployment and produces its own history entry', async () => {
  const { service, prepared, activated } = fixture();
  const remote = service();
  await remote.request(administrator, firstRequest);
  for (let phase = 0; phase < 5; phase += 1) await remote.step();
  await remote.request(administrator, { ...firstRequest, releaseId: B.releaseId, expectedActive: A.releaseId, expectedGeneration: 1, idempotencyKey: 'publish-new' });
  for (let phase = 0; phase < 5; phase += 1) await remote.step();
  await remote.request(administrator, { ...firstRequest, kind: 'restore', expectedActive: B.releaseId, expectedGeneration: 2, idempotencyKey: 'restore-old' });
  for (let phase = 0; phase < 5; phase += 1) await remote.step();
  const state = await remote.read(editor);
  assert.deepEqual(state.jobs.map(({ status }) => status), ['published', 'published', 'restored']);
  assert.deepEqual(state.active, A);
  assert.equal(state.generation, 3);
  assert.deepEqual(prepared, [A.releaseId, B.releaseId]);
  assert.deepEqual(activated, [A.deploymentId, B.deploymentId, A.deploymentId]);
  await assert.rejects(() => remote.request(administrator, { ...firstRequest, releaseId: B.releaseId, expectedActive: A.releaseId,
    expectedGeneration: 1, idempotencyKey: 'stale-previous-generation' }), RemotePublicationConflict);
});

test('external alias drift and revoked approval both prevent activation', async (context) => {
  for (const scenario of ['drift', 'revocation'] as const) {
    await context.test(scenario, async () => {
      const { service, setActive, activated, revoke } = fixture();
      const remote = service();
      await remote.request(administrator, firstRequest);
      for (let phase = 0; phase < 3; phase += 1) await remote.step();
      if (scenario === 'drift') setActive(B);
      else revoke();
      const job = await remote.step();
      assert.equal(job?.status, 'failed');
      assert.equal(job?.issue, scenario === 'drift' ? 'active-changed' : 'approval-lost');
      assert.deepEqual(activated, []);
      assert.equal((await remote.read(editor)).generation, 0);
    });
  }
});

test('the Supabase adapter performs workspace-scoped compare-and-swap without browser credentials', async () => {
  let row: { workspace: string; revision: number; body: Omit<RemotePublicationState, 'revision'> } | undefined;
  const simulated = (async (input, options) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://project-test.supabase.co');
    assert.equal(url.pathname, '/rest/v1/dday_editorial_publication_state');
    const headers = new Headers(options?.headers);
    assert.equal(headers.get('apikey'), 'sb_secret_fixture');
    assert.equal(headers.get('authorization'), null);
    assert.equal(options?.redirect, 'error');
    if (options?.method === 'POST') {
      if (row) return Response.json({ code: '23505' }, { status: 409 });
      row = JSON.parse(String(options.body));
      assert.equal(row?.workspace, workspace);
      return new Response(null, { status: 201 });
    }
    assert.equal(url.searchParams.get('workspace'), `eq.${workspace}`);
    if (options?.method === 'PATCH') {
      if (!row || url.searchParams.get('revision') !== `eq.${row.revision}`) return Response.json([]);
      row = { workspace, ...JSON.parse(String(options.body)) };
    }
    return Response.json(row ? [row] : []);
  }) satisfies typeof fetch;
  const connect = () => createSupabasePublicationStore({ origin: 'https://project-test.supabase.co', serviceKey: 'sb_secret_fixture', workspace, fetch: simulated });
  const store = connect();
  const initial = await store.read();
  assert.deepEqual(initial, { revision: 0, generation: 0, active: null, jobs: [] });
  const winners = await Promise.all([store.compareAndSwap(0, { ...initial, revision: 1 }), connect().compareAndSwap(0, { ...initial, revision: 1 })]);
  assert.equal(winners.filter(Boolean).length, 1);
  assert.equal((await connect().read()).revision, 1);
  assert.equal(await store.compareAndSwap(1, { ...initial, revision: 2 }), true);
  assert.equal(await store.compareAndSwap(1, { ...initial, revision: 2 }), false);
});

test('Vercel mutates only the configured alias and confirms a fresh public marker without sending credentials', async () => {
  const projectId = 'prj_museum';
  const domain = 'museum.example';
  const calls: string[] = [];
  let active = false;
  let correctProject = true;
  const simulated = (async (input, options) => {
    const url = new URL(String(input));
    calls.push(`${options?.method ?? 'GET'} ${url.origin}${url.pathname}`);
    const headers = new Headers(options?.headers);
    if (url.origin === `https://${domain}`) {
      assert.equal(headers.get('authorization'), null);
      assert(url.searchParams.get('check'));
      assert.equal(options?.cache, 'no-store');
      return Response.json({ releaseId: A.releaseId, artifactSha256: A.artifactSha256 });
    }
    assert.equal(url.origin, 'https://api.vercel.com');
    assert.equal(url.searchParams.get('teamId'), 'team_museum');
    assert.equal(headers.get('authorization'), 'Bearer fixture-token');
    if (url.pathname === `/v13/deployments/${A.deploymentId}`) return Response.json({ id: A.deploymentId, projectId: correctProject ? projectId : 'prj_other', readyState: 'READY', meta: { ddayReleaseId: A.releaseId, ddayArtifactSha256: A.artifactSha256 } });
    if (url.pathname === `/v9/projects/${projectId}/domains/${domain}`) return Response.json({ name: domain, projectId, verified: true });
    if (url.pathname === `/v4/aliases/${domain}`) return active ? Response.json({ alias: domain, projectId, deploymentId: A.deploymentId }) : Response.json({}, { status: 404 });
    assert.equal(url.pathname, `/v2/deployments/${A.deploymentId}/aliases`);
    assert.equal(options?.method, 'POST');
    assert.deepEqual(JSON.parse(String(options?.body)), { alias: domain });
    active = true;
    return Response.json({ alias: domain });
  }) satisfies typeof fetch;
  const connect = (activationEnabled: boolean) => createVercelPublicationProvider({ publicOrigin: `https://${domain}`, projectId,
    teamId: 'team_museum', token: 'fixture-token', activationEnabled, resolveDeployment: async () => A,
    verifyArtifact: async () => true, fetch: simulated });
  const provider = connect(true);
  assert.equal(await provider.verifyCandidate(A), true);
  assert.equal(await provider.readActive(), null);
  await assert.rejects(() => connect(false).activate(A), RemoteActivationRefused);
  correctProject = false;
  await assert.rejects(() => provider.activate(A), RemoteActivationRefused);
  correctProject = true;
  await provider.activate(A);
  assert.deepEqual(await provider.readActive(), A);
  assert.equal(calls.filter((call) => call.startsWith('POST')).length, 1);
});
