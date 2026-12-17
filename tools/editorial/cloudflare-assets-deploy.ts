import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { editorialCatalog } from './catalogue';
import { visitorHomeUrl } from './cloudflare-workshop';
import { privateStorageOrigin } from './cloudflare-media';
import { cloudflarePublicationPlan } from './cloudflare-publication';
import { codeCommit } from './cloudflare-build-jobs';
import { isVisitorAsset, visitorContentTypes, visitorAssetConfiguration } from './visitor-assets';
import { visitorAudioLengthBindings } from './visitor-audio-lengths';

const [configPath, wrangler, candidatePath, expectedActive] = process.argv.slice(2);
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const stage = process.argv.length === 6;
const stageBaseline = stage && candidatePath === '--range-baseline';
const versionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
if ((!stage && process.argv.length !== 4) || !isAbsolute(configPath) || !isAbsolute(wrangler) || account !== '99c7ae1f863e0451d885182a87552902' ||
    (stage && ((!stageBaseline && !isAbsolute(candidatePath)) || !versionId.test(expectedActive)))) {
  throw new Error('Indiquez le fichier de configuration absolu, Wrangler et le compte Cloudflare TESTv1.');
}
const config = JSON.parse(await readFile(configPath, 'utf8'));
const workshop = config.name === 'dday-editorial-testv1';
const [database, statistics] = config.d1_databases ?? [];
if ((!workshop && config.name !== 'dday-audioguide-testv1') || (workshop && stage) || config.preview_urls !== false ||
    config.workers_dev !== true || config.routes || (workshop ? config.assets || config.main !== 'worker.mjs' : config.assets?.directory !== './visitor')) {
  throw new Error('La configuration ne correspond pas au déploiement TESTv1 attendu.');
}
if (config.d1_databases && (!workshop || !database || config.d1_databases.length > 2 || database.binding !== 'EDITORIAL_DRAFTS' ||
    database.database_name !== 'dday-editorial-testv1-drafts' || database.database_id !== '4f588761-c383-4e34-b605-0833e1e48254')) {
  throw new Error('Liaison D1 hors du périmètre TESTv1.');
}
if (statistics && (statistics.binding !== 'STATISTICS_DB' || statistics.database_name !== 'dday-testv1-statistics' ||
    !versionId.test(statistics.database_id) || statistics.database_id === database.database_id)) {
  throw new Error('Liaison D1 statistique hors du périmètre TESTv1.');
}
if (config.vars?.STATISTICS_PRIVACY_APPROVED !== undefined &&
    (!workshop || !statistics || config.vars.STATISTICS_PRIVACY_APPROVED !== 'true')) {
  throw new Error('La collecte publique exige une base statistique distincte et une configuration validée.');
}
if (config.vars?.TESTV1_WORKFLOW_COMMIT !== undefined && (!workshop || !codeCommit.test(config.vars.TESTV1_WORKFLOW_COMMIT))) {
  throw new Error('Le commit du workflow TESTv1 doit être une empreinte Git complète.');
}

const publishedAudio = new Set(editorialCatalog.stations.flatMap((station) => station.audio
  .filter((audio) => audio.status !== 'unavailable').map(({ url }) => url.split('?')[0])));
const contentHash = /^[a-f0-9]{64}$/;
const candidateMedia = new Map<string, { bytes: number; sha256: string }>();
let visitorDirectory = workshop ? '' : resolve(dirname(configPath), config.assets.directory);
let candidateRevision = '';
if (stage && !stageBaseline) {
  const { outputDirectory, revision, result } = JSON.parse(await readFile(candidatePath, 'utf8'));
  if (!contentHash.test(revision) || outputDirectory !== resolve(dirname(candidatePath), 'candidate-visitor') ||
      result?.addedIds?.length !== 1 || result.addedIds[0] !== '23' || result.archivedIds?.length !== 0 ||
      result.activeIds?.length !== editorialCatalog.stations.length + 1 || result.audio?.length !== 1 || result.covers?.length !== 1) {
    throw new Error('Le paquet doit correspondre à la seule station de recette 23.');
  }
  const [audio] = result.audio;
  const [cover] = result.covers;
  if (![audio, cover].every(({ sha256, bytes }) => contentHash.test(sha256) && Number.isSafeInteger(bytes) && bytes > 0) ||
      audio.id !== '23' || audio.language !== 'fr' || audio.url.split('?')[0] !== `/audio/fr/${audio.sha256}/stop-23.mp3` ||
      !new RegExp(`^/images/editorial/${cover.sha256}\\.png$`).test(cover.url.split('?')[0])) {
    throw new Error('Les médias de la station de recette ne correspondent pas au manifeste attendu.');
  }
  for (const media of [audio, cover]) candidateMedia.set(media.url.split('?')[0], media);
  visitorDirectory = outputDirectory;
  candidateRevision = revision;
}
async function visitorManifest(directory: string) {
  const manifest: Record<string, { hash: string; size: number }> = Object.create(null);
  const audio = new Set([...publishedAudio, ...candidateMedia.keys()]);
  const byHash = new Map<string, { file: string; type: string; size: number }>();
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    const url = '/' + relative(directory, file).split(sep).join('/');
    const extension = extname(file);
    const type = visitorContentTypes.get(extension);
    if (!type || !isVisitorAsset(url, audio)) continue;
    const bytes = await readFile(file);
    if (bytes.length > 25 * 1024 * 1024) throw new Error('Un fichier dépasse la limite des Assets Workers.');
    const expected = candidateMedia.get(url);
    if (expected && (bytes.length !== expected.bytes || createHash('sha256').update(bytes).digest('hex') !== expected.sha256)) {
      throw new Error('Le fichier de recette ne correspond pas à son empreinte.');
    }
    const hash = createHash('sha256').update(bytes).update(extension).digest('hex').slice(0, 32);
    manifest[url] = { hash, size: bytes.length };
    byHash.set(hash, { file, type, size: bytes.length });
  }
  const required = ['/index.html', '/sw.js', '/manifest.json', ...publishedAudio, ...candidateMedia.keys()];
  if (required.some((url) => !manifest[url])) throw new Error('Le paquet ne contient pas tous les fichiers attendus.');
  if (!Object.keys(manifest).some((url) => url.startsWith('/offline-shell-worker-'))) throw new Error('Le paquet ne contient pas le worker hors connexion.');
  return { manifest, byHash };
}

const oauth = stage ? null : JSON.parse(execFileSync(process.execPath, [wrangler, 'auth', 'token', '--json'], { encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, WRANGLER_SEND_METRICS: 'false',
    WRANGLER_WRITE_LOGS: 'false', CLOUDFLARE_AUTH_USE_KEYRING: 'true',
    CLOUDFLARE_AUTH_PROFILE: 'dday-testv1' } }));
const accessToken = stage ? process.env.TESTV1_WORKER_EDITOR_TOKEN : oauth?.type === 'oauth' && oauth.token;
if (!accessToken) throw new Error('L’authentification TESTv1 requise pour cette opération est indisponible.');

const api = `https://api.cloudflare.com/client/v4/accounts/${account}/workers`;
const script = `/scripts/${config.name}`;
async function call<T>(path: string, method: string, label: string, body?: string | FormData, token = accessToken) {
  const headers = new Headers({ Authorization: `Bearer ${token}` });
  if (typeof body === 'string') headers.set('Content-Type', 'application/json');
  const response = await fetch(api + path, { method, headers, body, redirect: 'error', signal: AbortSignal.timeout(180_000) });
  const payload = await response.json() as { success?: boolean; result?: T; errors?: { code?: number }[] };
  if (!response.ok || !payload.success) {
    throw new Error(`${label} · HTTP ${response.status} · ${payload.errors?.map(({ code }) => code).filter(Boolean).join(', ') || 'aucun code Cloudflare'}`);
  }
  return { status: response.status, result: payload.result as T };
}
async function assertActiveVersion() {
  const { result } = await call<{ deployments: { versions: { version_id: string; percentage: number }[] }[] }>(`${script}/deployments`, 'GET', 'Version publique');
  const versions = result.deployments[0]?.versions;
  if (versions?.length !== 1 || versions[0].version_id !== expectedActive || versions[0].percentage !== 100) {
    throw new Error('La version publique a changé. Vérifiez le point de restauration avant de continuer.');
  }
}
if (stage) {
  await assertActiveVersion();
  const { result } = await call<{ enabled: boolean; previews_enabled: boolean }>(`${script}/subdomain`, 'GET', 'État du domaine TESTv1');
  if (!result.enabled || result.previews_enabled !== false) throw new Error('Les URL de versions doivent rester désactivées.');
} else {
  const listed = await call<{ id: string }[]>('/scripts', 'GET', 'Liste des Workers');
  if (listed.result.some(({ id }) => id === config.name) !== workshop) {
    throw new Error('Le Worker privé doit exister et le nom du nouveau Worker public doit rester libre.');
  }
}
async function visitorUpload() {
  const { manifest, byHash } = await visitorManifest(visitorDirectory);
  const lengths = Object.fromEntries(Object.entries(manifest).filter(([path]) => path.endsWith('.mp3')).map(([path, asset]) => [path, asset.size]));
  console.log(`${config.name} · ${Object.keys(manifest).length} fichiers autorisés`);
  const session = await call<{ jwt: string; buckets: string[][] }>(`${script}/assets-upload-session`, 'POST', 'Manifeste des fichiers', JSON.stringify({ manifest }));
  const pending = session.result.buckets.flat();
  if (!pending.length) return { jwt: session.result.jwt, lengths };
  const batches: string[][] = [];
  for (const bucket of session.result.buckets) {
    let batch: string[] = [];
    let size = 0;
    for (const hash of bucket) {
      const asset = byHash.get(hash);
      if (!asset) throw new Error('Cloudflare a demandé un fichier hors du manifeste.');
      if (batch.length && size + asset.size > 12 * 1024 * 1024) {
        batches.push(batch);
        batch = [];
        size = 0;
      }
      batch.push(hash);
      size += asset.size;
    }
    if (batch.length) batches.push(batch);
  }
  let sent = 0;
  for (const batch of batches) {
    const form = new FormData();
    for (const hash of batch) {
      const { file, type } = byHash.get(hash)!;
      form.set(hash, new Blob([(await readFile(file)).toString('base64')], { type }), hash);
    }
    const uploadFiles = () => call<{ jwt?: string } | null>('/assets/upload?base64=true', 'POST', 'Téléversement des fichiers', form, session.result.jwt);
    let uploaded;
    try { uploaded = await uploadFiles(); }
    catch (error) {
      if (!(error instanceof TypeError)) throw error;
      uploaded = await uploadFiles();
    }
    sent += batch.length;
    if (sent % 10 < batch.length || sent === pending.length) console.log(`${sent} / ${pending.length} fichiers transférés`);
    if (uploaded.status === 201 && uploaded.result?.jwt) return { jwt: uploaded.result.jwt, lengths };
  }
  throw new Error('Cloudflare n’a pas confirmé le transfert complet.');
}

const visitorAssets = workshop ? null : await visitorUpload();
const metadata = {
  compatibility_date: config.compatibility_date,
  annotations: { 'workers/message': stageBaseline ? 'TESTv1 · plages HTTP sur les pistes existantes'
    : stage ? `TESTv1 · station 23 · brouillon ${candidateRevision.slice(0, 12)}` : 'TESTv1 · raccordement atelier et connexion' },
  ...(workshop
    ? { main_module: 'worker.mjs', compatibility_flags: ['nodejs_compat', 'global_fetch_strictly_public'],
      bindings: [
        ...(config.vars?.VISITOR_HOME_URL === undefined ? [] : [{ name: 'VISITOR_HOME_URL', type: 'plain_text', text: visitorHomeUrl(config.vars.VISITOR_HOME_URL) }]),
        ...(config.vars?.MEDIA_STORAGE_URL === undefined ? [] : [{ name: 'MEDIA_STORAGE_URL', type: 'plain_text', text: privateStorageOrigin(config.vars.MEDIA_STORAGE_URL) }]),
        ...(config.vars?.TESTV1_PUBLICATION_PLAN === undefined ? [] : [{ name: 'TESTV1_PUBLICATION_PLAN', type: 'plain_text',
          text: JSON.stringify(cloudflarePublicationPlan(config.vars.TESTV1_PUBLICATION_PLAN)) }]),
        ...(config.vars?.TESTV1_PUBLICATION_PLAN && process.env.TESTV1_WORKER_EDITOR_TOKEN ? [{ name: 'TESTV1_PUBLICATION_TOKEN', type: 'secret_text',
          text: process.env.TESTV1_WORKER_EDITOR_TOKEN }] : []),
        ...(config.vars?.TESTV1_WORKFLOW_COMMIT ? [{ name: 'TESTV1_WORKFLOW_COMMIT', type: 'plain_text', text: config.vars.TESTV1_WORKFLOW_COMMIT }] : []),
        ...(config.vars?.TESTV1_PREVIEW_PROTECTED === 'true' ? [{ name: 'TESTV1_PREVIEW_PROTECTED', type: 'plain_text', text: 'true' }] : []),
        ...(database ? [{ name: 'EDITORIAL_DRAFTS', type: 'd1', id: database.database_id }] : []),
        ...(statistics ? [{ name: 'STATISTICS_DB', type: 'd1', id: statistics.database_id }] : []),
        ...(config.vars?.STATISTICS_PRIVACY_APPROVED === 'true' ? [
          { name: 'STATISTICS_PRIVACY_APPROVED', type: 'plain_text', text: 'true' },
        ] : []),
        ...(config.vars?.TESTV1_STUDIO_ENABLED === 'true' ? [{ name: 'TESTV1_STUDIO_ENABLED', type: 'plain_text', text: 'true' }] : []),
      ],
      keep_assets: false, keep_bindings: ['secret_text'], observability: { enabled: false } }
    : { assets: { jwt: visitorAssets!.jwt, config: visitorAssetConfiguration }, main_module: 'visitor.mjs',
      bindings: [{ name: 'ASSETS', type: 'assets' }, ...visitorAudioLengthBindings(visitorAssets!.lengths)] }),
};
const upload = new FormData();
upload.set('metadata', JSON.stringify(metadata));
if (workshop) upload.set('worker.mjs', new Blob([await readFile(join(dirname(configPath), 'worker.mjs'))], { type: 'application/javascript+module' }), 'worker.mjs');
else {
  const module = await build({ entryPoints: [fileURLToPath(new URL('./cloudflare-visitor.ts', import.meta.url))],
    bundle: true, minify: true, format: 'esm', target: 'es2022', write: false });
  upload.set('visitor.mjs', new Blob([module.outputFiles[0].text], { type: 'application/javascript+module' }), 'visitor.mjs');
}
if (stage) {
  if (!('assets' in metadata) || !metadata.assets) throw new Error('Les ressources de la version TESTv1 sont absentes.');
  console.log(JSON.stringify({ audioRouting: metadata.assets.config.run_worker_first,
    audioResources: Object.keys(visitorAssets!.lengths).length }));
  const { result } = await call<{ id: string }>(`${script}/versions`, 'POST', 'Création de la version de recette', upload);
  if (!versionId.test(result.id) || result.id === expectedActive) throw new Error('Identifiant de version de recette inattendu.');
  await assertActiveVersion();
  console.log(JSON.stringify({ staged: result.id, baseline: expectedActive, draftRevision: candidateRevision }));
  process.exit(0);
}
const deployed = await call<{ id: string; deployment_id: string }>(script, 'PUT', 'Publication du Worker', upload);
console.log(`Publication HTTP ${deployed.status} · ${deployed.result.id} · ${deployed.result.deployment_id ?? ''}`);
const domain = await call<{ enabled: boolean; previews_enabled: boolean }>(`${script}/subdomain`, 'POST', 'URL HTTPS du Worker',
  JSON.stringify({ enabled: true, previews_enabled: false }));
if (!domain.result.enabled || domain.result.previews_enabled) throw new Error('L’état de l’URL ne correspond pas au réglage attendu.');
console.log('workers.dev actif, URL de version désactivées.');
