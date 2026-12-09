import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, sep } from 'node:path';
import { buildEditorialCandidate } from './candidate-build';
import { editorialCatalog } from './catalogue';
import { buildAudience, buildBranch, buildId, buildRepository, codeCommit } from './cloudflare-build-jobs';
import { isVisitorAsset, visitorContentTypes } from './visitor-assets';
import type { EditorialDraft } from './releases';

const id = process.env.TESTV1_BUILD_ID ?? '';
const runnerTemp = process.env.RUNNER_TEMP ?? '';
const gitSha = process.env.GITHUB_SHA ?? '';
if (!buildId.test(id) || !isAbsolute(runnerTemp) || !codeCommit.test(gitSha) ||
    process.env.GITHUB_REPOSITORY !== buildRepository || process.env.GITHUB_REF !== `refs/heads/${buildBranch}` ||
    process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !== gitSha) {
  throw new Error('Unsupported TESTv1 GitHub Actions execution');
}

let token = '';
let refreshAt = 0;
async function oidc() {
  if (token && Date.now() < refreshAt) return token;
  const url = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL ?? '');
  const requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.actions.githubusercontent.com') || !requestToken) throw new Error('GitHub OIDC unavailable');
  url.searchParams.set('audience', buildAudience);
  const response = await fetch(url, { headers: { Authorization: 'Bearer ' + requestToken }, redirect: 'error', signal: AbortSignal.timeout(10_000) });
  const result = await response.json() as { value?: string };
  if (!response.ok || !result.value) throw new Error('GitHub OIDC request rejected');
  token = result.value;
  refreshAt = Date.now() + 180_000;
  return token;
}

async function broker(step: string, value?: object | FormData) {
  const headers = new Headers({ Authorization: 'Bearer ' + await oidc() });
  if (value && !(value instanceof FormData)) headers.set('Content-Type', 'application/json');
  const response = await fetch(`${buildAudience}/builds/${id}/${step}`, { method: value ? 'POST' : 'GET', headers,
    body: value instanceof FormData ? value : value ? JSON.stringify(value) : undefined, redirect: 'error', signal: AbortSignal.timeout(90_000) });
  if (!response.ok) {
    const failure = await response.json().catch(() => null) as { code?: unknown } | null;
    const code = typeof failure?.code === 'string' && /^(?:asset-upload-incomplete|public-baseline|private-preview|build-service|cloudflare-http-[1-5]\d\d)$/.test(failure.code)
      ? `, ${failure.code}` : '';
    throw new BuildServiceResponseError(`HTTP ${response.status}${code}`);
  }
  return response;
}
class BuildServiceResponseError extends Error {}

let phase = 'claim';
try {
  const claim = await broker('claim', {});
  const { draft } = await claim.json() as { draft: EditorialDraft };
  const workspace = await mkdtemp(join(runnerTemp, 'dday-testv1-'));
  const output = join(workspace, 'visitor');
  const media = new Map<string, string>();
  process.env.VITE_EDITORIAL_AUTH_READY = 'true';
  process.env.VITE_EDITORIAL_SIGN_IN_URL = 'https://dday-editorial-testv1.brandonbudia19.workers.dev/connexion';
  phase = 'media';
  for (const { sha256, bytes } of draft.stations.flatMap(station => station.media)) {
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error('Invalid media checksum');
    if (media.has(sha256)) continue;
    const data = Buffer.from(await (await broker('media/' + sha256)).arrayBuffer());
    if (data.length !== bytes || createHash('sha256').update(data).digest('hex') !== sha256) throw new Error('Private media checksum changed');
    const path = join(workspace, sha256);
    await writeFile(path, data, { flag: 'wx' });
    media.set(sha256, path);
  }
  phase = 'compile';
  const built = await buildEditorialCandidate({ outputDirectory: output, draft, mediaPath: async sha256 => {
    const path = media.get(sha256);
    if (!path) throw new Error('Private media missing');
    return path;
  } });
  const allowedAudio = new Set([...editorialCatalog.stations.flatMap(station => station.audio.filter(audio => audio.status !== 'unavailable').map(audio => audio.url.split('?')[0])),
    ...built.audio.map(audio => audio.url.split('?')[0])]);
  const manifest: Record<string, { hash: string; size: number }> = Object.create(null);
  const files = new Map<string, { file: string; type: string; size: number }>();
  phase = 'manifest';
  for (const entry of await readdir(output, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    const path = '/' + relative(output, file).split(sep).join('/');
    const extension = extname(file);
    const type = visitorContentTypes.get(extension);
    if (!type || !isVisitorAsset(path, allowedAudio)) continue;
    const data = await readFile(file);
    const hash = createHash('sha256').update(data).update(extension).digest('hex').slice(0, 32);
    manifest[path] = { hash, size: data.length };
    files.set(hash, { file, type, size: data.length });
  }
  const { buckets } = await (await broker('manifest', manifest)).json() as { buckets: string[][] };
  phase = 'upload';
  for (const bucket of buckets) {
    let batch = new FormData();
    let size = 0;
    for (const hash of bucket) {
      const asset = files.get(hash);
      if (!asset) throw new Error('Unrecognized visitor asset');
      if (size && size + asset.size > 12 * 1024 ** 2) { await broker('assets', batch); batch = new FormData(); size = 0; }
      const data = await readFile(asset.file);
      batch.set(hash, new Blob([data.toString('base64')], { type: asset.type }), hash);
      size += asset.size;
    }
    if (size) await broker('assets', batch);
  }
  phase = 'stage';
  const { version } = await (await broker('complete', {})).json() as { version: string };
  if (!buildId.test(version)) throw new Error('No candidate version');
  console.log('TESTv1 candidate compiled and uploaded.');
} catch (error) {
  if (phase !== 'claim') await broker('failed', {}).catch(() => undefined);
  const reason = error instanceof BuildServiceResponseError ? ` (${error.message})` : '';
  console.error(`TESTv1 candidate build stopped during ${phase}${reason}.`);
  process.exitCode = 1;
}
