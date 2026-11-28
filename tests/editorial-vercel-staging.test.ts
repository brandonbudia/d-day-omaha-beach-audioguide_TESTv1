import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createVercelStaging } from '../tools/editorial/vercel-staging';

const projectId = 'prj_museum';
const projectName = 'museum-testv1';
const teamId = 'team_museum';
const deploymentId = 'dpl_fixture';
const previewOrigin = 'https://museum-testv1-42.vercel.app';
const releaseId = 'a'.repeat(64);
const operationId = 'b'.repeat(64);
const apiToken = 'fixture-api-key';
const automationSecret = 'fixture-preview-key';
const allowedScope = 'prod_deployment_urls_and_all_previews';

type UploadRef = { file: string; sha: string; size: number };
type DeploymentRequest = { project: string; name: string; files: UploadRef[]; meta: Record<string, string> };

function hash(algorithm: 'sha1' | 'sha256', value: Uint8Array) {
  return createHash(algorithm).update(value).digest('hex');
}

async function fixture(context: TestContext) {
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(join(parent, 'dday-vercel-staging-test-'));
  context.after(async () => {
    const path = await realpath(directory);
    assert.equal(dirname(path), parent);
    assert(basename(path).startsWith('dday-vercel-staging-test-'));
    await rm(path, { recursive: true, maxRetries: 3 });
  });
  const outputDirectory = join(directory, 'candidate');
  const resources = new Map([
    ['index.html', Buffer.from('<!doctype html><title>Version de recette</title>')],
    ['manifest.json', Buffer.from('{"name":"Omaha Beach — recette"}')],
    ['sw.js', Buffer.from('void "worker fixture";')],
    ['assets/audio-fixture.mp3', Buffer.from([0x00, 0xff, 0x08, 0x80])],
  ]);
  const files = await Promise.all([...resources].map(async ([path, body]) => {
    const destination = join(outputDirectory, path);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, body);
    return { path, bytes: body.byteLength, sha256: hash('sha256', body) };
  }));
  const observed = {
    uploads: new Map<string, Buffer>(),
    requests: [] as DeploymentRequest[],
    previewChecks: [] as { path: string; authorized: boolean }[],
    lookups: [] as string[],
  };
  const state = {
    protection: allowedScope,
    baseline: true,
    anonymousDenied: true,
    acknowledgementLost: false,
    deploymentExists: false,
    visibleDeployments: 1,
    deploymentOrigin: previewOrigin,
    target: null as string | null,
    servedOverride: new Map<string, Buffer>(),
  };
  const info = () => ({
    id: deploymentId, uid: deploymentId, projectId, teamId, name: projectName, target: state.target,
    readyState: 'READY', state: 'READY', url: new URL(state.deploymentOrigin).host,
    alias: [], aliasAssigned: false, meta: observed.requests.at(-1)?.meta,
  });

  const fetchMock: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin === 'https://api.vercel.com') {
      assert.equal(request.headers.get('authorization'), `Bearer ${apiToken}`);
      assert.equal(request.headers.get('x-vercel-protection-bypass'), null);
      assert.equal(url.searchParams.get('teamId'), teamId);
      if (request.method === 'GET' && url.pathname === `/v9/projects/${projectId}`) {
        return Response.json({ id: projectId, name: projectName, accountId: teamId,
          framework: null, buildCommand: null, installCommand: null, outputDirectory: null,
          targets: state.baseline ? { production: { id: 'dpl_baseline', readyState: 'READY', target: 'production' } } : {},
          ssoProtection: { deploymentType: state.protection } });
      }
      if (request.method === 'POST' && url.pathname === '/v2/files') {
        const bytes = Buffer.from(await request.arrayBuffer());
        const digest = hash('sha1', bytes);
        assert.equal(request.headers.get('x-vercel-digest'), digest);
        if (request.headers.has('content-length')) {
          assert.equal(request.headers.get('content-length'), String(bytes.byteLength));
        }
        observed.uploads.set(digest, bytes);
        return Response.json({ urls: [] });
      }
      if (request.method === 'GET' && url.pathname === '/v6/deployments') {
        assert.equal(url.searchParams.get('projectId'), projectId);
        assert.equal(url.searchParams.get('meta-ddayOperation'), operationId);
        observed.lookups.push(request.url);
        const deployments = state.deploymentExists ? Array.from({ length: state.visibleDeployments }, (_, index) => ({
          ...info(), uid: index ? 'dpl_otherfixture' : deploymentId,
        })) : [];
        return Response.json({ deployments, pagination: { count: deployments.length, next: null, prev: null } });
      }
      if (request.method === 'POST' && url.pathname === '/v13/deployments') {
        const payload = await request.json() as DeploymentRequest;
        assert.equal(payload.project, projectId);
        assert.equal(payload.name, projectName);
        for (const field of ['target', 'alias', 'gitSource', 'customEnvironmentSlugOrId']) {
          assert(!Object.hasOwn(payload, field), `${field} must not be sent when creating a preview`);
        }
        assert.equal(payload.meta.ddayReleaseId, releaseId);
        assert.equal(payload.meta.ddayOperation, operationId);
        assert.match(payload.meta.ddayArtifactSha256, /^[a-f0-9]{64}$/);
        assert.deepEqual(new Set(payload.files.map(({ file }) => file)), new Set([...resources.keys(), 'dday-release.json', 'vercel.json']));
        for (const { file, sha, size } of payload.files) {
          const uploaded = observed.uploads.get(sha);
          assert(uploaded, `${file} must have been uploaded before creation`);
          assert.equal(size, uploaded.byteLength);
          if (file === 'dday-release.json') {
            assert.deepEqual(JSON.parse(uploaded.toString()), { releaseId, artifactSha256: payload.meta.ddayArtifactSha256 });
          } else if (file === 'vercel.json') {
            assert(JSON.parse(uploaded.toString()).headers.some(({ source }: { source: string }) => source === '/dday-release.json'));
          } else assert.deepEqual(uploaded, resources.get(file));
        }
        observed.requests.push(payload);
        state.deploymentExists = true;
        if (state.acknowledgementLost) throw new TypeError('Simulated connection loss after deployment creation');
        return Response.json(info());
      }
      if (request.method === 'GET' && url.pathname === `/v13/deployments/${deploymentId}` && state.deploymentExists) {
        return Response.json(info());
      }
    }
    if (url.origin === previewOrigin && request.method === 'GET') {
      assert.equal(request.redirect, 'manual');
      assert.equal(request.headers.get('authorization'), null);
      const bypass = request.headers.get('x-vercel-protection-bypass');
      if (bypass) assert.equal(bypass, automationSecret);
      observed.previewChecks.push({ path: url.pathname, authorized: Boolean(bypass) });
      if (!bypass && state.anonymousDenied) return new Response(null, { status: 401 });
      const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      const ref = observed.requests.at(-1)?.files.find((item) => item.file === file);
      const content = state.servedOverride.get(file) ?? (ref && observed.uploads.get(ref.sha));
      if (!content) return new Response(null, { status: 404 });
      const headers = new Headers({ 'content-length': String(content.byteLength) });
      if (file.endsWith('.json')) headers.set('content-type', 'application/json');
      return new Response(Uint8Array.from(content), { headers });
    }
    throw new Error(`Unexpected mock request: ${request.method} ${url.origin}${url.pathname}`);
  };

  const staging = () => createVercelStaging({
    projectId, projectName, teamId, token: apiToken, previewProtectionSecret: automationSecret,
    journalDirectory: join(directory, 'journal'), fetch: fetchMock,
    readRelease: async (id) => {
      assert.equal(id, releaseId);
      return { outputDirectory, files };
    },
  });
  return { staging, state, observed, outputDirectory, resources };
}

test('stages only the attested bytes in a protected preview, then verifies the proof and PWA files', async (context) => {
  const { staging, observed } = await fixture(context);
  const stage = staging();
  assert.equal(await stage.prepare(releaseId, operationId), null);
  const candidate = await stage.prepare(releaseId, operationId);
  assert.deepEqual(candidate, { releaseId, deploymentId, artifactSha256: observed.requests[0]?.meta.ddayArtifactSha256 });
  assert(candidate);
  observed.previewChecks.length = 0;
  assert.equal(await stage.verifyArtifact(candidate), true);
  assert(observed.previewChecks.some(({ path, authorized }) => path === '/dday-release.json' && !authorized));
  for (const path of ['/dday-release.json', '/', '/manifest.json', '/sw.js']) {
    assert(observed.previewChecks.some((check) => check.path === path && check.authorized), path);
  }
  assert.equal(observed.requests.length, 1);
});

test('refuses an unprotected project or a first-time deployment before uploading any bytes', async (context) => {
  const { staging, state, observed } = await fixture(context);
  const stage = staging();
  state.protection = 'preview';
  await assert.rejects(stage.prepare(releaseId, operationId), /doit être statique, initialisé, sans Git et protégé/);
  assert.equal(observed.uploads.size, 0);
  state.protection = allowedScope;
  state.baseline = false;
  await assert.rejects(stage.prepare(releaseId, operationId), /doit être statique, initialisé, sans Git et protégé/);
  assert.equal(observed.uploads.size, 0);
  assert.equal(observed.requests.length, 0);
});

test('never approves publicly reachable previews or a PWA file with the right size and wrong hash', async (context) => {
  const { staging, state, resources } = await fixture(context);
  const stage = staging();
  assert.equal(await stage.prepare(releaseId, operationId), null);
  const candidate = await stage.prepare(releaseId, operationId);
  assert(candidate);
  state.anonymousDenied = false;
  assert.equal(await stage.verifyArtifact(candidate), false);
  state.anonymousDenied = true;
  const differentWorker = Buffer.from(resources.get('sw.js')!);
  differentWorker[0] ^= 1;
  state.servedOverride.set('sw.js', differentWorker);
  assert.equal(await stage.verifyArtifact(candidate), false);
});

test('rejects a non-preview deployment and never sends the automation secret to a foreign host', async (context) => {
  const { staging, state, observed } = await fixture(context);
  const stage = staging();
  assert.equal(await stage.prepare(releaseId, operationId), null);
  const candidate = await stage.prepare(releaseId, operationId);
  assert(candidate);
  observed.previewChecks.length = 0;
  state.target = 'production';
  assert.equal(await stage.verifyArtifact(candidate), false);
  state.target = null;
  state.deploymentOrigin = 'https://not-vercel.example.org';
  assert.equal(await stage.verifyArtifact(candidate), false);
  assert.deepEqual(observed.previewChecks, []);
});

test('recovers a lost deployment response by operation id after restart without creating a duplicate', async (context) => {
  const { staging, state, observed } = await fixture(context);
  state.acknowledgementLost = true;
  assert.equal(await staging().prepare(releaseId, operationId), null);
  assert.equal(observed.requests.length, 1);
  const restarted = staging();
  state.visibleDeployments = 0;
  assert.equal(await restarted.prepare(releaseId, operationId), null);
  assert.equal(observed.requests.length, 1);
  state.visibleDeployments = 2;
  await assert.rejects(restarted.prepare(releaseId, operationId), /Plusieurs déploiements correspondent/);
  assert.equal(observed.requests.length, 1);
  state.visibleDeployments = 1;
  const candidate = await restarted.prepare(releaseId, operationId);
  assert(candidate);
  assert.equal(candidate.deploymentId, deploymentId);
  assert.equal(observed.requests.length, 1);
  assert(observed.lookups.length > 0);
  assert.equal(await restarted.verifyArtifact(candidate), true);
});

test('rechecks on-disk bytes before sending an attested file to Vercel', async (context) => {
  const { staging, observed, outputDirectory, resources } = await fixture(context);
  const differentWorker = Buffer.from(resources.get('sw.js')!);
  differentWorker[0] ^= 1;
  await writeFile(join(outputDirectory, 'sw.js'), differentWorker);
  await assert.rejects(staging().prepare(releaseId, operationId), /Une ressource du candidat a changé/);
  assert(!observed.uploads.has(hash('sha1', differentWorker)));
  assert.equal(observed.requests.length, 0);
});
