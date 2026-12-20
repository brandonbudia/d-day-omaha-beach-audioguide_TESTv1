import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { buildAudience, buildBranch, buildRepository, buildRepositoryId, buildWorkflow, createCloudflareBuildJobs, createGitHubBuildDispatch } from '../tools/editorial/cloudflare-build-jobs';
import { createGitHubBuildIdentity } from '../tools/editorial/github-build-identity';
import { serveCloudflareBuild } from '../tools/editorial/cloudflare-build-service';
import { verifiesPrivateVersion, versionPreviewUrl } from '../tools/editorial/cloudflare-version-preview';
import { studioSelection } from '../tools/editorial/studio-jobs';

const code = 'a'.repeat(40);
const revision = 'b'.repeat(64);
const version = '00000000-0000-0000-0000-000000000001';

test('editorial build preserves its draft snapshot, is claimed by one run and cannot be finished by an obsolete attempt', async (context) => {
  const sqlite = new DatabaseSync(':memory:');
  context.after(() => sqlite.close());
  for (const migration of ['0001_draft.sql', '0004_builds.sql', '0006_acoustic_alignment.sql']) sqlite.exec(readFileSync(new URL('../tools/editorial/d1/' + migration, import.meta.url), 'utf8'));
  sqlite.prepare('INSERT INTO editorial_draft(slot,revision,draft) VALUES(1,?,?)').run(revision, '{"title":"Original"}');
  const database = { prepare(query: string) {
    const statement = sqlite.prepare(query);
    return {
      bind(...parameters: (number | string)[]) { return { bind: this.bind, first: async <Row>() => (statement.get(...parameters) ?? null) as Row | null }; },
      first: async <Row>() => (statement.get() ?? null) as Row | null,
    };
  } };
  let time = 1_000_000;
  const builds = createCloudflareBuildJobs(database, () => time);
  assert.equal(await builds.enqueue('c'.repeat(64), code), null);
  const first = await builds.enqueue(revision, code);
  assert(first?.created);
  const { id } = first.job;
  assert.equal((await builds.enqueue(revision, code))?.job.id, id);
  assert.equal(await builds.claim(id, code, 11, 1), null);
  assert.equal((await builds.dispatching(id))?.status, 'dispatching');
  assert.equal((await builds.canRetryClaim(id, code, 11))?.id, id);
  sqlite.prepare('UPDATE editorial_draft SET revision=?, draft=? WHERE slot=1').run('c'.repeat(64), '{"title":"Modified"}');
  assert.equal(await builds.claim(id, code, 11, 1), null, 'the dispatch response must register the run before the snapshot is readable');
  assert.equal((await builds.load(id))?.status, 'dispatching');
  assert.equal((await builds.dispatched(id, 11))?.run_id, 11);
  assert.equal((await builds.canRetryClaim(id, code, 11))?.id, id, 'registration may finish between claim and retry checks');
  assert.equal(await builds.claim(id, 'f'.repeat(40), 11, 1), null);
  assert.equal(await builds.claim(id, code, 12, 1), null);
  assert.equal((await builds.claim(id, code, 11, 1))?.draft, '{"title":"Original"}');
  assert.equal(await builds.canRetryClaim(id, code, 11), null);
  assert.equal(await builds.claim(id, code, 12, 1), null);
  assert.equal((await builds.dispatched(id, 11))?.status, 'running');
  assert.equal((await builds.claim(id, code, 11, 2))?.run_attempt, 2);
  assert.equal(await builds.input(id, code, 11, 1), null);
  assert.equal(await builds.finish(id, code, 11, 1, version), null);
  assert.equal((await builds.finish(id, code, 11, 2, version))?.status, 'ready');
  assert.equal(await builds.claim(id, code, 11, 3), null);
  const stalled = await builds.enqueue('c'.repeat(64), code);
  assert(stalled?.created);
  time += 91_000;
  assert.equal((await builds.failExpired())?.id, stalled.job.id);
  assert.equal((await builds.latest())?.status, 'failed');

  const delayed = await builds.enqueue('c'.repeat(64), code);
  assert(delayed?.created);
  await builds.dispatching(delayed.job.id);
  await builds.dispatched(delayed.job.id, 43);
  time += 30 * 60_000 + 1;
  assert.equal(await builds.claim(delayed.job.id, code, 43, 1), null, 'a run must start within the existing lease even if the studio was closed');

  const alignmentInput = { stationId: '23', language: 'fr' as const, audioSha256: '1'.repeat(64),
    reference: ['Bonjour, musée.'], referenceSha256: '2'.repeat(64), bytes: 42 };
  const alignment = await builds.enqueueAlignment('c'.repeat(64), code, alignmentInput);
  assert(alignment);
  assert.equal((await builds.enqueueAlignment('c'.repeat(64), code, alignmentInput))?.id, alignment.id);
  assert.equal(await builds.enqueueAlignment('c'.repeat(64), code, { ...alignmentInput, referenceSha256: '3'.repeat(64) }), null);
  assert.equal(await builds.enqueue('c'.repeat(64), code), null);
  assert.equal((await builds.latest())?.id, delayed.job.id);
  await builds.dispatching(alignment.id);
  assert.equal(await builds.claim(alignment.id, code, 44, 1), null);
  await builds.dispatched(alignment.id, 44);
  const claimed = await builds.claim(alignment.id, code, 44, 1);
  assert.equal(claimed?.draft, '{}');
  assert.deepEqual(JSON.parse(claimed?.alignment_input ?? 'null'), alignmentInput);
  assert.equal(await builds.finish(alignment.id, code, 44, 1, version), null);
  assert.equal(await builds.finishAlignment(alignment.id, code, 44, 2, '{}'), null);
  assert.equal((await builds.finishAlignment(alignment.id, code, 44, 1, '{}'))?.id, alignment.id);
  assert.equal((await builds.latestAlignment(alignmentInput))?.status, 'ready');
  assert.equal((await builds.latestAlignment(alignmentInput, alignment.id))?.id, alignment.id);
  assert.equal(await builds.latestAlignment(alignmentInput, id), null);
  assert.equal(await builds.latestAlignment({ ...alignmentInput, audioSha256: 'b'.repeat(64) }), null);
  assert.equal((await builds.load(alignment.id))?.public_version, null);

  const selection = studioSelection({ station: '23', operation: 'synthesize', languages: ['fr', 'en'] });
  assert(selection);
  const requestId = '30000000-0000-4000-8000-000000000000';
  const studio = await builds.enqueueStudio('c'.repeat(64), code, selection, requestId);
  assert(studio);
  assert.equal(studio.id, requestId);
  assert.equal((await builds.enqueueStudio('c'.repeat(64), code, { ...selection, languages: ['en', 'fr'] }))?.id, studio.id);
  assert.equal(await builds.enqueueStudio('c'.repeat(64), code, { ...selection, station: '22' }), null);
  assert.deepEqual((await builds.summaries(studio.id)).jobs[0], {
    id: studio.id, kind: 'synthesize', station: '23', languages: ['fr', 'en'], status: 'queued', runId: null,
    createdAt: time, updatedAt: time, canCancel: true, resultAvailable: false, errorCount: null, audioSha256: null,
    revision: 'c'.repeat(64), version: null,
  });
  assert.equal((await builds.summaries()).activeCount, 1);
  assert.equal((await builds.summaries(alignment.id)).jobs[0].kind, 'alignment');
  assert.equal((await builds.summaries(alignment.id)).jobs[0].resultAvailable, true);
  assert.equal((await builds.summaries(alignment.id)).jobs[0].audioSha256, alignmentInput.audioSha256);
  assert.equal(await builds.latestStudio('22', studio.id), null);
  await builds.dispatching(studio.id);
  assert.equal(await builds.dispatching(studio.id), null, 'repeat requests cannot dispatch twice');
  await builds.dispatched(studio.id, 45);
  sqlite.prepare('UPDATE editorial_draft SET draft=? WHERE slot=1').run('{"title":"Nouvelle correction"}');
  const snapshot = await builds.claim(studio.id, code, 45, 1);
  assert.equal(snapshot?.draft, '{"title":"Modified"}');
  assert.deepEqual(JSON.parse(snapshot?.alignment_input ?? 'null'), selection);
  await builds.claim(studio.id, code, 45, 2);
  assert.equal(await builds.stageStudioMedia(studio.id, code, 45, 1, 'en', '{}'), null);
  assert.equal(await builds.finishStudio(studio.id, code, 45, 1, '{}'), null);
  assert.equal((await builds.stageStudioMedia(studio.id, code, 45, 2, 'en', '{"attempt":2}'))?.id, studio.id);
  assert.equal((await builds.finishStudio(studio.id, code, 45, 2, '{"results":[{"language":"fr","error":"private-detail"}]}'))?.id, studio.id);
  assert.equal((await builds.enqueueStudio('c'.repeat(64), code, selection, requestId))?.status, 'ready');
  assert.equal(await builds.enqueueStudio('c'.repeat(64), code, { ...selection, station: '22' }, requestId), null);
  const summaries = await builds.summaries();
  assert.equal(summaries.activeCount, 0);
  assert.equal(summaries.jobs.find(job => job.id === studio.id)?.resultAvailable, true);
  assert.equal(summaries.jobs.find(job => job.id === studio.id)?.errorCount, 1);
  assert.doesNotMatch(JSON.stringify(summaries), /Nouvelle correction|Bonjour, musée|private-detail|results|draft|alignment_input/);
  assert.equal((await builds.latestStudio('23'))?.id, studio.id);
  assert.equal((sqlite.prepare('SELECT draft FROM editorial_build WHERE id=?').get(studio.id))?.draft, '{}');
  assert.equal((sqlite.prepare('SELECT draft FROM editorial_draft WHERE slot=1').get())?.draft, '{"title":"Nouvelle correction"}');
  assert.equal((await builds.latest())?.id, delayed.job.id);
  const deliberateRetry = await builds.enqueueStudio('c'.repeat(64), code, selection);
  assert(deliberateRetry && deliberateRetry.id !== studio.id);
  assert.equal((await builds.cancelStudio(selection.station, deliberateRetry.id))?.id, deliberateRetry.id);
  assert.equal((await builds.summaries(deliberateRetry.id)).jobs[0].status, 'cancelled');
  const preview = studioSelection({ station: '23', operation: 'preview', languages: ['fr'], previewText: '1944' })!;
  const previewJob = await builds.enqueueStudio('c'.repeat(64), code, preview);
  assert(previewJob);
  await builds.dispatching(previewJob.id);
  await builds.dispatched(previewJob.id, 46);
  await builds.claim(previewJob.id, code, 46, 1);
  await builds.finishStudio(previewJob.id, code, 46, 1, '{"results":[],"previews":{"fr":"fixture"}}');
  assert.equal((await builds.enqueueStudio('c'.repeat(64), code, preview))?.id, previewJob.id);
  const newExcerpt = await builds.enqueueStudio('c'.repeat(64), code, { ...preview, previewText: '1945' });
  assert(newExcerpt && newExcerpt.id !== previewJob.id);
  await builds.cancelStudio('23', newExcerpt.id);
  time += 3_600_001;
  assert.notEqual((await builds.enqueueStudio('c'.repeat(64), code, preview))?.id, previewJob.id);
});

test('the GitHub dispatch carries only a build identifier and uses the TESTv1 branch', async () => {
  let dispatches = 0;
  const dispatcher = createGitHubBuildDispatch('fixture', async (url, init) => {
    assert.equal(new URL(String(url)).origin, 'https://api.github.com');
    assert.equal(init?.redirect, 'manual');
    if (init?.method === 'GET') return Response.json({ id: Number(buildRepositoryId), private: false, archived: false });
    assert(new URL(String(url)).pathname.endsWith(`/repos/${buildRepository}/actions/workflows/${buildWorkflow}/dispatches`));
    assert.deepEqual(JSON.parse(String(init?.body)), { ref: buildBranch, inputs: { build_id: version } });
    dispatches++;
    return Response.json({ workflow_run_id: 44 });
  });
  assert(await dispatcher.verifyRepository());
  assert.equal(await dispatcher.start({ id: version } as Parameters<typeof dispatcher.start>[0]), 44);
  assert.equal(dispatches, 1);
});

test('a signed GitHub token is accepted only for the published TESTv1 workflow and expected audience', async () => {
  const keys = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const jwk = { ...await crypto.subtle.exportKey('jwk', keys.publicKey), alg: 'RS256', kid: 'sample-key' };
  const now = 1_790_000_000;
  const claims = { iss: 'https://token.actions.githubusercontent.com', aud: buildAudience, repository: buildRepository,
    repository_id: buildRepositoryId, repository_visibility: 'public', event_name: 'workflow_dispatch', runner_environment: 'github-hosted',
    ref: `refs/heads/${buildBranch}`, workflow_ref: `${buildRepository}/.github/workflows/${buildWorkflow}@refs/heads/${buildBranch}`,
    workflow_sha: code, sha: code, run_id: '44', run_attempt: '2', iat: now - 1, nbf: now - 1, exp: now + 240 };
  const verify = createGitHubBuildIdentity(async (url) => {
    assert.equal(String(url), claims.iss + '/.well-known/jwks');
    return Response.json({ keys: [jwk] });
  }, () => now * 1000);
  const base64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const signed = async (change: object = {}, invalidSignature = false) => {
    const input = `${base64({ alg: 'RS256', kid: jwk.kid })}.${base64({ ...claims, ...change })}`;
    const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, Buffer.from(input));
    const encoded = invalidSignature ? 'AAA' : Buffer.from(signature).toString('base64url');
    return new Request(buildAudience, { headers: { Authorization: `Bearer ${input}.${encoded}` } });
  };
  assert.deepEqual(await verify(await signed()), { runId: 44, attempt: 2, commit: code });
  for (const wrong of [{ aud: 'https://unrelated.example.test' }, { repository_id: '45' }, { ref: 'refs/heads/main' },
    { event_name: 'pull_request' }, { workflow_sha: 'f'.repeat(40) }, { exp: now - 1 }]) assert.equal(await verify(await signed(wrong)), null);
  assert.equal(await verify(await signed({}, true)), null);
});

test('a runner cannot read a private snapshot or submit assets without a verified GitHub identity', async () => {
  const env = { EDITORIAL_DRAFTS: { prepare: () => assert.fail('an unauthenticated request must not reach D1') },
    MEDIA_STORAGE_URL: 'https://testv1fixture.supabase.co', MEDIA_STORAGE_KEY: 'test-storage-key',
    TESTV1_PUBLICATION_TOKEN: 'test-publish-key', TESTV1_PREVIEW_PROTECTED: 'true' };
  for (const step of ['claim', 'media/' + 'a'.repeat(64), 'manifest', 'assets', 'complete']) {
    const url = `${buildAudience}/builds/${version}/${step}`;
    assert.equal((await serveCloudflareBuild(new Request(url, { method: step.startsWith('media/') ? 'GET' : 'POST' }), env, '')).status, 403);
  }
});

test('a candidate preview requires the TESTv1 Cloudflare Access challenge without following redirects', async () => {
  const url = versionPreviewUrl(version);
  assert.equal(url, 'https://00000000-dday-audioguide-testv1.brandonbudia19.workers.dev/');
  const redirectsTo = (location: string) => async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), url);
    assert.equal(init?.redirect, 'manual');
    return new Response(null, { status: 302, headers: { Location: location } });
  };
  assert(await verifiesPrivateVersion(version, redirectsTo('https://soft-frost-d63d.cloudflareaccess.com/cdn-cgi/access/login/testv1')));
  assert.equal(await verifiesPrivateVersion(version, redirectsTo('https://elsewhere.test/cdn-cgi/access/login/testv1')), false);
  assert.equal(await verifiesPrivateVersion(version, async () => new Response(null, { status: 200 })), false);
});
