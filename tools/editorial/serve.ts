import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { editorialCatalog } from './catalogue';
import { createEditorialApi, type EditorialPublisher, type EditorialPublicationRunner, type RemoteEditorialWorkspace } from './editorial-api';
import { createEditorialIdentity } from './session';
import { createRemotePreview } from './remote-preview';
import { handleEditorialLanguages } from './language-api';
import { createDemoIdentity } from './demo-identity';
import { editorialPermission, type ResolveEditorialSession } from './access';
import { ReleaseConflict, type CandidateBuilder } from './releases';

const host = '127.0.0.1';
const toolDirectory = fileURLToPath(new URL('./', import.meta.url));
const publicDirectory = fileURLToPath(new URL('../../public/', import.meta.url));
const staticRoutes = new Map([
  ['/', { file: 'index.html', mime: 'text/html; charset=utf-8' }],
  ['/editor.css', { file: 'editor.css', mime: 'text/css; charset=utf-8' }],
  ...['editor.mjs', 'draft.mjs', 'media.mjs', 'language-editor.mjs'].map((file) => [`/${file}`, { file, mime: 'text/javascript; charset=utf-8' }] as const),
]);
const connectionRoutes = new Map([
  ['/connexion', { file: 'connection.html', mime: 'text/html; charset=utf-8' }],
  ['/connection.mjs', { file: 'connection.mjs', mime: 'text/javascript; charset=utf-8' }],
]);
const imageTypes = new Map([
  ['.webp', 'image/webp'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'], ['.svg', 'image/svg+xml'], ['.gif', 'image/gif'], ['.avif', 'image/avif'],
]);
const securityHeaders = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob:; media-src 'self' blob:; worker-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

const catalog = JSON.stringify(editorialCatalog);

const imageRoutes = new Map<string, string>();
const audioRoutes = new Map<string, { file: string; url: string }>();
for (const station of editorialCatalog.stations) {
  for (const url of [station.imageUrl, ...station.photos.map((photo) => photo.url)]) {
    const mime = imageTypes.get(url.match(/\.[a-z]+$/i)?.[0].toLowerCase() ?? '');
    if (mime && /^\/(?:[\w-]+\/)*[\w.-]+$/.test(url)) imageRoutes.set(url, mime);
  }
  for (const audio of station.audio) {
    if (audio.status === 'unavailable') continue;
    const file = audio.url.split('?')[0];
    audioRoutes.set(file, { file: file.slice(1), url: audio.url });
  }
}

function contains(directory: string, file: string) {
  const path = relative(directory, file);
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function audioRange(header: string | undefined, fileSize: number) {
  const match = header?.match(/^bytes=(\d*)-(\d*)$/i);
  if (!match) return undefined;
  const [, first, last] = match;
  if (!first && !last) return undefined;
  const size = BigInt(fileSize);
  const bound = size - 1n;
  const suffix = first ? 0n : BigInt(last);
  const start = first ? BigInt(first) : suffix >= size ? 0n : size - suffix;
  const requestedEnd = first && last ? BigInt(last) : bound;
  const end = requestedEnd > bound ? bound : requestedEnd;
  if (start > end) return null;
  return { start: Number(start), end: Number(end) };
}

async function serveFile(request: IncomingMessage, response: ServerResponse, directory: string, path: string, mime: string) {
  const candidate = resolve(directory, path);
  if (!contains(directory, candidate)) { response.writeHead(404).end(); return; }
  const file = await realpath(candidate).catch(() => undefined);
  if (!file || !contains(directory, file)) { response.writeHead(404).end(); return; }
  const info = await stat(file);
  if (!info.isFile()) { response.writeHead(404).end(); return; }

  const isAudio = mime === 'audio/mpeg';
  const headers: Record<string, number | string> = { 'Content-Type': mime, 'Content-Length': info.size };
  if (isAudio) headers['Accept-Ranges'] = 'bytes';
  const range = isAudio && request.method === 'GET' ? audioRange(request.headers.range, info.size) : undefined;
  if (range === null) {
    response.writeHead(416, { ...headers, 'Content-Length': 0, 'Content-Range': `bytes */${info.size}` }).end();
    return;
  }
  if (range) {
    headers['Content-Length'] = range.end - range.start + 1;
    headers['Content-Range'] = `bytes ${range.start}-${range.end}/${info.size}`;
  }
  response.writeHead(range ? 206 : 200, headers);
  if (request.method === 'HEAD') response.end();
  else await pipeline(createReadStream(file, range), response);
}

const outputTypes = new Map([...imageTypes,
  ['.html', 'text/html; charset=utf-8'], ['.css', 'text/css; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'], ['.mp3', 'audio/mpeg'], ['.ico', 'image/x-icon'],
  ['.woff', 'font/woff'], ['.woff2', 'font/woff2'],
]);

type LocalServer = Awaited<ReturnType<typeof listen>>;

async function listen(server: ReturnType<typeof createServer>, port: number) {
  await new Promise<void>((ready, reject) => {
    server.once('error', reject);
    server.listen({ host, port, exclusive: true }, () => {
      server.removeListener('error', reject);
      ready();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Adresse locale indisponible.');
  const authority = `${host}:${address.port}`;
  return {
    authority,
    origin: `http://${authority}`,
    close: () => new Promise<void>((done, fail) => server.close((error) => error ? fail(error) : done())),
  };
}

export async function startEditorialPreview(output: string, filePaths: string[], options: {
  port?: number;
  signIn?: () => string | undefined;
  authorize?: (request: IncomingMessage, origin: string) => ReturnType<ResolveEditorialSession>;
} = {}) {
  const files = new Set(filePaths);
  let authority = '';
  const server = createServer((request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Referrer-Policy', 'no-referrer');
    if (request.headers.host !== authority) { response.writeHead(421).end(); return; }
    if (request.method !== 'GET' && request.method !== 'HEAD') { response.writeHead(405).end(); return; }
    let path: string;
    try { path = decodeURIComponent((request.url ?? '').split('?')[0]); }
    catch { response.writeHead(400).end(); return; }
    const key = path.slice(1);
    const file = files.has(key) ? key : /^\/(?:parcours\/?|(?:player|lecteur)\/?|stop\/\d{2}\/?|)$/.test(path) ? 'index.html' : null;
    if (!file) { response.writeHead(404).end(); return; }
    async function handle(file: string) {
      if (options.authorize) {
        const session = await options.authorize(request, `http://${authority}`);
        const allowed = editorialPermission(session, 'edit', 'museum');
        if (allowed !== 200) { response.writeHead(allowed).end(); return; }
        response.setHeader('Content-Security-Policy', "worker-src 'none'; frame-ancestors 'none'; base-uri 'self'");
        if (file === 'sw.js') { response.writeHead(404).end(); return; }
      }
      if (file === 'index.html' && (options.signIn || options.authorize)) {
        let html = await readFile(resolve(output, file), 'utf8');
        if (options.signIn) {
          const link = options.signIn();
          if (!link) { response.writeHead(503).end(); return; }
          if (!/^http:\/\/127\.0\.0\.1:[1-9]\d*\/connexion$/.test(link)) throw new Error('Destination locale invalide.');
          html = html.replace('</head>', `<meta name="dday-editorial-demo" content="${link}"></head>`);
        }
        if (options.authorize) html = html.replace(/<script id="vite-plugin-pwa:register-sw" [^>]*><\/script>/, '');
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html) });
        response.end(request.method === 'HEAD' ? undefined : html);
        return;
      }
      await serveFile(request, response, output, file, outputTypes.get(extname(file)) ?? 'application/octet-stream');
    }
    void handle(file).catch(() => {
      if (response.headersSent || response.destroyed) response.destroy();
      else response.writeHead(500).end();
    });
  });
  const local = await listen(server, options.port ?? 0);
  authority = options.signIn ? `localhost:${new URL(local.origin).port}` : local.authority;
  return { ...local, origin: `http://${authority}` };
}

async function sourceRevision() {
  const cwd = fileURLToPath(new URL('../../', import.meta.url));
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
  const inputs = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--',
    'src', 'scripts', 'public', 'tools/editorial', 'index.html', 'vite.config.ts', 'tsconfig.json', 'package.json', 'package-lock.json'],
  { cwd, encoding: 'utf8' }).split('\0').filter(Boolean);
  const hash = createHash('sha256');
  for (const name of [...new Set(inputs)].sort()) {
    const path = resolve(cwd, name);
    const info = await lstat(path).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    if (!info?.isFile()) throw new ReleaseConflict('Une source du build est absente ou a été redirigée.');
    hash.update(JSON.stringify([name, info.size]) + '\0');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
  }
  return `${head}+${hash.digest('hex')}`;
}

export async function startEditorialServer(port = 44209, options: {
  workspaceDirectory?: string;
  build?: CandidateBuilder;
  authorize?: ResolveEditorialSession;
  codeRevision?: string;
  publicationPollMs?: number;
  onPublicationAvailability?: (available: boolean) => void;
  exclusiveHostedWorkspace?: boolean;
  demo?: { visitorOrigin: string };
  remote?: {
    identity: Parameters<typeof createEditorialIdentity>[0];
    workspace: (token: string) => RemoteEditorialWorkspace;
    previewOrigin?: string;
    publisher?: EditorialPublisher;
    configurePublication?: Parameters<typeof createEditorialApi>[0]['configurePublication'];
    visitorOrigin?: string;
  };
} = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('Port éditorial invalide.');
  const { remote, demo } = options;
  if (options.exclusiveHostedWorkspace && !remote) throw new Error('Le verrou de service ne concerne que l’atelier distant.');
  if (demo && (process.env.NODE_ENV !== 'development' || remote || options.authorize || !options.workspaceDirectory ||
      !/^http:\/\/localhost:[1-9]\d*$/.test(demo.visitorOrigin))) throw new Error('La démonstration exige le mode développement sur la boucle locale.');
  if (remote && (!options.workspaceDirectory || options.authorize)) throw new Error('L’atelier distant demande un dossier et une identité dédiés.');
  const identity = remote ? createEditorialIdentity(remote.identity) : null;
  const remoteOrigin = remote ? new URL(remote.identity.origin) : null;
  const visitor = remote?.visitorOrigin ? new URL(remote.visitorOrigin) : null;
  if (visitor && (visitor.protocol !== 'https:' || remote?.visitorOrigin !== visitor.origin || visitor.hostname === remoteOrigin?.hostname)) {
    throw new Error('L’adresse publique doit être une origine HTTPS distincte.');
  }
  const visitorUrl = demo ? `${demo.visitorOrigin}/` : visitor?.href;
  let demoIdentity: ReturnType<typeof createDemoIdentity> | undefined;
  const authorizeDemo: ResolveEditorialSession | undefined = demo ? async (request) => demoIdentity?.authorize(request) ?? null : undefined;
  const privatePreview = remote?.previewOrigin && remoteOrigin
    ? createRemotePreview(remote.previewOrigin, remoteOrigin, remote.identity.workspaceId, remote.identity.resolveToken) : null;
  const [editorRoot, publicRoot] = await Promise.all([realpath(toolDirectory), realpath(publicDirectory)]);
  const previews = new Map<string, Promise<LocalServer>>();
  let runner: EditorialPublicationRunner | undefined;
  const startingRevision = options.workspaceDirectory ? options.codeRevision ?? await sourceRevision() : '';
  const api = options.workspaceDirectory ? await createEditorialApi({
    directory: options.workspaceDirectory,
    catalog: editorialCatalog,
    getCodeRevision: async () => {
      const revision = options.codeRevision ?? await sourceRevision();
      if (revision !== startingRevision) throw new ReleaseConflict('Les sources ont changé. Redémarrez l’atelier avant de construire un aperçu.');
      return revision;
    },
    build: options.build ?? (async (input) => (await import('./candidate-build')).buildEditorialCandidate(input)),
    authorize: identity?.authorize ?? authorizeDemo ?? options.authorize,
    demo: !!demo, visitorUrl, protectedLocalPreview: !!demo,
    workspaceId: remote?.identity.workspaceId,
    remoteWorkspace: remote?.workspace,
    privatePreview: privatePreview?.createLink,
    exclusiveHostedWorkspace: options.exclusiveHostedWorkspace,
    publisher: remote?.publisher,
    configurePublication: remote?.configurePublication,
    onPublicationRunner: (publication) => { runner = publication; },
    preview: async (id, output, files) => {
      let preview = previews.get(id);
      if (!preview) {
        let old: Promise<LocalServer> | undefined;
        if (previews.size >= 4) {
          const [oldId, candidate] = previews.entries().next().value!;
          old = candidate;
          previews.delete(oldId);
        }
        preview = (async () => {
          if (old) await (await old).close();
          return startEditorialPreview(output, files, {
            authorize: demo ? async (request, origin) => demoIdentity?.authorizePreview(request, origin) ?? null : undefined,
          });
        })();
        previews.set(id, preview);
        void preview.catch(() => { if (previews.get(id) === preview) previews.delete(id); });
      }
      return (await preview).origin;
    },
    serveMedia: (request, response, path, mime) => serveFile(request, response, dirname(path), basename(path), mime),
  }) : undefined;
  let authority = '';
  const server = createServer((request, response) => {
    for (const [name, value] of Object.entries(securityHeaders)) response.setHeader(name, value);
    async function handle() {
      if (privatePreview && request.headers.host === privatePreview.origin.host) {
        response.setHeader('Strict-Transport-Security', 'max-age=31536000');
        response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; worker-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
        const url = request.url ?? '';
        if (url === '/api/preview/redeem') return privatePreview.redeem(request, response);
        if (request.method !== 'GET' && request.method !== 'HEAD') { response.writeHead(405).end(); return; }
        if (url === '/apercu') return serveFile(request, response, editorRoot, 'preview-access.html', 'text/html; charset=utf-8');
        if (url === '/preview-access.mjs') return serveFile(request, response, editorRoot, 'preview-access.mjs', 'text/javascript; charset=utf-8');
        const grant = await privatePreview.authorize(request);
        if (!grant) { response.writeHead(403).end(); return; }
        let path: string;
        try { path = decodeURIComponent(url.split('?')[0]); }
        catch { response.writeHead(400).end(); return; }
        const key = path.slice(1);
        const file = grant.files.has(key) && key !== 'sw.js' ? key : /^\/(?:parcours\/?|(?:player|lecteur)\/?|stop\/\d{2}\/?|)$/.test(path) ? 'index.html' : null;
        if (!file) { response.writeHead(404).end(); return; }
        return serveFile(request, response, grant.output, file, outputTypes.get(extname(file)) ?? 'application/octet-stream');
      }
      if (request.headers.host !== (remoteOrigin?.host ?? authority)) { response.writeHead(421).end(); return; }
      if (remote && remoteOrigin && identity) {
        const storageOrigin = new URL(remote.identity.url).origin;
        response.setHeader('Content-Security-Policy', securityHeaders['Content-Security-Policy'].replace("connect-src 'self'", `connect-src 'self' ${storageOrigin}`));
        response.setHeader('Strict-Transport-Security', 'max-age=31536000');
      }
      const activeIdentity = identity ?? demoIdentity;
      if (activeIdentity) {
        if (request.method === 'GET' && request.url === '/api/session/context') {
          response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ mode: demo ? 'demo' : 'email', visitorUrl }));
          return;
        }
        if (await activeIdentity.handle(request, response)) return;
        const path = request.url?.split('?')[0] ?? '';
        const connection = connectionRoutes.get(path);
        if (connection && (request.method === 'GET' || request.method === 'HEAD')) {
          return await serveFile(request, response, editorRoot, connection.file, connection.mime);
        }
        if (!path.startsWith('/api/') && path !== '/editor.css') {
          const session = await activeIdentity.authorize(request);
          const allowed = editorialPermission(session, 'edit', remote?.identity.workspaceId ?? 'museum');
          if (allowed === 401 && path === '/') { response.writeHead(303, { Location: '/connexion' }).end(); return; }
          if (allowed !== 200) { response.writeHead(allowed).end(); return; }
        }
      }
      if (api && request.url?.startsWith('/api/')) return api(request, response, remoteOrigin?.origin ?? `http://${authority}`);
      if (!api && request.method === 'GET' && request.url?.startsWith('/api/languages?')) {
        if (await handleEditorialLanguages(request, response, { catalog: editorialCatalog, draft: null })) return;
      }
      if (!api && request.method === 'GET' && request.url === '/api/studio') {
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end('{"enabled":false}');
        return;
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, { Allow: 'GET, HEAD' }).end();
        return;
      }
      const url = request.url ?? '';
      const path = url.split('?')[0];
      if (url === '/catalog.json') {
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(catalog) });
        response.end(request.method === 'HEAD' ? undefined : catalog);
        return;
      }
      const staticRoute = staticRoutes.get(url);
      if (staticRoute) { await serveFile(request, response, editorRoot, staticRoute.file, staticRoute.mime); return; }
      const image = imageRoutes.get(url);
      if (image) { await serveFile(request, response, publicRoot, url.slice(1), image); return; }
      const audio = audioRoutes.get(path);
      if (audio && (url === path || url === audio.url)) {
        await serveFile(request, response, publicRoot, audio.file, 'audio/mpeg');
        return;
      }
      response.writeHead(404).end();
    }
    void handle().catch(() => {
      if (response.headersSent || response.destroyed) response.destroy();
      else response.writeHead(500).end();
    });
  });
  const local = await listen(server, port);
  authority = local.authority;
  if (demo) demoIdentity = createDemoIdentity({ origin: local.origin });
  let processing: Promise<unknown> | undefined;
  let publicationAvailable = true;
  const timer = runner ? setInterval(() => {
    if (processing || !runner) return;
    function updateAvailability(available: boolean) {
      if (available === publicationAvailable) return;
      publicationAvailable = available;
      options.onPublicationAvailability?.(available);
    }
    processing = runner.step().then(() => updateAvailability(true), () => updateAvailability(false))
      .finally(() => { processing = undefined; });
  }, options.publicationPollMs ?? 5000) : undefined;
  return {
    origin: local.origin,
    async close() {
      clearInterval(timer);
      await Promise.all([processing, local.close(), ...[...previews.values()].map(async (preview) => (await preview).close())]);
    },
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || !['--workspace', '--remote'].includes(args[0]) || !isAbsolute(args[1]))) {
    throw new Error('Indiquez un dossier éditorial absolu avec --workspace ou --remote, ou laissez la commande sans argument.');
  }
  const remote = args[0] === '--remote' ? (await import('./remote-config')).remoteEditorialConfig(process.env, args[1]) : undefined;
  const running = await startEditorialServer(44209, { workspaceDirectory: args[1], remote });
  const stop = () => { void running.close().catch(() => { process.exitCode = 1; }); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  process.stdout.write(`Éditeur : ${remote?.identity.origin ?? running.origin}/\n`);
}
