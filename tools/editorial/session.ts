import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { editorialPermission, type EditorialSession } from './access';

const cookieName = '__Host-dday-editorial';
const tokenPattern = /^[\w-]+\.[\w-]+\.[\w-]+$/;
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const maxSessionSeconds = 3600;

export function editorialSessionToken(request: IncomingMessage) {
  const entries = (request.headers.cookie ?? '').split(';').map((entry) => entry.trim());
  const matches = entries.filter((entry) => entry.startsWith(`${cookieName}=`));
  const token = matches.length === 1 ? matches[0].slice(cookieName.length + 1) : '';
  return token.length <= 3800 && tokenPattern.test(token) ? token : null;
}

function cookie(token: string, seconds: number) {
  return `${cookieName}=${token}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${seconds}`;
}

function reply(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

async function input(request: IncomingMessage): Promise<Record<string, unknown> | null> {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 2048) return null;
    chunks.push(chunk);
  }
  try {
    const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : null;
  } catch { return null; }
}

export interface EditorialIdentityConfig {
  url: string;
  publishableKey: string;
  workspaceId: string;
  origin: string;
  resolveToken: (token: string) => Promise<EditorialSession | null>;
  fetch?: typeof fetch;
}

export function createEditorialIdentity(config: EditorialIdentityConfig) {
  const origin = new URL(config.origin);
  const provider = new URL(config.url);
  if (origin.protocol !== 'https:' || config.origin !== origin.origin || provider.protocol !== 'https:'
    || config.url.replace(/\/$/, '') !== provider.origin || !config.publishableKey || !config.workspaceId) {
    throw new Error('Configuration HTTPS de connexion invalide.');
  }
  const transport = config.fetch ?? fetch;
  const attempts = new Map<string, { count: number; until: number }>();

  function allow(action: string, email: string) {
    const now = Date.now();
    for (const [key, entry] of attempts) if (entry.until <= now) attempts.delete(key);
    const key = createHash('sha256').update(`${action}:${email}`).digest('hex');
    const window = attempts.get(key) ?? { count: 0, until: now + 60_000 };
    if (window.count >= (action === 'otp' ? 2 : 8) || (!attempts.has(key) && attempts.size >= 256)) return false;
    window.count++;
    attempts.set(key, window);
    return true;
  }

  function providerRequest(route: string, data?: object, token?: string) {
    return transport(new URL(`/auth/v1/${route}`, provider), {
      method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000),
      headers: { apikey: config.publishableKey, 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: data ? JSON.stringify(data) : undefined,
    });
  }

  const authorize = async (request: IncomingMessage) => {
    const token = editorialSessionToken(request);
    return token ? config.resolveToken(token) : null;
  };

  return {
    authorize,
    async handle(request: IncomingMessage, response: ServerResponse) {
      const path = request.url;
      if (path !== '/api/session/code' && path !== '/api/session/verify' && path !== '/api/session/logout') return false;
      if (request.method !== 'POST' || request.headers.origin !== origin.origin || request.headers['sec-fetch-site'] === 'cross-site') {
        reply(response, 403, { error: 'Ouvrez la page de connexion de l’atelier.' });
        return true;
      }
      try {
        if (path === '/api/session/logout') {
          const token = editorialSessionToken(request);
          response.setHeader('Set-Cookie', cookie('', 0));
          const result = token ? await providerRequest('logout?scope=local', undefined, token) : null;
          if (result && !result.ok && result.status !== 401) throw new Error('logout failed');
          reply(response, 200, { signedOut: true });
          return true;
        }
        const value = await input(request);
        const email = typeof value?.email === 'string' ? value.email.trim().toLowerCase() : '';
        if (email.length > 254 || !emailPattern.test(email)) {
          reply(response, 400, { error: 'Saisissez une adresse e-mail valide.' });
          return true;
        }
        const sending = path === '/api/session/code';
        if (!allow(sending ? 'otp' : 'verify', email)) {
          reply(response, 429, { error: 'Patientez une minute avant une nouvelle tentative.' });
          return true;
        }
        if (sending) {
          const result = await providerRequest('otp', { email, create_user: false });
          if (result.status >= 500) throw new Error('identity provider unavailable');
          reply(response, 200, { sent: true });
          return true;
        }
        const code = typeof value?.code === 'string' ? value.code.trim() : '';
        if (!/^\d{6,10}$/.test(code)) {
          reply(response, 400, { error: 'Saisissez le code reçu par e-mail.' });
          return true;
        }
        const result = await providerRequest('verify', { email, token: code, type: 'email' });
        if (result.status >= 500) throw new Error('identity provider unavailable');
        if (!result.ok) {
          reply(response, 401, { error: 'Code incorrect ou expiré. Demandez un nouveau code si nécessaire.' });
          return true;
        }
        const { access_token: token } = await result.json() as { access_token?: unknown };
        if (typeof token !== 'string' || token.length > 3800 || !tokenPattern.test(token)) throw new Error('invalid provider response');
        const session = await config.resolveToken(token);
        if (editorialPermission(session, 'edit', config.workspaceId) !== 200) {
          await providerRequest('logout?scope=local', undefined, token).catch(() => undefined);
          reply(response, 403, { error: 'Ce compte ne dispose pas d’un accès à l’atelier.' });
          return true;
        }
        const seconds = Math.min(maxSessionSeconds, Math.floor((session!.expiresAt - Date.now()) / 1000));
        if (seconds < 1) throw new Error('provider session expired');
        response.setHeader('Set-Cookie', cookie(token, seconds));
        reply(response, 200, { signedIn: true });
      } catch {
        reply(response, 503, { error: path === '/api/session/logout'
          ? 'La session a été fermée dans ce navigateur. Le fournisseur n’a pas confirmé sa révocation.'
          : 'La connexion est momentanément indisponible.' });
      }
      return true;
    },
  };
}
