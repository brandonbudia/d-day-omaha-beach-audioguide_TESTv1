import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getMediaResource } from '../../src/data/mediaCatalog';
import { ENGLISH_STOP_LABELS } from '../../src/data/stopLabels';
import { STOPS } from '../../src/data/stops';
import { LANGUAGES } from '../../src/i18n/translations';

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

const stations = STOPS.map((stop) => ({
  id: stop.id,
  title: stop.title,
  subtitle: stop.subtitle,
  description: stop.detailDescription,
  sector: stop.sector,
  imageUrl: stop.imageUrl,
  photos: stop.photos,
  englishTitle: ENGLISH_STOP_LABELS[stop.id]?.title ?? '',
  audio: LANGUAGES.map(({ code: language }) => {
    const { status, url, bytes, sha256, durationSeconds } = getMediaResource(stop.id, language);
    return { language, status, url, bytes, sha256, durationSeconds };
  }),
}));
const catalog = JSON.stringify({
  revision: createHash('sha256').update(JSON.stringify(stations)).digest('hex'),
  stations,
});

const imageRoutes = new Map<string, string>();
const audioRoutes = new Map<string, { file: string; url: string }>();
for (const station of stations) {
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

export async function startEditorialServer(port = 44209) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('Port éditorial invalide.');
  const [editorRoot, publicRoot] = await Promise.all([realpath(toolDirectory), realpath(publicDirectory)]);
  let authority = '';
  const server = createServer((request, response) => {
    for (const [name, value] of Object.entries(securityHeaders)) response.setHeader(name, value);
    async function handle() {
      if (request.headers.host !== authority) { response.writeHead(421).end(); return; }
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
  await new Promise<void>((ready, reject) => {
    server.once('error', reject);
    server.listen({ host, port, exclusive: true }, () => {
      const address = server.address();
      if (!address || typeof address === 'string') { reject(new Error('Adresse éditoriale indisponible.')); return; }
      authority = `${host}:${address.port}`;
      server.removeListener('error', reject);
      ready();
    });
  });
  return {
    origin: `http://${authority}`,
    close: () => new Promise<void>((done, fail) => server.close((error) => error ? fail(error) : done())),
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { origin } = await startEditorialServer();
  process.stdout.write(`Éditeur local : ${origin}/\n`);
}
