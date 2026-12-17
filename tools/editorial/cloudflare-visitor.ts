import { audioRange } from './audio-range';
import { visitorAudioLength, type VisitorAudioLengths } from './visitor-audio-lengths';

type AssetBinding = { fetch(request: Request): Promise<Response> };
type FixedLength = new (size: number) => TransformStream<Uint8Array, Uint8Array>;

function ifRangeMatches(value: string | null, headers: Headers) {
  if (!value) return true;
  if (value.startsWith('"')) return value === headers.get('ETag');
  const lastModified = headers.get('Last-Modified');
  return !!lastModified && Number.isFinite(Date.parse(lastModified)) && Date.parse(value) === Date.parse(lastModified);
}

function partialBody(body: ReadableStream<Uint8Array>, start: number, length: number) {
  const reader = body.getReader();
  let skip = start;
  let remaining = length;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (remaining > 0) {
          const { value, done } = await reader.read();
          if (done) throw new Error('Incomplete audio asset response');
          if (value.byteLength <= skip) { skip -= value.byteLength; continue; }
          const chunk = value.subarray(skip, skip + remaining);
          remaining -= chunk.byteLength;
          skip = 0;
          controller.enqueue(chunk);
          if (remaining === 0) {
            controller.close();
            void reader.cancel().catch(() => undefined);
          }
          return;
        }
      } catch (error) {
        controller.error(error);
        void reader.cancel().catch(() => undefined);
      }
    },
    cancel(reason) { return reader.cancel(reason); },
  });
  const fixedLengthStream = (globalThis as typeof globalThis & { FixedLengthStream?: FixedLength }).FixedLengthStream;
  if (!fixedLengthStream) return stream;
  const { readable, writable } = new fixedLengthStream(length);
  void stream.pipeTo(writable).catch(() => undefined);
  return readable;
}

export default {
  async fetch(request: Request, env: VisitorAudioLengths & { ASSETS: AssetBinding; STATISTICS_COLLECTOR?: AssetBinding }) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === '/api/statistics') {
      if (url.hostname !== 'dday-audioguide-testv1.brandonbudia19.workers.dev' || !env.STATISTICS_COLLECTOR) {
        return Response.json({ enabled: false, epoch: 0 }, { headers: { 'Cache-Control': 'no-store' } });
      }
      return env.STATISTICS_COLLECTOR.fetch(request);
    }
    if ((request.method !== 'GET' && request.method !== 'HEAD') || !/^\/audio\/.+\.mp3$/i.test(path)) return env.ASSETS.fetch(request);
    const rangeHeader = request.headers.get('Range');
    const assetHeaders = new Headers(request.headers);
    assetHeaders.delete('Range');
    assetHeaders.delete('If-Range');
    if (rangeHeader) assetHeaders.set('Accept-Encoding', 'identity');
    const full = await env.ASSETS.fetch(new Request(request, { headers: assetHeaders }));
    const contentType = full.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
    if (full.status === 200 && contentType === 'text/html') {
      void full.body?.cancel().catch(() => undefined);
      return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
    }
    if (full.status !== 200 || contentType !== 'audio/mpeg') return full;
    const size = Number(full.headers.get('Content-Length')) || visitorAudioLength(env, path) || 0;
    if (!Number.isSafeInteger(size) || size <= 0 || !['', 'identity'].includes(full.headers.get('Content-Encoding') ?? '')) return full;
    const headers = new Headers(full.headers);
    if (/^[a-f0-9]{8}-dday-audioguide-testv1\.brandonbudia19\.workers\.dev$/.test(url.hostname)) headers.set('Cache-Control', 'private, no-store');
    headers.set('X-DDAY-Audio-Proxy', 'range-v1');
    headers.set('Accept-Ranges', 'bytes');
    const range = request.method === 'GET' && ifRangeMatches(request.headers.get('If-Range'), full.headers) ? audioRange(rangeHeader, size) : undefined;
    if (range === undefined || !full.body) return new Response(full.body, { status: 200, headers });
    if (range === null) {
      void full.body.cancel().catch(() => undefined);
      headers.set('Content-Length', '0');
      headers.set('Content-Range', `bytes */${size}`);
      return new Response(null, { status: 416, headers });
    }
    const length = range.end - range.start + 1;
    headers.set('Content-Length', String(length));
    headers.set('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    return new Response(partialBody(full.body, range.start, length), { status: 206, headers });
  },
};
