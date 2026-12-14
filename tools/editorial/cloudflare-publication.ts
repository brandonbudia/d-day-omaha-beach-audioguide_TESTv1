import type { DraftDatabase } from './d1-draft';

const api = 'https://api.cloudflare.com/client/v4/accounts/99c7ae1f863e0451d885182a87552902/workers/scripts/dday-audioguide-testv1';
const versionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const revisionId = /^[a-f0-9]{64}$/;
const leaseDurationMs = 120_000;

type Plan = { baseline: string; candidate: string; revision: string };
type Deployment = { id: string; versions: { version_id: string; percentage: number }[] };
type Version = { id: string; metadata?: { created_on?: string } };

export function cloudflarePublicationPlan(value: string): Plan {
  const { baseline, candidate, revision } = JSON.parse(value) as Plan;
  if (!versionId.test(baseline) || !versionId.test(candidate) || baseline === candidate || !revisionId.test(revision)) {
    throw new Error('La configuration de publication TESTv1 est invalide.');
  }
  return { baseline, candidate, revision };
}

export async function readPublicationCommand(request: Request) {
  const capacity = 4096;
  if (Number(request.headers.get('Content-Length')) > capacity) return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const buffer = new Uint8Array(capacity);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(new TextDecoder().decode(buffer.subarray(0, length)));
      if (length + value.length > capacity) return null;
      buffer.set(value, length);
      length += value.length;
    }
  } finally { await reader.cancel().catch(() => {}); }
}

export function createCloudflarePublication(database: DraftDatabase, plan: Plan | null, token: string, transport: typeof fetch = fetch) {
  async function call<Result>(path: string, body?: unknown): Promise<Result> {
    const response = await transport(api + path, { method: body === undefined ? 'GET' : 'POST', redirect: 'manual',
      headers: { Authorization: 'Bearer ' + token, ...(body !== undefined && { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(12_000) });
    if (!response.ok) throw new Error('Le service de publication Cloudflare est indisponible.');
    const { success, result } = await response.json() as { success?: boolean; result: Result };
    if (!success || !result) throw new Error('Cloudflare n’a pas confirmé le résultat.');
    return result;
  }

  function selectedVersion(deployment: Deployment) {
    if (!versionId.test(deployment?.id) || deployment.versions?.length !== 1 || deployment.versions[0].percentage !== 100 ||
        !versionId.test(deployment.versions[0].version_id)) {
      throw new Error('La répartition des versions publiques ne permet pas une bascule sûre.');
    }
    return deployment.versions[0].version_id;
  }

  async function getDeployment() {
    const { deployments } = await call<{ deployments: Deployment[] }>('/deployments');
    const deployment = deployments[0];
    return { generation: deployment?.id, active: selectedVersion(deployment) };
  }

  function conflict(error: string) { return Response.json({ error }, { status: 409 }); }

  return {
    async state(revision: string | null) {
      const { active, generation } = await getDeployment();
      if (!plan || active !== plan.baseline && active !== plan.candidate) return { publicVersion: active };
      const { items } = await call<{ items: Version[] }>('/versions');
      const versions = [plan.candidate, plan.baseline].map((id) => {
        const found = items.find((item) => item.id === id);
        const createdAt = found?.metadata?.created_on;
        if (!createdAt || !Number.isFinite(Date.parse(createdAt))) throw new Error('Une version est indisponible.');
        return { id, createdAt };
      });
      return { versions, active, publicVersion: active, canActivate: active === plan.candidate || revision === plan.revision,
        cloudflarePublication: { baseline: plan.baseline, generation } };
    },
    async activate(request: Request) {
      if (!plan) return conflict('Préparez un nouveau candidat avant de modifier la version publique.');
      let data: { id?: string; active?: string; generation?: string };
      try {
        data = await readPublicationCommand(request);
        if (!data || typeof data !== 'object') throw new Error('Invalid body');
      } catch { return Response.json({ error: 'Demande de bascule invalide.' }, { status: 400 }); }
      const id = data?.id;
      const publish = id === plan.candidate;
      if ((!publish && id !== plan.baseline) || data.active !== (publish ? plan.baseline : plan.candidate) ||
          typeof data.generation !== 'string' || !versionId.test(data.generation)) {
        return conflict('La version ou le point de restauration ne correspond plus. Rechargez l’atelier.');
      }

      const owner = crypto.randomUUID();
      const now = Date.now();
      const lock = await database.prepare(`INSERT INTO editorial_publication_lock (slot, owner, expires_at)
        SELECT 1, ?, ? WHERE ? = 0 OR EXISTS (SELECT 1 FROM editorial_draft WHERE slot = 1 AND revision = ?)
        ON CONFLICT(slot) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
        WHERE editorial_publication_lock.expires_at < ? RETURNING owner`)
        .bind(owner, now + leaseDurationMs, publish ? 1 : 0, plan.revision, now).first<{ owner: string }>();
      if (!lock) return conflict('Le brouillon a changé ou une bascule est en cours. Rechargez l’atelier.');
      try {
        const target = await call<Version>('/versions/' + id);
        const active = await getDeployment();
        if (target.id !== id || active.active !== data.active || active.generation !== data.generation) {
          return conflict('La version publique a changé. Rechargez l’atelier.');
        }
        if (publish && !await database.prepare('SELECT revision FROM editorial_draft WHERE slot = 1 AND revision = ?').bind(plan.revision).first()) {
          return conflict('Le brouillon a changé depuis la préparation.');
        }
        // Confirm live traffic assignment even if creation times out after being applied.
        await call<unknown>('/deployments', { strategy: 'percentage', versions: [{ version_id: id, percentage: 100 }] }).catch(() => undefined);
        const confirmed = await getDeployment();
        if (confirmed.active !== id || confirmed.generation === active.generation) {
          return Response.json({ error: 'Le nouveau déploiement n’est pas encore confirmé. Rechargez l’atelier avant de réessayer.' }, { status: 503 });
        }
        return Response.json({ active: id });
      } finally {
        await database.prepare('DELETE FROM editorial_publication_lock WHERE slot = 1 AND owner = ? RETURNING owner').bind(owner).first().catch(() => undefined);
      }
    },
  };
}
