import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { launchChrome } from './chrome.mjs';
import { createDraft } from '../../tools/editorial/draft.mjs';

const root = new URL('../../tools/editorial/', import.meta.url);
const catalog = { revision: 'administration-isolée', stations: [
  { id: '01', title: 'Histoires du musée', subtitle: 'Le lieu et son histoire', description: 'Une fiche historique.', sector: 'Accueil', audio: [], englishTitle: 'Museum history' },
  { id: '02', title: 'Collections et mémoires', subtitle: 'Une seconde fiche', description: 'Récit de démonstration.', sector: 'Parcours', audio: [] },
] };
const jobId = 'c0360078-54b1-42b9-adc2-f44dc88a12b1';
const version = '0362d5d2-5c63-4887-95b0-20c2a104a2f8';
const candidate = 'a0360078-54b1-42b9-adc2-f44dc88a12b1';
const now = Date.now();
const assets = new Set(['index.html', 'editor.css', 'admin.css', 'editor.mjs', 'admin-shell.mjs', 'admin-guide.mjs', 'admin-jobs.mjs', 'draft.mjs', 'media.mjs', 'language-editor.mjs', 'studio-editor.mjs', 'backup.mjs', 'backup-editor.mjs', 'museum-editor.mjs', 'statistics-dashboard.mjs']);

test('the full workshop preserves form input across routes, presents jobs and works on mobile', async () => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'dday-browser-editorial-layout-'));
  let browser, server;
  let revision = 'a'.repeat(64), saves = 0;
  let draft = createDraft(catalog);
  draft.stations.push({ id: '03', title: 'Station de recette', subtitle: '', description: 'Exemple isolé.', sector: 'Hall', archived: false, media: [], studio: { narrations: { fr: { text: 'Une narration de démonstration.', status: 'draft', origin: 'manual' } } } });
  let job = { id: jobId, kind: 'translate', station: '03', languages: ['en'], status: 'ready', runId: null,
    revision, createdAt: now, updatedAt: now, canCancel: false, resultAvailable: true, errorCount: 0 };
  let conflict = false;
  let builds = 0;
  const json = (res, value, code = 200) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
  try {
    server = createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const path = url.pathname;
      if (path === '/catalog.json') return json(res, catalog);
      if (path === '/api/studio') return json(res, { enabled: true, draft, revision, publicVersion: version, active: version, versions: [{ id: version, createdAt: now - 60_000 }, { id: candidate, createdAt: now }], unreadable: [],
        canBuild: true, canAlign: false, canListJobs: true, canPreview: true, canActivate: true, previewVersion: candidate,
        cloudflarePublication: { baseline: version, generation: 'fixture' }, cloudflareStatistics: true, cloudflareSharedDrafts: true, cloudflareMedia: true,
        studioCapabilities: { translate: true }, build: null });
      if (path === '/api/jobs') return json(res, { jobs: [job], activeCount: 0 });
      if (path === '/api/studio-job' && req.method === 'GET') return json(res, { job: { ...job, results: [] } });
      if (path === '/api/statistics') return json(res, { error: 'Rapport statistique simulé indisponible.' }, 503);
      if (path === '/api/draft/history') return json(res, { entries: [] });
      if (path === '/api/draft' && req.method === 'PUT') {
        const chunks = []; for await (const chunk of req) chunks.push(chunk);
        const value = JSON.parse(Buffer.concat(chunks).toString());
        if (conflict || value.revision !== revision) return json(res, { error: 'Conflit de sauvegarde simulé.' }, 409);
        saves++; draft = value.draft; revision = 'b'.repeat(64); return json(res, { revision });
      }
      if (path === '/api/prepare' && req.method === 'POST') {
        builds++; await new Promise(resolve => setTimeout(resolve, 300));
        return json(res, { id: jobId, dispatchConfirmed: true }, 202);
      }
      if (path.startsWith('/api/')) return json(res, { error: 'Donnée de recette indisponible.' }, 404);
      const file = path === '/' ? 'index.html' : path.slice(1);
      if (!assets.has(file)) return res.writeHead(404).end();
      res.writeHead(200, { 'Content-Type': file.endsWith('.mjs') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' });
      res.end(await readFile(new URL(file, root)));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    browser = await launchChrome({ profile: join(directory, 'chrome-profile'), origin, width: 1440, height: 900 });
    const tab = await browser.openTab();
    await tab.navigate();
    await tab.waitFor(() => document.querySelector('.admin-page-title')?.textContent === 'Tableau de bord');
    const shots = process.env.ADMIN_SCREENSHOT_DIR;
    const capture = async name => {
      if (!shots) return;
      await mkdir(shots, { recursive: true });
      const { data } = await tab.send('Page.captureScreenshot', { format: 'png' });
      await writeFile(join(shots, `${name}.png`), Buffer.from(data, 'base64'));
    };
    const go = async route => {
      await tab.evaluate(hash => { location.hash = hash; }, route);
      await tab.waitFor(hash => location.hash === hash && !!document.querySelector('.admin-page:not([hidden])'), route);
    };
    await tab.waitFor(() => document.querySelector('.dashboard-metric strong')?.textContent === '3');
    await capture('01-tableau-bord');
    await go('#stations');
    await tab.waitFor(() => !document.querySelector('.admin-stations').hidden);
    await capture('02-catalogue');
    await tab.evaluate(() => { const search = document.querySelector('#search'); search.value = 'recette'; search.dispatchEvent(new Event('input')); });
    assert.equal(await tab.evaluate(() => document.querySelectorAll('#stations li').length), 1);
    await tab.click('[data-station="03"]');
    await tab.waitFor(() => document.querySelector('#editor').dataset.tab === 'overview');
    await tab.click('.admin-wizard button');
    assert.equal(await tab.evaluate(() => document.querySelectorAll('.wizard-steps li').length), 8);
    await tab.click('.admin-wizard button');
    await capture('03-editeur');
    await tab.evaluate(() => { const title = document.querySelector('#station-form [name=title]'); title.value = 'Modification isolée'; title.dispatchEvent(new Event('input', { bubbles:true })); });
    await tab.click('#admin-tab-translations');
    await tab.waitFor(() => document.querySelector('#editor').dataset.tab === 'translations');
    await capture('04-studio');
    await go('#dashboard');
    await tab.waitFor(() => !document.querySelector('.admin-dashboard').hidden);
    await go('#stations/03/overview');
    await tab.waitFor(() => document.querySelector('#editor').dataset.tab === 'overview');
    assert.equal(await tab.evaluate(() => document.querySelector('#station-form [name=title]').value), 'Modification isolée');
    await tab.click('#save');
    await tab.waitFor(() => document.querySelector('#status').textContent.includes('enregistré à distance'));
    assert.equal(saves, 1);
    await go('#dashboard');
    await tab.waitFor(() => !document.querySelector('.admin-dashboard').hidden);
    await tab.click('.admin-quick-actions button');
    await tab.waitFor(() => location.hash.includes('/04/overview') && document.querySelector('#status').textContent.includes('enregistré à distance'));
    assert.equal(saves, 2);
    await tab.click('.admin-wizard button');
    for (const [tabName, control] of [['media', '#media-form'], ['translations', '#studio-narration-form'], ['audio', '#studio-audio-title'], ['sync', '#transcript-panel'], ['review', '.language-matrix']]) {
      await tab.click(`#admin-tab-${tabName}`);
      await tab.waitFor(([name, selector]) => document.querySelector('#editor').dataset.tab === name && Boolean(document.querySelector(selector)?.getClientRects().length), [tabName, control]);
    }
    await go('#jobs');
    await tab.waitFor(() => document.querySelector('.admin-job h3')?.textContent.includes('Traduction'));
    await capture('05-traitements');
    await tab.click('.admin-job-actions button');
    await tab.waitFor(id => location.hash.includes(`job=${id}`), jobId);
    await tab.send('Page.reload', { ignoreCache: false });
    await tab.waitFor(id => document.querySelector('#editor').dataset.tab === 'translations' && location.hash.includes(`job=${id}`), jobId);
    await go('#publication');
    await tab.waitFor(() => !document.querySelector('.admin-publication').hidden);
    await tab.evaluate(id => { const versions = document.querySelector('#version-list'); versions.value = id; versions.dispatchEvent(new Event('change')); }, candidate);
    assert.equal(await tab.evaluate(() => document.querySelector('#preview-release').disabled || document.querySelector('#activate-release').disabled), false);
    await capture('06-publication');
    await tab.evaluate(() => { const element = document.querySelector('#prepare-release'); element.click(); element.dispatchEvent(new MouseEvent('click', { bubbles:true })); });
    assert.equal(await tab.evaluate(() => document.querySelector('#prepare-release').textContent), 'Envoi de la demande…');
    await tab.waitFor(() => document.querySelector('#publication-status').textContent.includes('Demande de compilation enregistrée'));
    assert.equal(builds, 1);
    for (const route of ['#museum', '#statistics', '#backups', '#guide']) await go(route);
    await tab.waitFor(() => !document.querySelector('.admin-guide').hidden);
    await capture('07-guide');
    await tab.evaluate(() => { const field = document.querySelector('.guide-search input'); field.value = 'conflit'; field.dispatchEvent(new Event('input')); });
    assert(await tab.evaluate(() => document.querySelector('.guide-search-status').textContent.length > 0));
    await tab.send('Emulation.setDeviceMetricsOverride', { width:390, height:844, deviceScaleFactor:1, mobile:true });
    await go('#stations/03/audio');
    await tab.waitFor(() => document.querySelector('#editor').dataset.tab === 'audio');
    await capture('08-mobile');
    assert(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2), 'horizontal overflow on mobile');
    await tab.evaluate(() => { const control = document.querySelector('#admin-tab-audio'); control.focus(); control.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); });
    await tab.waitFor(() => document.querySelector('#editor').dataset.tab === 'sync');
    await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    assert(await tab.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches));
    conflict = true;
    await go('#stations/03/overview');
    await tab.waitFor(() => document.querySelector('#editor').dataset.tab === 'overview');
    await tab.evaluate(() => { const title = document.querySelector('#station-form [name=title]'); title.value = 'Correction concurrente'; title.dispatchEvent(new Event('input', {bubbles:true})); });
    await tab.click('#save');
    await tab.waitFor(() => document.querySelector('#status').textContent.includes('Conflit de sauvegarde'));
    assert.equal(saves, 2);
    assert.equal(await tab.evaluate(() => document.querySelector('#station-form [name=title]').value), 'Correction concurrente');
    const errors = tab.events.filter(({ type }) => type === 'Runtime.exceptionThrown');
    assert.equal(errors.length, 0, JSON.stringify(errors));
    await tab.close();
  } finally {
    await browser?.close();
    if (server) await new Promise(resolve => server.close(resolve));
    const owned = await realpath(directory);
    assert.equal(dirname(owned), await realpath(tmpdir())); assert(basename(owned).startsWith('dday-browser-editorial-layout-'));
    await rm(owned, { recursive:true, maxRetries:3 });
  }
});
