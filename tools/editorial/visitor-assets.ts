export const visitorContentTypes = new Map(Object.entries({ '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript', '.mjs': 'application/javascript', '.json': 'application/json', '.mp3': 'audio/mpeg',
  '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' }));

export const visitorAssetConfiguration = {
  not_found_handling: 'single-page-application', run_worker_first: ['/audio/*'],
  _headers: `https://:candidate-dday-audioguide-testv1.brandonbudia19.workers.dev/*
  Cache-Control: private, no-store
  Content-Security-Policy: worker-src 'none'; frame-ancestors 'none'
  X-Robots-Tag: noindex, nofollow
`,
};

export const statisticsCollectorBinding = {
  name: 'STATISTICS_COLLECTOR', type: 'service',
  service: 'dday-editorial-testv1', entrypoint: 'StatisticsCollector',
};

export function visitorAssetsWithStatistics(statistics: boolean) {
  return statistics ? { ...visitorAssetConfiguration,
    run_worker_first: [...visitorAssetConfiguration.run_worker_first, '/api/statistics'] } : visitorAssetConfiguration;
}

export function isVisitorAsset(path: string, audio: ReadonlySet<string>) {
  if (!/^\/[A-Za-z0-9._/-]+$/.test(path) || path.split('/').slice(1).some(segment => !segment || segment === '.' || segment === '..')) return false;
  return ['/index.html', '/manifest.json', '/robots.txt', '/fonts/opendyslexic/OFL.txt'].includes(path) ||
    /^\/(?:sw|workbox-[a-f0-9]+|registerSW|offline-shell-worker-[a-f0-9]+)\.js$/.test(path) ||
    (/^\/assets\/.*\.(?:js|css|png|webp|svg|woff2)$/.test(path) && !path.startsWith('/assets/aistudio/')) ||
    /^\/(?:images|icons)\/.*\.(?:png|webp|svg)$/.test(path) || /^\/fonts\/.*\.woff2$/.test(path) ||
    /^\/images\/editorial\/[a-f0-9]{64}\.jpg$/.test(path) ||
    /^\/[^/]+\.(?:png|webp|svg)$/.test(path) || audio.has(path);
}
