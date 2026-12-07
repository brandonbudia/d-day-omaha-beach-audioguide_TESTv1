import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const output = process.argv[2];
if (process.argv.length !== 3 || !output || !isAbsolute(output)) {
  throw new Error('Indiquez un nouveau dossier absolu pour le paquet Cloudflare TESTv1.');
}
const source = fileURLToPath(new URL('./', import.meta.url));
const assets = join(output, 'assets');
await mkdir(output);
await mkdir(assets);
for (const name of ['index.html', 'editor.css', 'editor.mjs', 'draft.mjs', 'media.mjs', 'language-editor.mjs']) {
  await copyFile(join(source, name), join(assets, name));
}
await build({ entryPoints: [join(source, 'cloudflare-workshop.ts')], outfile: join(output, 'worker.mjs'),
  bundle: true, platform: 'node', format: 'esm', target: 'es2022', minify: true });
const config = {
  name: 'dday-editorial-testv1', main: 'worker.mjs', compatibility_date: '2026-12-07', compatibility_flags: ['nodejs_compat'],
  workers_dev: true, preview_urls: false, observability: { enabled: false },
  assets: { directory: './assets', binding: 'ASSETS', run_worker_first: true, html_handling: 'none' },
};
await writeFile(join(output, 'wrangler.json'), JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
