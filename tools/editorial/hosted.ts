import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { remoteEditorialConfig } from './remote-config';
import { startEditorialServer } from './serve';

const testRepository = 'brandonbudia/d-day-omaha-beach-audioguide_testv1';
const testBranch = 'codex/overnight-audio-highlight';
const dataDirectory = '/var/data/dday-editorial';
const hopByHop = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'forwarded']);

function literalOrigin(raw: string | undefined) {
  if (!raw) throw new Error('Une origine HTTPS de l’atelier manque.');
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.origin !== raw || url.port || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(url.hostname)) {
    throw new Error('Une origine HTTPS de l’atelier est invalide.');
  }
  return url;
}

export function hostedEditorialSettings(env: NodeJS.ProcessEnv) {
  if (env.NODE_ENV !== 'production' || env.RENDER !== 'true' || env.IS_PULL_REQUEST !== 'false' ||
      env.RENDER_GIT_REPO_SLUG?.toLowerCase() !== testRepository || env.RENDER_GIT_BRANCH !== testBranch ||
      !/^[a-f0-9]{40}$/.test(env.RENDER_GIT_COMMIT ?? '')) throw new Error('Le démarrage hébergé exige la branche autorisée de TESTv1 dans Render.');
  const atelier = literalOrigin(env.DDAY_EDITORIAL_ORIGIN);
  const preview = literalOrigin(env.DDAY_EDITORIAL_PREVIEW_ORIGIN);
  const visitor = literalOrigin(env.DDAY_EDITORIAL_VISITOR_ORIGIN);
  if (new Set([atelier.hostname, preview.hostname, visitor.hostname]).size !== 3) throw new Error('Les trois adresses du musée doivent être distinctes.');
  const signIn = env.VITE_EDITORIAL_AUTH_READY === 'true';
  if (signIn && env.VITE_EDITORIAL_SIGN_IN_URL !== `${atelier.origin}/connexion`) {
    throw new Error('Le bouton Connexion doit pointer vers l’atelier HTTPS autorisé.');
  }
  if (env.DDAY_EDITORIAL_PUBLICATION_ENABLED === 'true' &&
      (env.DDAY_VERCEL_PROJECT_NAME !== 'd-day-omaha-beach-audioguide-testv1' || env.DDAY_VERCEL_PUBLIC_ORIGIN !== visitor.origin)) {
    throw new Error('Le projet et le domaine de publication doivent correspondre à TESTv1.');
  }
  const port = Number(env.PORT ?? '10000');
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 44209) throw new Error('Le port du service hébergé est invalide.');
  // A candidate built before the public login was enabled must not be reused afterwards.
  const publicConfig = createHash('sha256').update(JSON.stringify([signIn, signIn ? atelier.origin : null])).digest('hex');
  return { port, hosts: [atelier.host, preview.host], codeRevision: `${env.RENDER_GIT_COMMIT}+${publicConfig}`, workspaceDirectory: dataDirectory };
}

function endToEnd(headers: IncomingHttpHeaders) {
  const named = new Set(headers.connection?.toLowerCase().split(',').map((name) => name.trim()));
  return Object.fromEntries(Object.entries(headers).filter(([name]) =>
    !hopByHop.has(name) && !named.has(name) && !name.startsWith('x-forwarded-')));
}

/** Platform ingress terminates TLS. Only the two configured hosts reach the loopback atelier. */
export async function startEditorialGateway({ hosts, upstream, port, bind = '0.0.0.0' }: {
  hosts: readonly string[];
  upstream: string;
  port: number;
  bind?: '127.0.0.1' | '0.0.0.0';
}) {
  const destination = new URL(upstream);
  if (destination.origin !== upstream || destination.protocol !== 'http:' || destination.hostname !== '127.0.0.1' || !destination.port) {
    throw new Error('Le serveur éditorial doit rester sur la boucle locale.');
  }
  const allowed = new Set(hosts);
  const server = createServer((incoming, outgoing) => {
    outgoing.setHeader('Cache-Control', 'no-store');
    if (incoming.url === '/healthz' && (incoming.method === 'GET' || incoming.method === 'HEAD')) {
      outgoing.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end(incoming.method === 'GET' ? 'ok\n' : undefined);
      return;
    }
    if (!incoming.headers.host || !allowed.has(incoming.headers.host)) { outgoing.writeHead(421).end(); return; }
    if (!incoming.url?.startsWith('/') || incoming.url.startsWith('//')) { outgoing.writeHead(400).end(); return; }
    const relay = request({
      hostname: destination.hostname, port: destination.port, method: incoming.method,
      path: incoming.url, headers: endToEnd(incoming.headers),
    }, (reply) => {
      outgoing.writeHead(reply.statusCode ?? 502, { ...endToEnd(reply.headers), 'cache-control': 'no-store' });
      reply.on('error', () => outgoing.destroy());
      reply.pipe(outgoing);
    });
    relay.setTimeout(240_000, () => relay.destroy());
    relay.on('error', () => {
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(502).end();
    });
    outgoing.on('close', () => { if (!outgoing.writableFinished) relay.destroy(); });
    incoming.on('error', () => relay.destroy());
    incoming.pipe(relay);
  });

  await new Promise<void>((ready, fail) => {
    server.once('error', fail);
    server.listen({ host: bind, port, exclusive: true }, () => { server.removeListener('error', fail); ready(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Le point d’entrée éditorial est indisponible.');
  return {
    port: address.port,
    close: () => new Promise<void>((done, fail) => server.close((error) => error ? fail(error) : done())),
  };
}

async function main() {
  const settings = hostedEditorialSettings(process.env);
  const remote = remoteEditorialConfig(process.env, settings.workspaceDirectory);
  const atelier = await startEditorialServer(44209, {
    codeRevision: settings.codeRevision, workspaceDirectory: settings.workspaceDirectory, exclusiveHostedWorkspace: true, remote,
    onPublicationAvailability: (available) => process.stderr.write(available
      ? 'Traitement des publications de nouveau joignable.\n'
      : 'Traitement des publications momentanément indisponible. Les demandes restent enregistrées.\n'),
  });
  try {
    const gateway = await startEditorialGateway({ ...settings, upstream: atelier.origin });
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      void gateway.close().then(() => atelier.close()).catch(() => { process.exitCode = 1; });
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    process.stdout.write('Atelier TESTv1 prêt.\n');
  } catch (error) {
    await atelier.close();
    throw error;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main().catch(() => { process.stderr.write('Démarrage refusé. Vérifiez le périmètre TESTv1, les origines, le volume, les variables serveur et le port.\n'); process.exitCode = 1; });
}
