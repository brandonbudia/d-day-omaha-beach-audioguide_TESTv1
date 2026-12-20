import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstat, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildEditorialCandidate } from './candidate-build';
import { reviewAcousticEvidence, type AcousticRequest } from './acoustic-alignment';
import { editorialCatalog } from './catalogue';
import { buildAudience, buildBranch, buildId, buildRepository, codeCommit } from './cloudflare-build-jobs';
import { isVisitorAsset, visitorContentTypes } from './visitor-assets';
import type { EditorialDraft } from './releases';
import type { StudioPlan } from './studio-jobs';
import { draftMedia } from './draft.mjs';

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

async function broker(step: string, value?: object, fileName?: string) {
  const headers = new Headers({ Authorization: 'Bearer ' + await oidc() });
  if (value instanceof Blob) {
    headers.set('Content-Type', 'application/octet-stream');
    headers.set('X-Editorial-File', encodeURIComponent(fileName ?? ''));
  } else if (value && !(value instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }
  const body = value instanceof Blob || value instanceof FormData ? value : value && JSON.stringify(value);
  const response = await fetch(`${buildAudience}/builds/${id}/${step}`, { method: value ? 'POST' : 'GET', headers,
    body, redirect: 'error', signal: AbortSignal.timeout(90_000) });
  if (!response.ok) {
    const failure = await response.json().catch(() => null) as { code?: unknown } | null;
    const code = typeof failure?.code === 'string' && /^(?:asset-upload-incomplete|public-baseline|private-preview|build-service|cloudflare-http-[1-5]\d\d(?:-\d{1,8})?)$/.test(failure.code)
      ? `, ${failure.code}` : '';
    throw new BuildServiceResponseError(response.status, `HTTP ${response.status}${code}`);
  }
  return response;
}
class BuildServiceResponseError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function claimBuild() {
  const maxRetries = 5;
  for (let retries = 0; ; retries++) {
    try { return await broker('claim', {}); }
    catch (error) {
      if (!(error instanceof BuildServiceResponseError) || error.status !== 425 || retries >= maxRetries) throw error;
      await delay(2_000);
    }
  }
}

async function privateMedia(sha256: string, bytes: number, path: string) {
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error('Invalid media checksum');
  const data = Buffer.from(await (await broker('media/' + sha256)).arrayBuffer());
  if (data.length !== bytes || createHash('sha256').update(data).digest('hex') !== sha256) throw new Error('Private media checksum changed');
  await writeFile(path, data, { flag: 'wx' });
}

async function runAlignment(input: AcousticRequest, workspace: string) {
  phase = 'alignment-setup';
  const script = resolve('scripts/observe-editorial-speech.py');
  const venv = join(workspace, 'engine');
  const python = join(venv, 'bin', 'python');
  const model = join(workspace, 'model');
  const options = { cwd: workspace, stdio: 'ignore' as const, timeout: 240_000,
    env: { PATH: process.env.PATH, HF_HOME: join(workspace, 'models'), HF_HUB_DISABLE_TELEMETRY: '1',
      HF_HUB_DISABLE_PROGRESS_BARS: '1', PYTHONNOUSERSITE: '1', PIP_DISABLE_PIP_VERSION_CHECK: '1' } };
  execFileSync('python3', ['-m', 'venv', venv], options);
  execFileSync(python, ['-m', 'pip', 'install', '--no-cache-dir', '--only-binary=:all:', 'faster-whisper==1.2.1'], options);
  execFileSync(python, [script, '--model', model, '--download'], options);

  phase = 'alignment-audio';
  const audio = join(workspace, 'source.mp3');
  const output = join(workspace, 'observations.json');
  await privateMedia(input.audioSha256, input.bytes, audio);
  phase = 'alignment-inference';
  execFileSync(python, [script, '--model', model, '--audio', audio, '--sha256', input.audioSha256,
    '--language', input.language, '--output', output], { ...options, env: { ...options.env, HF_HUB_OFFLINE: '1' } });
  phase = 'alignment-review';
  const result = reviewAcousticEvidence(input, JSON.parse(await readFile(output, 'utf8')));
  await broker('alignment', result);
  console.log('TESTv1 acoustic proposal stored for review.');
}

type StudioEngineEntry = {
  diagnostic?: string;
  language: string;
  fields?: Record<string, string>;
  file?: string;
  durationSeconds?: number;
  error?: string;
  warnings?: string[];
  spokenText?: string;
  mapping?: unknown[];
};
const engineLanguages = new Set(['fr', 'en', 'de', 'it', 'es', 'nl', 'pl']);
const studioErrors = new Set(['engine-failed', 'glossary-mismatch', 'empty-result', 'invalid-output', 'budget-exceeded']);
const studioDiagnostics = new Set(['AttributeError', 'ImportError', 'KeyError', 'ModuleNotFoundError', 'OSError',
  'RuntimeError', 'TypeError', 'ValueError', 'Other']);
const previewLimit = 180_000;
const trackLimit = 12 * 1024 ** 2;

async function runStudio(plan: StudioPlan, workspace: string) {
  phase = 'studio-setup';
  const operation = plan?.operation;
  if (operation !== 'translate' && operation !== 'preview' && operation !== 'synthesize') {
    throw new Error('Unsupported studio plan');
  }
  const entries = Array.isArray(plan.entries) ? plan.entries : [];
  if (!entries.length || entries.length > 7 || new Set(entries.map(({ language }) => language)).size !== entries.length ||
    entries.some(({ language }) => !engineLanguages.has(language)) || (operation === 'preview' && entries.length !== 1)) {
    throw new Error('Invalid studio selection');
  }

  const root = resolve('scripts');
  const script = join(root, 'run-studio-engine.py');
  const models = join(workspace, 'models');
  const venv = join(workspace, 'engine');
  const python = join(venv, 'bin', 'python');
  const deadline = Date.now() + 14 * 60_000;
  const deliveryReserve = 150_000;
  const options = { cwd: workspace, stdio: 'ignore' as const, timeout: 360_000,
    env: { PATH: process.env.PATH, HF_HOME: join(models, 'cache'), HF_HUB_DISABLE_TELEMETRY: '1',
      HF_HUB_DISABLE_PROGRESS_BARS: '1', HF_HUB_DISABLE_XET: '1', PYTHONNOUSERSITE: '1',
      PIP_DISABLE_PIP_VERSION_CHECK: '1', PIP_CONFIG_FILE: '/dev/null', PIP_NO_INPUT: '1' } };
  const setup = (command: string, arguments_: string[], timeout: number) => {
    const remaining = deadline - Date.now() - deliveryReserve;
    if (remaining <= 0) throw new Error('Studio setup budget elapsed');
    execFileSync(command, arguments_, { ...options, timeout: Math.min(timeout, remaining) });
  };
  const install = ['-m', 'pip', 'install', '--no-cache-dir', '--only-binary=:all:'];
  setup('python3', ['-m', 'venv', venv], 60_000);
  if (operation === 'translate') {
    setup(python, [...install, 'torch==2.7.1+cpu', '--index-url', 'https://download.pytorch.org/whl/cpu'], 240_000);
  }
  const requirements = join(root, operation === 'translate' ? 'studio-translation-requirements.txt' : 'studio-voice-requirements.txt');
  setup(python, [...install, '-r', requirements, '--index-url', 'https://pypi.org/simple'], 120_000);
  if (operation !== 'translate') setup(python, [...install, '--no-deps', 'num2words==0.5.14', '--index-url', 'https://pypi.org/simple'], 120_000);
  setup(python, [script, '--prepare', '--operation', operation, '--models', models,
    ...(operation === 'translate' ? ['--languages', entries.map(({ language }) => language).join(',')] : [])], 390_000);

  phase = 'studio-inference';
  const input = join(workspace, 'request.json');
  const output = join(workspace, 'result.json');
  const engineEntries = entries.map((entry) => 'fields' in entry
    ? { language: entry.language, fields: entry.fields }
    : { language: entry.language, text: entry.text, voice: entry.voice, speed: entry.speed,
      pauseMs: entry.pauseMs, gainDb: entry.gainDb, pronunciations: entry.pronunciations });
  await writeFile(input, JSON.stringify({ entries: engineEntries, glossary: plan.glossary }), { flag: 'wx', mode: 0o600 });
  const seconds = Math.min(300, Math.floor((deadline - Date.now() - deliveryReserve) / 1000));
  if (seconds < 30) throw new Error('Studio inference budget elapsed');
  execFileSync(python, [script, '--operation', operation, '--models', models, '--input', input, '--output', output,
    '--budget-seconds', String(seconds)],
    { ...options, timeout: (seconds + 30) * 1000, env: { ...options.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' } });

  phase = 'studio-delivery';
  if ((await lstat(output)).size > 1024 * 1024) throw new Error('Studio output too large');
  const payload = JSON.parse(await readFile(output, 'utf8')) as { results?: StudioEngineEntry[] };
  const generated = Array.isArray(payload.results) ? payload.results : [];
  const results: StudioEngineEntry[] = [];
  // Reserve space for broker metadata and per-language error results, so an
  // exceptionally long batch cannot discard already successful languages.
  const fits = (result: object) => Buffer.byteLength(JSON.stringify({ results: [...results, result] })) <= 220_000;
  for (const { language } of entries) {
    const matches = generated.filter((entry) => entry?.language === language);
    const item = matches.length === 1 ? matches[0] : undefined;
    if (!item || item.error) {
      const error = item?.error ?? '';
      if (item?.diagnostic && studioDiagnostics.has(item.diagnostic)) {
        console.log(`TESTv1 studio ${operation} (${language}): ${item.diagnostic}`);
      }
      results.push({ language, error: studioErrors.has(error) ? error : 'engine-failed' });
      continue;
    }
    if (operation === 'translate') {
      if (item.fields && typeof item.fields === 'object' && !Array.isArray(item.fields)) {
        const proposal = { language, fields: item.fields, warnings: item.warnings };
        results.push(fits(proposal) ? proposal : { language, error: 'invalid-output' });
      } else {
        results.push({ language, error: 'invalid-output' });
      }
      continue;
    }
    if (Date.now() >= deadline) {
      results.push({ language, error: 'budget-exceeded' });
      continue;
    }
    const fileName = `studio-${language}.mp3`;
    const duration = item.durationSeconds;
    const limit = operation === 'preview' ? previewLimit : trackLimit;
    const mediaPath = join(workspace, fileName);
    const stat = item.file === fileName ? await lstat(mediaPath).catch(() => undefined) : undefined;
    if (!stat?.isFile() || stat.size <= 0 || stat.size > limit || typeof duration !== 'number' ||
      !Number.isFinite(duration) || duration <= 0 || duration > (operation === 'preview' ? 15 : 600)) {
      results.push({ language, error: 'invalid-output' });
      continue;
    }
    let proposal = { language, durationSeconds: duration, spokenText: item.spokenText, mapping: item.mapping, warnings: item.warnings };
    if (!fits(proposal)) proposal = { ...proposal, mapping: undefined, warnings: [...(item.warnings ?? []), 'mapping-limited'] };
    if (!fits(proposal)) {
      results.push({ language, error: 'invalid-output' });
      continue;
    }
    try {
      await (await broker(`studio-media/${language}`, new Blob([await readFile(mediaPath)]), fileName)).body?.cancel();
      results.push(proposal);
    } catch (error) {
      if (error instanceof BuildServiceResponseError && [401, 403, 409].includes(error.status)) throw error;
      results.push({ language, error: 'storage-failed' });
    }
  }
  await broker('studio', { results });
  console.log('TESTv1 studio proposals stored for review.');
}

async function runCandidate(draft: EditorialDraft, workspace: string) {
  const output = join(workspace, 'visitor');
  const media = new Map<string, string>();
  process.env.VITE_EDITORIAL_AUTH_READY = 'true';
  process.env.VITE_EDITORIAL_SIGN_IN_URL = 'https://dday-editorial-testv1.brandonbudia19.workers.dev/connexion';
  phase = 'media';
  for (const { sha256, bytes } of draftMedia(draft)) {
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error('Invalid media checksum');
    if (media.has(sha256)) continue;
    const path = join(workspace, sha256);
    await privateMedia(sha256, bytes, path);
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
}

let phase = 'claim';
try {
  const claim = await claimBuild();
  const input = await claim.json() as { alignment: AcousticRequest } | { draft: EditorialDraft } | { studio: StudioPlan };
  const workspace = await mkdtemp(join(runnerTemp, 'dday-testv1-'));
  if ('studio' in input) await runStudio(input.studio, workspace);
  else if ('alignment' in input) await runAlignment(input.alignment, workspace);
  else await runCandidate(input.draft, workspace);
} catch (error) {
  if (phase !== 'claim') await broker('failed', {}).catch(() => undefined);
  const reason = error instanceof BuildServiceResponseError ? ` (${error.message})` : '';
  console.error(`TESTv1 editorial job stopped during ${phase}${reason}.`);
  process.exitCode = 1;
}
