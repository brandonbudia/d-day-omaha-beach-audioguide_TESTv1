import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { lstat, realpath, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { editorialCatalog } from './catalogue';
import { createEditorialApi } from './editorial-api';
import type { ResolveEditorialSession } from './access';
import { ReleaseConflict, type CandidateBuilder } from './releases';

const host = '127.0.0.1';
const toolDirectory = fileURLToPath(new URL('./', import.meta.url));
const publicDirectory = fileURLToPath(new URL('../../public/', import.meta.url));
const staticRoutes = new Map([
  ['/', { file: 'index.html', mime: 'text/html; charset=utf-8' }],
  ['/editor.css', { file: 'editor.css', mime: 'text/css; charset=utf-8' }],
  ...['editor.mjs', 'draft.mjs', 'media.mjs'].map((file) => [`/${file}`, { file, mime: 'text/javascript; charset=utf-8' }] as const),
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

async function startPreview(output: string, filePaths: string[]) {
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
    void serveFile(request, response, output, file, outputTypes.get(extname(file)) ?? 'application/octet-stream').catch(() => {
      if (response.headersSent || response.destroyed) response.destroy();
      else response.writeHead(500).end();
    });
  });
  const local = await listen(server, 0);
  authority = local.authority;
  return local;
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
} = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('Port éditorial invalide.');
  const [editorRoot, publicRoot] = await Promise.all([realpath(toolDirectory), realpath(publicDirectory)]);
  const previews = new Map<string, Promise<LocalServer>>();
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
    authorize: options.authorize,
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
          return startPreview(output, files);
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
      if (request.headers.host !== authority) { response.writeHead(421).end(); return; }
      if (api && request.url?.startsWith('/api/')) return api(request, response, `http://${authority}`);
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
  return {
    origin: local.origin,
    async close() { await Promise.all([local.close(), ...[...previews.values()].map(async (preview) => (await preview).close())]); },
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--workspace' || !isAbsolute(args[1]))) {
    throw new Error('Indiquez un dossier éditorial absolu avec --workspace, ou laissez la commande sans argument.');
  }
  const { origin } = await startEditorialServer(44209, { workspaceDirectory: args[1] });
  process.stdout.write(`Éditeur local : ${origin}/\n`);
}
