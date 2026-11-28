import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { editorialPermission, type EditorialSession } from './access';

export type RemotePublicationKind = 'publish' | 'restore';
export type RemotePublicationStatus = 'queued' | 'building' | 'verifying' | 'activating' | 'confirming'
  | 'published' | 'restored' | 'failed' | 'cancelled';

export interface RemoteArtifact {
  releaseId: string;
  artifactSha256: string;
  deploymentId: string;
}

export interface RemotePublicationRequest {
  kind: RemotePublicationKind;
  releaseId: string;
  expectedActive: string | null;
  expectedGeneration: number;
  idempotencyKey: string;
}

export interface RemotePublicationJob extends Omit<RemotePublicationRequest, 'idempotencyKey'> {
  id: string;
  status: RemotePublicationStatus;
  approvedBy: string;
  approvedAt: string;
  updatedAt: string;
  candidate?: RemoteArtifact;
  issue?: 'approval-lost' | 'candidate-not-verified' | 'active-changed' | 'provider-unavailable' | 'activation-unconfirmed';
  lease?: { token: string; expiresAt: number };
}

export interface RemotePublicationState {
  revision: number;
  generation: number;
  active: RemoteArtifact | null;
  jobs: RemotePublicationJob[];
}

export interface RemotePublicationStore {
  read(): Promise<RemotePublicationState>;
  compareAndSwap(expectedRevision: number, next: RemotePublicationState): Promise<boolean>;
}

export interface RemoteDeploymentProvider {
  prepare(releaseId: string, operationId: string): Promise<RemoteArtifact | null>;
  verifyCandidate(candidate: RemoteArtifact): Promise<boolean>;
  readActive(): Promise<RemoteArtifact | null>;
  activate(candidate: RemoteArtifact): Promise<void>;
}

export class RemotePublicationAccessError extends Error {
  constructor(public readonly status: 401 | 403) { super('Autorisation éditoriale requise.'); }
}
export class RemotePublicationConflict extends Error {}
export class RemotePublicationInvalid extends Error {}
/** Use only for a definitive refusal before any alias change. */
export class RemoteActivationRefused extends Error {}

const sha256 = /^[a-f0-9]{64}$/;
const identifier = /^[a-zA-Z0-9_-]{1,120}$/;
const finalStatuses = new Set<RemotePublicationStatus>(['published', 'restored', 'failed', 'cancelled']);

function sameArtifact(left: RemoteArtifact | null, right: RemoteArtifact | null) {
  if (!left || !right) return left === right;
  return left.releaseId === right.releaseId && left.artifactSha256 === right.artifactSha256 && left.deploymentId === right.deploymentId;
}

function isArtifact(input: unknown): input is RemoteArtifact {
  if (!input || typeof input !== 'object') return false;
  const { releaseId, artifactSha256, deploymentId } = input as Partial<RemoteArtifact>;
  return typeof releaseId === 'string' && sha256.test(releaseId) && typeof artifactSha256 === 'string' && sha256.test(artifactSha256) &&
    typeof deploymentId === 'string' && identifier.test(deploymentId);
}

export function createRemotePublication({ workspace, store, provider, canActivate, now = Date.now, buildLeaseMs = 120_000 }: {
  workspace: string;
  store: RemotePublicationStore;
  provider: RemoteDeploymentProvider;
  canActivate: (subject: string) => Promise<boolean>;
  now?: () => number;
  buildLeaseMs?: number;
}) {
  function authorize(session: EditorialSession | null, action: 'edit' | 'activate') {
    const result = editorialPermission(session, action, workspace, now());
    if (result !== 200) throw new RemotePublicationAccessError(result);
    return session!.subject;
  }

  const time = () => new Date(now()).toISOString();
  const cas = (state: RemotePublicationState, next: RemotePublicationState) => store.compareAndSwap(state.revision, { ...next, revision: state.revision + 1 });

  async function transition(job: RemotePublicationJob, changes: Partial<RemotePublicationJob>, activated?: RemoteArtifact) {
    const current = await store.read();
    const latest = current.jobs.find(({ id }) => id === job.id);
    if (!job.lease || latest?.lease?.token !== job.lease.token || job.lease.expiresAt <= now()) return null;
    const next = { ...latest, ...changes, updatedAt: time() };
    const state = { ...current, jobs: current.jobs.map((entry) => entry.id === job.id ? next : entry) };
    if (activated) {
      state.active = activated;
      state.generation += 1;
    }
    return await cas(current, state) ? next : null;
  }

  return {
    async read(session: EditorialSession | null) {
      authorize(session, 'edit');
      const { jobs, ...state } = await store.read();
      return { ...state, jobs: jobs.map(({ lease: _lease, ...job }) => job) };
    },

    async request(session: EditorialSession | null, input: RemotePublicationRequest) {
      const approvedBy = authorize(session, 'activate');
      const { kind, releaseId, expectedActive, expectedGeneration, idempotencyKey } = input;
      if ((kind !== 'publish' && kind !== 'restore') || typeof releaseId !== 'string' || !sha256.test(releaseId) ||
          (expectedActive !== null && (typeof expectedActive !== 'string' || !sha256.test(expectedActive))) ||
          !Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0 ||
          typeof idempotencyKey !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(idempotencyKey)) {
        throw new RemotePublicationInvalid('La demande de publication est invalide.');
      }
      const id = createHash('sha256').update(JSON.stringify([workspace, approvedBy, idempotencyKey])).digest('hex');
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const state = await store.read();
        const previous = state.jobs.find((job) => job.id === id);
        if (previous) {
          if (previous.releaseId !== releaseId || previous.kind !== kind || previous.expectedActive !== expectedActive ||
              previous.expectedGeneration !== expectedGeneration) throw new RemotePublicationConflict('Cette demande a déjà été utilisée.');
          const { lease: _lease, ...visible } = previous;
          return visible;
        }
        if (state.generation !== expectedGeneration || (state.active?.releaseId ?? null) !== expectedActive ||
            state.jobs.some((job) => !finalStatuses.has(job.status))) throw new RemotePublicationConflict('La version active ou une publication a changé.');
        if (expectedActive === releaseId) throw new RemotePublicationConflict('Cette version est déjà active.');
        if (kind === 'restore' && !state.jobs.some((job) => job.releaseId === releaseId && job.candidate &&
          (job.status === 'published' || job.status === 'restored'))) throw new RemotePublicationInvalid('Cette version ne figure pas dans l’historique publié.');
        const approvedAt = time();
        const job: RemotePublicationJob = { id, kind, releaseId, expectedActive, expectedGeneration, status: 'queued', approvedBy, approvedAt, updatedAt: approvedAt };
        if (await cas(state, { ...state, jobs: [...state.jobs, job] })) return job;
      }
      throw new RemotePublicationConflict('La demande n’a pas pu être réservée.');
    },

    async cancel(session: EditorialSession | null, id: string) {
      authorize(session, 'activate');
      const state = await store.read();
      const job = state.jobs.find((item) => item.id === id);
      if (!job) throw new RemotePublicationInvalid('Publication inconnue.');
      if (job.status === 'cancelled') return job;
      if (job.status !== 'queued' && job.status !== 'building' && job.status !== 'verifying') {
        throw new RemotePublicationConflict('La publication ne peut plus être annulée à cette étape.');
      }
      const cancelled: RemotePublicationJob = { ...job, status: 'cancelled', lease: undefined, updatedAt: time() };
      if (!await cas(state, { ...state, jobs: state.jobs.map((item) => item.id === id ? cancelled : item) })) {
        throw new RemotePublicationConflict('La publication a changé pendant l’annulation.');
      }
      return cancelled;
    },

    // Runs in a private worker. Each call advances one durable phase.
    async step() {
      const state = await store.read();
      const job = state.jobs.find((item) => !finalStatuses.has(item.status));
      if (!job || (job.lease && job.lease.expiresAt > now())) return null;
      const claimed = { ...job, lease: { token: randomUUID(), expiresAt: now() + (job.status === 'building' ? buildLeaseMs : 120_000) } };
      if (!await cas(state, { ...state, jobs: state.jobs.map((item) => item.id === job.id ? claimed : item) })) return null;
      const finish = (changes: Partial<RemotePublicationJob>, activated?: RemoteArtifact) =>
        transition(claimed, { issue: undefined, ...changes, lease: undefined }, activated);

      try {
        if (job.status === 'queued') return await finish({ status: 'building' });
        if (job.status === 'building') {
          if (now() - Date.parse(job.approvedAt) >= 40 * 60_000) return await finish({ status: 'failed', issue: 'provider-unavailable' });
          if (!await canActivate(job.approvedBy)) return await finish({ status: 'failed', issue: 'approval-lost' });
          const candidate = job.kind === 'restore'
            ? state.jobs.find((old) => old.releaseId === job.releaseId && (old.status === 'published' || old.status === 'restored'))?.candidate
            : await provider.prepare(job.releaseId, job.id);
          if (!candidate && job.kind === 'publish') return await finish({});
          if (!isArtifact(candidate) || candidate.releaseId !== job.releaseId) return await finish({ status: 'failed', issue: 'candidate-not-verified' });
          return await finish({ candidate, status: 'verifying' });
        }
        if (!job.candidate) return await finish({ status: 'failed', issue: 'candidate-not-verified' });
        if (job.status === 'verifying') {
          if (!await provider.verifyCandidate(job.candidate)) return await finish({ status: 'failed', issue: 'candidate-not-verified' });
          return await finish({ status: 'activating' });
        }
        if (job.status === 'activating') {
          if (!sameArtifact(await provider.readActive(), state.active)) return await finish({ status: 'failed', issue: 'active-changed' });
          if (!await canActivate(job.approvedBy)) return await finish({ status: 'failed', issue: 'approval-lost' });
          // Persist intent before touching the alias. A restart may confirm but never repeat the write.
          if (!await transition(claimed, { status: 'confirming' })) return null;
          try { await provider.activate(job.candidate); }
          catch (error) {
            if (error instanceof RemoteActivationRefused) return await finish({ status: 'failed', issue: 'provider-unavailable' });
            return await finish({ status: 'confirming', issue: 'activation-unconfirmed' });
          }
          return await finish({ status: 'confirming' });
        }
        const actual = await provider.readActive();
        if (!sameArtifact(actual, job.candidate)) return await finish({ issue: 'activation-unconfirmed' });
        return await finish({ status: job.kind === 'restore' ? 'restored' : 'published' }, job.candidate);
      } catch {
        if (job.status === 'confirming') return await finish({ issue: 'activation-unconfirmed' });
        // A failed persistence call during activation may still have committed the intent.
        const persisted = (await store.read()).jobs.find(({ id }) => id === job.id);
        if (persisted?.status === 'confirming') return await finish({ issue: 'activation-unconfirmed' });
        return await finish({ status: 'failed', issue: 'provider-unavailable' });
      }
    },
  };
}

function httpsOrigin(value: string) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(url.hostname) || isIP(url.hostname) || url.hostname.endsWith('.local') ||
      url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new RemotePublicationInvalid('L’origine distante configurée est invalide.');
  }
  return url;
}

/** Dedicated service-only row for each workspace. The revision predicate is the Postgres CAS. */
export function createSupabasePublicationStore({ origin, serviceKey, workspace, fetch: fetcher = fetch }: {
  origin: string;
  serviceKey: string;
  workspace: string;
  fetch?: typeof fetch;
}): RemotePublicationStore {
  const database = httpsOrigin(origin);
  if (!database.hostname.endsWith('.supabase.co') || !identifier.test(workspace) || !serviceKey || /\s/.test(serviceKey)) {
    throw new RemotePublicationInvalid('La configuration du registre de publication est invalide.');
  }
  const table = new URL('/rest/v1/dday_editorial_publication_state', database);
  const headers: Record<string, string> = { apikey: serviceKey, 'Content-Type': 'application/json' };
  if (!serviceKey.startsWith('sb_secret_')) headers.Authorization = `Bearer ${serviceKey}`;

  const call = (url: URL, options: RequestInit = {}) => fetcher(url, {
    ...options, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { ...headers, ...options.headers },
  });

  return {
    async read() {
      const url = new URL(table);
      url.searchParams.set('workspace', `eq.${workspace}`);
      url.searchParams.set('select', 'revision,body');
      const response = await call(url);
      if (!response.ok) throw new Error('Le registre de publication est indisponible.');
      const rows = await response.json();
      if (!Array.isArray(rows) || rows.length > 1) throw new Error('Le registre de publication est incohérent.');
      if (!rows.length) return { revision: 0, generation: 0, active: null, jobs: [] };
      const { revision, body } = rows[0];
      if (!Number.isSafeInteger(revision) || revision < 0 || !body || !Number.isSafeInteger(body.generation) || body.generation < 0 ||
          (body.active !== null && !isArtifact(body.active)) || !Array.isArray(body.jobs)) throw new Error('Le registre de publication est incohérent.');
      return { revision, generation: body.generation, active: body.active, jobs: body.jobs };
    },

    async compareAndSwap(expectedRevision, next) {
      if (next.revision !== expectedRevision + 1) throw new Error('Révision de registre incohérente.');
      const { revision, ...body } = next;
      const url = new URL(table);
      url.searchParams.set('workspace', `eq.${workspace}`);
      url.searchParams.set('revision', `eq.${expectedRevision}`);
      const options = { headers: { Prefer: 'return=representation' }, body: JSON.stringify({ revision, body }) };
      const updated = await call(url, { ...options, method: 'PATCH' });
      if (!updated.ok) throw new Error('Le registre de publication est indisponible.');
      const rows = await updated.json();
      if (!Array.isArray(rows) || rows.length > 1) throw new Error('Le registre de publication est incohérent.');
      if (rows.length === 1) return true;
      if (expectedRevision !== 0) return false;
      const inserted = await call(table, {
        method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ workspace, revision, body }),
      });
      if (inserted.ok) return true;
      if (inserted.status === 409 && (await inserted.json()).code === '23505') return false;
      throw new Error('Le registre de publication est indisponible.');
    },
  };
}

export const RELEASE_PROOF_PATH = '/dday-release.json';

export function createVercelPublicationProvider({ projectId, teamId, publicOrigin, token, activationEnabled = false, baselineDeploymentId,
  resolveDeployment, verifyArtifact, fetch: fetcher = fetch,
}: {
  projectId: string;
  teamId?: string;
  publicOrigin: string;
  token: string;
  activationEnabled?: boolean;
  baselineDeploymentId?: string;
  resolveDeployment: RemoteDeploymentProvider['prepare'];
  verifyArtifact: (candidate: RemoteArtifact) => Promise<boolean>;
  fetch?: typeof fetch;
}): RemoteDeploymentProvider {
  const origin = httpsOrigin(publicOrigin);
  const domain = origin.hostname;
  if (!/^prj_[a-zA-Z0-9]+$/.test(projectId) || (teamId && !/^team_[a-zA-Z0-9]+$/.test(teamId)) ||
      (baselineDeploymentId && !/^dpl_[a-zA-Z0-9]+$/.test(baselineDeploymentId)) || !token || /\s/.test(token)) {
    throw new RemotePublicationInvalid('La configuration du déploiement est invalide.');
  }
  // The URL and credentials are fixed in server configuration. Drafts supply no origin, token or path.
  const callApi = (path: string, options: RequestInit = {}) => {
    const url = new URL(path, 'https://api.vercel.com');
    if (teamId) url.searchParams.set('teamId', teamId);
    return fetcher(url, {
      ...options, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' },
    });
  };

  async function ownedReadyDeployment(candidate: RemoteArtifact) {
    if (!isArtifact(candidate) || !/^dpl_[a-zA-Z0-9]+$/.test(candidate.deploymentId)) return false;
    const response = await callApi(`/v13/deployments/${candidate.deploymentId}`);
    if (response.status === 404 || response.status === 410) return false;
    if (!response.ok) throw new Error('Le contrôle du déploiement distant a échoué.');
    const deployment = await response.json();
    return deployment.id === candidate.deploymentId && deployment.projectId === projectId && deployment.readyState === 'READY' &&
      deployment.meta?.ddayReleaseId === candidate.releaseId && deployment.meta?.ddayArtifactSha256 === candidate.artifactSha256;
  }

  return {
    prepare: resolveDeployment,
    async verifyCandidate(candidate) {
      return await ownedReadyDeployment(candidate) && await verifyArtifact(candidate);
    },
    async readActive() {
      const response = await callApi(`/v4/aliases/${domain}`);
      if (response.status === 404) return null;
      if (!response.ok) throw new Error('Le contrôle du domaine actif a échoué.');
      const alias = await response.json();
      if (alias.alias !== domain || alias.projectId !== projectId || alias.redirect || typeof alias.deploymentId !== 'string' ||
          !/^dpl_[a-zA-Z0-9]+$/.test(alias.deploymentId)) throw new Error('Le domaine actif ne correspond pas au projet configuré.');
      if (alias.deploymentId === baselineDeploymentId) return null;
      const proofUrl = new URL(RELEASE_PROOF_PATH, origin);
      proofUrl.searchParams.set('check', randomUUID());
      const proof = await fetcher(proofUrl, {
        headers: { Accept: 'application/json' }, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10_000),
      });
      if (!proof.ok || !proof.headers.get('content-type')?.includes('application/json')) throw new Error('La preuve de version publique est indisponible.');
      const { releaseId, artifactSha256 } = await proof.json();
      const candidate = { releaseId, artifactSha256, deploymentId: alias.deploymentId };
      if (!isArtifact(candidate) || !await ownedReadyDeployment(candidate)) throw new Error('La preuve de version publique est invalide.');
      return candidate;
    },
    async activate(candidate) {
      if (!activationEnabled || !await ownedReadyDeployment(candidate)) throw new RemoteActivationRefused('Activation distante non autorisée.');
      const response = await callApi(`/v9/projects/${projectId}/domains/${domain}`);
      if (!response.ok) throw new RemoteActivationRefused('Domaine configuré indisponible.');
      const configured = await response.json();
      if (configured.name !== domain || configured.projectId !== projectId || configured.verified !== true || configured.redirect) {
        throw new RemoteActivationRefused('Domaine non vérifié pour le projet configuré.');
      }
      const assigned = await callApi(`/v2/deployments/${candidate.deploymentId}/aliases`, {
        method: 'POST', body: JSON.stringify({ alias: domain }),
      });
      if ([400, 401, 403, 404, 409, 410, 422].includes(assigned.status)) throw new RemoteActivationRefused('Activation distante refusée.');
      if (!assigned.ok) throw new Error('Le résultat de l’activation distante doit être vérifié.');
      await assigned.body?.cancel();
    },
  };
}
