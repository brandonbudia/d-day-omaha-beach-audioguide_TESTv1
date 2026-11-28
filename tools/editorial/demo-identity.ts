import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { EditorialSession, ResolveEditorialSession } from './access';

const cookieName = 'dday-editorial-demo';
const maxSessionMs = 15 * 60_000;
const bodyLimit = 2_048;

function active() {
  return process.env.NODE_ENV === 'development';
}

function loopbackAddress(origin: string) {
  if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin)) return null;
  try {
    const address = new URL(origin);
    return address.origin === origin ? address : null;
  } catch { return null; }
}

function sessionKey(request: IncomingMessage) {
  const entries = (request.headers.cookie ?? '').split(';').map((entry) => entry.trim());
  const matches = entries.filter((entry) => entry.startsWith(`${cookieName}=`));
  const token = matches.length === 1 ? matches[0].slice(cookieName.length + 1) : '';
  return /^[\w-]{43}$/.test(token) ? hashToken(token) : null;
}

function hashToken(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function cookie(token: string, maxAge: number) {
  return `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;
}

function reply(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

async function credentials(request: IncomingMessage) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json' ||
      Number(request.headers['content-length']) > bodyLimit) return null;
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    const chunk = Buffer.from(part);
    bytes += chunk.length;
    if (bytes > bodyLimit) return null;
    chunks.push(chunk);
  }
  try {
    const input: unknown = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
    if (input && typeof input === 'object' && 'username' in input && 'password' in input &&
        typeof input.username === 'string' && typeof input.password === 'string' && Object.keys(input).length === 2) return input;
  } catch { /* A malformed request receives the same response as missing credentials. */ }
  return null;
}

export function createDemoIdentity({ origin, now = Date.now, ttlMs = maxSessionMs }: { origin: string; now?: () => number; ttlMs?: number }) {
  if (!active()) throw new Error('La démonstration locale exige le mode développement.');
  const address = loopbackAddress(origin);
  if (!address || !Number.isSafeInteger(ttlMs) || ttlMs < 1_000 || ttlMs > maxSessionMs) {
    throw new Error('Configuration de démonstration locale invalide.');
  }
  const host = address.host;
  const sessions = new Map<string, number>();
  let attemptWindowEnds = 0;
  let attempts = 0;

  function local(request: IncomingMessage, expectedHost = host) {
    return active() && request.headers.host === expectedHost && request.socket.remoteAddress === '127.0.0.1';
  }

  function findSession(request: IncomingMessage): EditorialSession | null {
    const key = sessionKey(request);
    if (!key) return null;
    const expiresAt = sessions.get(key);
    if (expiresAt === undefined) return null;
    if (expiresAt <= now()) {
      sessions.delete(key);
      return null;
    }
    return { subject: 'demo', workspace: 'museum', role: 'administrator', expiresAt };
  }

  const authorize: ResolveEditorialSession = async (request) => local(request) ? findSession(request) : null;

  return {
    authorize,
    async authorizePreview(request: IncomingMessage, previewOrigin: string) {
      const preview = loopbackAddress(previewOrigin);
      if (!preview || preview.host === host || !local(request, preview.host) || (request.method !== 'GET' && request.method !== 'HEAD')) return null;
      return findSession(request);
    },
    async handle(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
      const path = request.url;
      if (path !== '/api/session/demo' && path !== '/api/session/logout') return false;
      const fetchSite = request.headers['sec-fetch-site'];
      if (!local(request) || request.method !== 'POST' || request.headers.origin !== origin ||
          (fetchSite !== undefined && fetchSite !== 'same-origin')) {
        reply(response, 403, { error: 'Ouvrez la page de connexion locale de l’atelier.' });
        return true;
      }
      const current = sessionKey(request);
      if (path === '/api/session/logout') {
        if (current) sessions.delete(current);
        response.setHeader('Set-Cookie', cookie('', 0));
        reply(response, 200, { signedOut: true });
        return true;
      }
      const started = now();
      if (started >= attemptWindowEnds) {
        attemptWindowEnds = started + 60_000;
        attempts = 0;
      }
      if (attempts >= 8) {
        response.setHeader('Retry-After', String(Math.ceil((attemptWindowEnds - started) / 1_000)));
        reply(response, 429, { error: 'Patientez avant une nouvelle tentative.' });
        return true;
      }
      attempts++;
      const input = await credentials(request);
      if (!input) {
        reply(response, 400, { error: 'Saisissez un identifiant et un mot de passe.' });
        return true;
      }
      if (input.username !== 'admin' || input.password !== 'admin') {
        reply(response, 401, { error: 'Identifiant ou mot de passe incorrect.' });
        return true;
      }
      const issued = now();
      for (const [key, expiresAt] of sessions) if (expiresAt <= issued) sessions.delete(key);
      if (current) sessions.delete(current);
      const token = randomBytes(32).toString('base64url');
      sessions.set(hashToken(token), issued + ttlMs);
      response.setHeader('Set-Cookie', cookie(token, Math.floor(ttlMs / 1_000)));
      reply(response, 200, { signedIn: true });
      return true;
    },
  };
}
