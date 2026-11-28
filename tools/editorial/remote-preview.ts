import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { editorialPermission, type EditorialSession } from './access';

interface Grant {
  token: string;
  output: string;
  files: ReadonlySet<string>;
  expires: number;
}

const cookieName = '__Host-dday-preview';
const identifier = /^[a-f0-9]{64}$/;
const duration = 15 * 60;

export function createRemotePreview(value: string, adminOrigin: URL, workspace: string, resolveToken: (token: string) => Promise<EditorialSession | null>) {
  const origin = new URL(value);
  if (origin.protocol !== 'https:' || value !== origin.origin || origin.hostname === adminOrigin.hostname) {
    throw new Error('L’aperçu privé exige un hôte HTTPS distinct de l’atelier.');
  }
  const waiting = new Map<string, Grant>();
  const opened = new Map<string, Grant>();
  const randomId = () => randomBytes(32).toString('hex');

  function prune() {
    const now = Date.now();
    for (const grants of [waiting, opened]) for (const [id, { expires }] of grants) if (expires <= now) grants.delete(id);
  }

  async function check(grant: Grant | undefined) {
    if (!grant || grant.expires <= Date.now()) return false;
    return editorialPermission(await resolveToken(grant.token), 'edit', workspace) === 200;
  }

  return {
    origin,
    createLink(token: string, output: string, paths: string[]) {
      prune();
      if (waiting.size + opened.size >= 64) throw new Error('Trop de sessions d’aperçu ouvertes.');
      const key = randomId();
      waiting.set(key, { token, output, files: new Set(paths), expires: Date.now() + 60_000 });
      return `${origin.origin}/apercu#${key}`;
    },
    async redeem(request: IncomingMessage, response: ServerResponse) {
      if (request.method !== 'POST' || request.headers.origin !== origin.origin || request.headers['sec-fetch-site'] === 'cross-site'
        || request.headers['content-type'] !== 'text/plain') { response.writeHead(403).end(); return; }
      let id = '';
      for await (const chunk of request) {
        id += chunk.toString();
        if (id.length > 64) { response.writeHead(400).end(); return; }
      }
      const grant = identifier.test(id) ? waiting.get(id) : undefined;
      waiting.delete(id);
      if (!grant || !await check(grant)) { response.writeHead(403).end(); return; }
      const key = randomId();
      opened.set(key, { ...grant, expires: Date.now() + duration * 1000 });
      response.writeHead(204, { 'Set-Cookie': `${cookieName}=${key}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${duration}` }).end();
    },
    async authorize(request: IncomingMessage) {
      const cookies = (request.headers.cookie ?? '').split(';').map((entry) => entry.trim()).filter((entry) => entry.startsWith(`${cookieName}=`));
      const key = cookies.length === 1 ? cookies[0].slice(cookieName.length + 1) : '';
      const grant = identifier.test(key) ? opened.get(key) : undefined;
      return await check(grant) ? grant : undefined;
    },
  };
}
