import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const output = process.argv[2];
if (process.argv.length !== 3 || !output || !isAbsolute(output)) {
  throw new Error('Indiquez un nouveau dossier absolu pour le paquet Cloudflare TESTv1.');
}
const source = fileURLToPath(new URL('./', import.meta.url));
await mkdir(output);
const types = { 'index.html': 'text/html', 'editor.css': 'text/css', 'editor.mjs': 'application/javascript',
  'draft.mjs': 'application/javascript', 'media.mjs': 'application/javascript', 'language-editor.mjs': 'application/javascript',
  'backup.mjs': 'application/javascript', 'backup-editor.mjs': 'application/javascript', 'museum-editor.mjs': 'application/javascript',
  'statistics-dashboard.mjs': 'application/javascript', 'studio-editor.mjs': 'application/javascript',
  'admin.css': 'text/css', 'admin-shell.mjs': 'application/javascript', 'admin-jobs.mjs': 'application/javascript', 'admin-guide.mjs': 'application/javascript' };
const assets = await Promise.all(Object.entries(types).map(async ([name, type]) => [
  '/' + name, { type, text: await readFile(join(source, name), 'utf8') },
]));
const visitor = await build({ entryPoints: [join(source, 'cloudflare-visitor.ts')], bundle: true, minify: true,
  format: 'esm', target: 'es2022', write: false });
const contents = `
  import { WorkerEntrypoint } from 'cloudflare:workers';
  import workshop from './cloudflare-workshop.ts';
  import { serveCloudflareBuild } from './cloudflare-build-service.ts';
  import { pruneStatistics, serveStatisticsPublic, statisticsPrivacyApproved } from './statistics.ts';
  const assets = new Map(${JSON.stringify(assets)});
  export class EditorialBuilds extends WorkerEntrypoint {
    fetch(request) { return serveCloudflareBuild(request, this.env, ${JSON.stringify(visitor.outputFiles[0].text)}); }
  }
  export class StatisticsCollector extends WorkerEntrypoint {
    async fetch(request) {
      const { hostname, pathname } = new URL(request.url);
      if (hostname !== 'dday-audioguide-testv1.brandonbudia19.workers.dev' || pathname !== '/api/statistics') {
        return new Response(null, { status: 404 });
      }
      const db = await statisticsPrivacyApproved(this.env.STATISTICS_DB) ? this.env.STATISTICS_DB : undefined;
      return serveStatisticsPublic(request, db);
    }
  }
  export default {
    async scheduled(_event, env) { if (env.STATISTICS_DB) await pruneStatistics(env.STATISTICS_DB); },
    fetch(request, env, context) {
      return workshop.fetch(request, { ...env, ASSETS: { async fetch(assetRequest) {
        const asset = assets.get(new URL(assetRequest.url).pathname);
        if (!asset) return new Response(null, { status: 404 });
        return new Response(assetRequest.method === 'HEAD' ? null : asset.text,
          { headers: { 'Content-Type': asset.type + '; charset=utf-8' } });
      } } }, context);
    },
  };
`;
await build({ stdin: { contents, resolveDir: source }, outfile: join(output, 'worker.mjs'),
  bundle: true, platform: 'node', format: 'esm', target: 'es2022', minify: true, external: ['cloudflare:workers'] });
const config = {
  name: 'dday-editorial-testv1', main: 'worker.mjs', compatibility_date: '2026-12-07',
  compatibility_flags: ['nodejs_compat', 'global_fetch_strictly_public'],
  workers_dev: true, preview_urls: false, observability: { enabled: false },
  vars: {
    ...(process.env.DDAY_EDITORIAL_VISITOR_HOME_URL && { VISITOR_HOME_URL: process.env.DDAY_EDITORIAL_VISITOR_HOME_URL }),
    ...(process.env.DDAY_EDITORIAL_MEDIA_STORAGE_URL && { MEDIA_STORAGE_URL: process.env.DDAY_EDITORIAL_MEDIA_STORAGE_URL }),
    ...(process.env.DDAY_TESTV1_PUBLICATION_PLAN && { TESTV1_PUBLICATION_PLAN: process.env.DDAY_TESTV1_PUBLICATION_PLAN }),
    ...(process.env.DDAY_TESTV1_WORKFLOW_COMMIT && { TESTV1_WORKFLOW_COMMIT: process.env.DDAY_TESTV1_WORKFLOW_COMMIT }),
    ...(process.env.DDAY_TESTV1_PREVIEW_PROTECTED === 'true' && { TESTV1_PREVIEW_PROTECTED: 'true' }),
    ...(process.env.DDAY_TESTV1_STATISTICS_D1_ID && process.env.DDAY_TESTV1_STATISTICS_PRIVACY_APPROVED === 'true' &&
      { STATISTICS_PRIVACY_APPROVED: 'true' }),
    ...(process.env.DDAY_TESTV1_STUDIO_ENABLED === 'true' && { TESTV1_STUDIO_ENABLED: 'true' }),
  },
  ...(process.env.DDAY_EDITORIAL_D1_ID && { d1_databases: [
    { binding: 'EDITORIAL_DRAFTS', database_name: 'dday-editorial-testv1-drafts', database_id: process.env.DDAY_EDITORIAL_D1_ID },
    ...(process.env.DDAY_TESTV1_STATISTICS_D1_ID ? [{ binding: 'STATISTICS_DB', database_name: 'dday-testv1-statistics',
      database_id: process.env.DDAY_TESTV1_STATISTICS_D1_ID }] : []),
  ] }),
};
await writeFile(join(output, 'wrangler.json'), JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
