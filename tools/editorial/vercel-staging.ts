import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { RELEASE_PROOF_PATH, type RemoteArtifact } from './remote-publication';

export interface PublicationFiles {
  outputDirectory: string;
  files: { path: string; bytes: number; sha256: string }[];
}

const sha = /^[a-f0-9]{64}$/;
const deploymentId = /^dpl_[A-Za-z0-9]+$/;
const digest = (data: string | Uint8Array, algorithm = 'sha256') => createHash(algorithm).update(data).digest('hex');
const proofPath = RELEASE_PROOF_PATH.slice(1);
const staticConfig = Buffer.from(JSON.stringify({
  cleanUrls: true,
  rewrites: [{ source: '/(.*)', destination: '/' }],
  headers: [{ source: RELEASE_PROOF_PATH, headers: [{ key: 'Cache-Control', value: 'no-store' }] }],
}));
const reservedPathCharacters = /[%?#<>*:\\"|\p{Cc}]/u;
const maxFileSize = 30 * 1024 * 1024;

export function createVercelStaging({ projectId, projectName, teamId, token, previewProtectionSecret, journalDirectory, readRelease, fetch: fetcher = fetch }: {
  projectId: string;
  projectName: string;
  teamId?: string;
  token: string;
  previewProtectionSecret: string;
  journalDirectory: string;
  readRelease: (id: string) => Promise<PublicationFiles>;
  fetch?: typeof fetch;
}) {
  if (!/^prj_[a-zA-Z0-9]+$/.test(projectId) || !/^[a-z\d][a-z\d-]{0,99}$/.test(projectName) ||
    !token || !previewProtectionSecret || /\s/.test(token + previewProtectionSecret)) throw new Error('Configuration Vercel éditoriale invalide.');

  function call(path: string, options: RequestInit = {}, timeout = 10_000) {
    const url = new URL(path, 'https://api.vercel.com');
    if (teamId) url.searchParams.set('teamId', teamId);
    const headers = new Headers(options.headers);
    headers.set('Authorization', `Bearer ${token}`);
    return fetcher(url, { ...options, headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(timeout) });
  }

  async function loadProject() {
    const response = await call(`/v9/projects/${projectId}`);
    if (!response.ok) throw new Error('Le projet Vercel éditorial est inaccessible.');
    const project = await response.json();
    if (project.id !== projectId || project.name !== projectName || project.link ||
      project.ssoProtection?.deploymentType !== 'prod_deployment_urls_and_all_previews' ||
      project.targets?.production?.readyState !== 'READY' || !deploymentId.test(project.targets.production.id) ||
      [project.framework, project.buildCommand, project.installCommand, project.outputDirectory, project.rootDirectory].some((value) => value != null && value !== '')) {
      throw new Error('Le projet doit être statique, initialisé, sans Git et protégé pour les aperçus.');
    }
  }

  async function attest(releaseId: string) {
    if (!sha.test(releaseId)) throw new Error('Version inconnue.');
    const { outputDirectory, files } = await readRelease(releaseId);
    const root = await realpath(outputDirectory);
    const names = new Set([proofPath, 'vercel.json']);
    if (!files.length || files.length > 2000) throw new Error('Nombre de fichiers de publication hors limites.');
    for (const { path, bytes, sha256 } of files) {
      if (reservedPathCharacters.test(path) || path.split('/').some((part) => !part || part.startsWith('.')) || names.has(path) || !sha.test(sha256) ||
        !Number.isSafeInteger(bytes) || bytes < 0 || bytes > maxFileSize) throw new Error('Manifeste de publication invalide.');
      names.add(path);
    }
    const config = { path: 'vercel.json', bytes: staticConfig.length, sha256: digest(staticConfig) };
    const artifactSha256 = digest(JSON.stringify([...files, config].sort((left, right) => left.path.localeCompare(right.path, 'en')).map(({ path, bytes, sha256 }) => [path, bytes, sha256])));
    const proof = Buffer.from(JSON.stringify({ releaseId, artifactSha256 }));
    return { root, files, artifactSha256, proof };
  }

  async function upload(path: string, data: Buffer) {
    const sha = digest(data, 'sha1'); // Vercel’s file transport identifier. The artifact uses SHA-256.
    const response = await call('/v2/files', {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': `${data.length}`, 'x-vercel-digest': sha }, body: Uint8Array.from(data),
    }, 40_000);
    if (!response.ok) throw new Error('L’envoi d’un fichier candidat a échoué.');
    await response.body?.cancel();
    return { file: path, size: data.length, sha };
  }

  function belongs(deployment: Record<string, any>, releaseId: string, artifactSha256: string, operationId?: string) {
    return deployment.projectId === projectId && deployment.target === null && deployment.meta?.ddayReleaseId === releaseId &&
      deployment.meta?.ddayArtifactSha256 === artifactSha256 && (!operationId || deployment.meta?.ddayOperation === operationId);
  }

  async function locate(operationId: string) {
    const params = new URLSearchParams({ projectId, limit: '10', 'meta-ddayOperation': operationId });
    const response = await call(`/v6/deployments?${params}`);
    if (!response.ok) throw new Error('Impossible de réconcilier la demande de déploiement.');
    const { deployments } = await response.json();
    if (!Array.isArray(deployments)) throw new Error('Historique Vercel invalide.');
    const matching = deployments.filter(({ meta }) => meta?.ddayOperation === operationId);
    if (matching.length > 1) throw new Error('Plusieurs déploiements correspondent à la demande.');
    return matching[0];
  }

  return {
    async prepare(releaseId: string, operationId: string): Promise<RemoteArtifact | null> {
      const deadline = Date.now() + 15 * 60_000;
      if (!sha.test(operationId)) throw new Error('Demande inconnue.');
      const artifact = await attest(releaseId);
      const { artifactSha256 } = artifact;
      await loadProject();
      const journal = resolve(journalDirectory);
      await mkdir(journal, { recursive: true, mode: 0o700 });
      if (await realpath(journal) !== journal) throw new Error('Répertoire de publication invalide.');
      const intent = join(journal, `${operationId}.json`);
      let started = false;
      try {
        const info = await lstat(intent);
        if (!info.isFile() || info.size > 1024) throw new Error('Journal de publication invalide.');
        const saved = JSON.parse(await readFile(intent, 'utf8'));
        if (saved.releaseId !== releaseId || saved.artifactSha256 !== artifactSha256) throw new Error('Le candidat a changé depuis la demande.');
        started = true;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }

      const existing = await locate(operationId);
      if (existing) {
        if (!belongs(existing, releaseId, artifactSha256, operationId) || !deploymentId.test(existing.uid)) throw new Error('Déploiement intermédiaire incohérent.');
        if (existing.readyState === 'READY') return { releaseId, artifactSha256, deploymentId: existing.uid };
        if (['ERROR', 'CANCELED'].includes(existing.readyState)) throw new Error('Le déploiement intermédiaire a échoué.');
        return null;
      }
      if (started) return null; // The POST might have committed. Poll without repeating it.

      const files: Awaited<ReturnType<typeof upload>>[] = [];
      for (let offset = 0; offset < artifact.files.length; offset += 6) {
        if (Date.now() >= deadline) throw new Error('Le délai d’envoi des fichiers a expiré.');
        files.push(...await Promise.all(artifact.files.slice(offset, offset + 6).map(async ({ path, bytes, sha256 }) => {
          const fullPath = await realpath(join(artifact.root, path));
          if (!fullPath.startsWith(artifact.root + sep) || (await lstat(fullPath)).size !== bytes) throw new Error('Une ressource du candidat a changé.');
          const data = await readFile(fullPath);
          if (data.length !== bytes || digest(data) !== sha256) throw new Error('Une ressource du candidat a changé.');
          return upload(path, data);
        })));
      }
      files.push(await upload('vercel.json', staticConfig), await upload(proofPath, artifact.proof));
      if (Date.now() >= deadline) throw new Error('Le délai d’envoi des fichiers a expiré.');
      await loadProject();
      try { await writeFile(intent, JSON.stringify({ releaseId, artifactSha256 }), { flag: 'wx', mode: 0o600, flush: true }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null; throw error; }
      const body = { name: projectName, project: projectId, files, meta: { ddayReleaseId: releaseId, ddayArtifactSha256: artifactSha256, ddayOperation: operationId } };
      const response = await call('/v13/deployments', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }).catch(() => null);
      if (!response || response.status >= 500) { await response?.body?.cancel(); return null; }
      if (!response.ok) { await response.body?.cancel(); throw new Error('Vercel a refusé le déploiement intermédiaire.'); }
      const created = await response.json().catch(() => null);
      if (created?.target) throw new Error('Un déploiement d’aperçu était attendu.');
      return null;
    },

    async verifyArtifact(candidate: RemoteArtifact) {
      const { releaseId, artifactSha256, deploymentId: id } = candidate;
      if (!deploymentId.test(id)) return false;
      const artifact = await attest(releaseId);
      if (artifact.artifactSha256 !== artifactSha256) return false;
      await loadProject();
      const response = await call(`/v13/deployments/${id}`);
      if (!response.ok) return false;
      const deployment = await response.json();
      if (deployment.id !== id || deployment.readyState !== 'READY' || !belongs(deployment, releaseId, artifactSha256) ||
          typeof deployment.url !== 'string' || !/^[a-z0-9-]+\.vercel\.app$/.test(deployment.url)) return false;
      const origin = `https://${deployment.url}`;
      const read = (path: string, secret = false) => fetcher(new URL(path, origin), {
        cache: 'no-store', redirect: 'manual', signal: AbortSignal.timeout(20_000),
        headers: secret ? { 'x-vercel-protection-bypass': previewProtectionSecret } : {},
      });
      const access = await read(RELEASE_PROOF_PATH);
      await access.body?.cancel();
      if (![401, 403].includes(access.status)) return false;
      const marker = await read(RELEASE_PROOF_PATH, true);
      if (!marker.ok || !marker.headers.get('content-type')?.includes('application/json')) return false;
      const proof = await marker.json();
      if (proof.releaseId !== releaseId || proof.artifactSha256 !== artifactSha256) return false;
      const required = ['index.html', 'sw.js', 'manifest.json'];
      return (await Promise.all(required.map(async (name) => {
        const file = artifact.files.find(({ path }) => path === name);
        if (!file) return false;
        const delivered = await read(name === 'index.html' ? '/' : `/${name}`, true);
        if (!delivered.ok) return false;
        const bytes = Buffer.from(await delivered.arrayBuffer());
        return bytes.length === file.bytes && digest(bytes) === file.sha256;
      }))).every(Boolean);
    },
  };
}
