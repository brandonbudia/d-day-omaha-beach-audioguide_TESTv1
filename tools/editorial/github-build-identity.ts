import { buildAudience, buildBranch, buildRepository, buildRepositoryId, buildWorkflow, codeCommit } from './cloudflare-build-jobs';

const issuer = 'https://token.actions.githubusercontent.com';
const workflowRef = `${buildRepository}/.github/workflows/${buildWorkflow}@refs/heads/${buildBranch}`;

function fromBase64Url(value: string) {
  if (!/^[\w-]+$/.test(value)) throw new Error('Invalid JWT component');
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (character) => character.charCodeAt(0));
}

function jwtJson(value: string): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(fromBase64Url(value)));
}

function positiveInt(value: unknown) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) return 0;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

type SigningJwk = JsonWebKey & { kid?: string };
export type GitHubBuildIdentity = { runId: number; attempt: number; commit: string };

export function createGitHubBuildIdentity(transport: typeof fetch = fetch, now = Date.now) {
  let cached = { expires: 0, keys: new Map<string, CryptoKey>() };
  let refreshing: Promise<void> | null = null;

  async function getKey(kid: string) {
    if (now() >= cached.expires) {
      refreshing ??= (async () => {
        const response = await transport(issuer + '/.well-known/jwks', { redirect: 'manual', signal: AbortSignal.timeout(8000) });
        if (!response.ok) throw new Error('GitHub OIDC key service unavailable');
        const { keys } = await response.json() as { keys: SigningJwk[] };
        const map = new Map<string, CryptoKey>();
        for (const jwk of keys.slice(0, 20)) {
          if (jwk.kty === 'RSA' && (!jwk.use || jwk.use === 'sig') && (!jwk.alg || jwk.alg === 'RS256') && jwk.kid) {
            map.set(jwk.kid, await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']));
          }
        }
        cached = { expires: now() + 60_000, keys: map };
      })().finally(() => { refreshing = null; });
      await refreshing;
    }
    return cached.keys.get(kid);
  }

  return async function verify(request: Request): Promise<GitHubBuildIdentity | null> {
    const header = request.headers.get('Authorization');
    if (!header?.startsWith('Bearer ') || header.length > 12_288) return null;
    const [encodedHeader, encodedClaims, signature, extra] = header.slice(7).split('.');
    if (!encodedHeader || !encodedClaims || !signature || extra !== undefined) return null;
    try {
      const { alg, kid } = jwtJson(encodedHeader);
      if (alg !== 'RS256' || typeof kid !== 'string' || !/^[\w-]{1,120}$/.test(kid)) return null;
      const claims = jwtJson(encodedClaims);
      const seconds = Math.floor(now() / 1000);
      const issued = positiveInt(claims.iat);
      const expiry = positiveInt(claims.exp);
      const start = positiveInt(claims.nbf);
      const runId = positiveInt(claims.run_id);
      const attempt = positiveInt(claims.run_attempt);
      if (claims.iss !== issuer || claims.aud !== buildAudience || claims.repository !== buildRepository ||
          String(positiveInt(claims.repository_id)) !== buildRepositoryId || claims.repository_visibility !== 'public' ||
          claims.ref !== `refs/heads/${buildBranch}` || claims.workflow_ref !== workflowRef || claims.event_name !== 'workflow_dispatch' ||
          claims.runner_environment !== 'github-hosted' || typeof claims.sha !== 'string' || !codeCommit.test(claims.sha) ||
          claims.workflow_sha !== claims.sha || !runId || !attempt || !issued || !start || !expiry ||
          issued > seconds + 15 || start > seconds + 15 || expiry <= seconds || expiry - issued > 600) return null;
      const key = await getKey(kid);
      if (!key || !await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, fromBase64Url(signature),
        new TextEncoder().encode(`${encodedHeader}.${encodedClaims}`))) return null;
      return { runId, attempt, commit: claims.sha };
    } catch { return null; }
  };
}
