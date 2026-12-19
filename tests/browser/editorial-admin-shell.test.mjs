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
  let previewRevision = revision;
  let build = null;
  let previewReads = 0;
  let preparedRevision;
  const json = (res, value, code = 200) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
  try {
    server = createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const path = url.pathname;
      if (path === '/catalog.json') return json(res, catalog);
      if (path === '/api/studio') return json(res, { enabled: true, draft, revision, publicVersion: version, active: version, versions: [{ id: version, createdAt: now - 60_000 }, { id: candidate, createdAt: now }], unreadable: [],
        canBuild: true, canAlign: false, canListJobs: true, canPreview: true, canActivate: true, previewVersion: candidate, previewRevision,
        cloudflarePublication: { baseline: version, generation: 'fixture' }, cloudflareStatistics: true, cloudflareSharedDrafts: true, cloudflareMedia: true,
        studioCapabilities: { translate: true }, build });
      if (path === '/api/jobs') return json(res, { jobs: [job], activeCount: 0 });
      if (path === '/api/studio-job' && req.method === 'GET') return json(res, { job: { ...job, results: [] } });
      if (path === '/api/statistics') return json(res, { error: 'Rapport statistique simulé indisponible.' }, 503);
      if (path === '/api/draft/history') return json(res, { entries: [] });
      if (path === '/api/draft' && req.method === 'PUT') {
        const chunks = []; for await (const chunk of req) chunks.push(chunk);
        const value = JSON.parse(Buffer.concat(chunks).toString());
        if (conflict || value.revision !== revision) return json(res, { error: 'Conflit de sauvegarde simulé.' }, 409);
        await new Promise(resolve => setTimeout(resolve, 200));
        saves++; draft = value.draft; revision = String(saves).padStart(64, '0'); return json(res, { revision });
      }
      if (path === '/api/prepare' && req.method === 'POST') {
        const chunks = []; for await (const chunk of req) chunks.push(chunk);
        const value = JSON.parse(Buffer.concat(chunks).toString());
        preparedRevision = value.revision;
        if (preparedRevision !== revision) return json(res, { error: 'Révision obsolète.' }, 409);
        builds++; await new Promise(resolve => setTimeout(resolve, 300));
        build = { id: jobId, status: 'running', revision };
        return json(res, { id: jobId, dispatchConfirmed: true }, 202);
      }
      if (path === '/api/preview' && req.method === 'POST') {
        previewReads++;
        return json(res, { url: 'https://private-preview.example.test/' });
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
    assert.equal(await tab.evaluate(() => document.querySelectorAll('.admin-nav [data-page="studio"]').length), 0);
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
    await tab.evaluate(() => {
      const narration = document.querySelector('#studio-narration');
      narration.value = 'Narration enregistrée par le bouton principal.';
      narration.dispatchEvent(new Event('input', { bubbles:true }));
      const language = document.querySelector('#editor-language');
      language.value = 'en'; language.dispatchEvent(new Event('change', { bubbles:true }));
      const translation = document.querySelector('#translation-fields [name=title]');
      translation.value = 'Workshop test'; translation.dispatchEvent(new Event('input', { bubbles:true }));
    });
    await capture('04-studio');
    await go('#dashboard');
    await tab.waitFor(() => !document.querySelector('.admin-dashboard').hidden);
    await go('#stations/03/overview');
    await tab.waitFor(() => document.querySelector('#editor').dataset.tab === 'overview');
    assert.equal(await tab.evaluate(() => document.querySelector('#station-form [name=title]').value), 'Modification isolée');
    await tab.click('#admin-tab-translations');
    await tab.evaluate(() => {
      const review = document.querySelector('#translation-review');
      review.value = 'validated'; review.dispatchEvent(new Event('change', { bubbles:true }));
    });
    await tab.click('.admin-global-preview');
    await tab.waitFor(() => document.querySelector('#status').textContent.includes('Complétez les champs traduits'));
    assert.equal(saves, 0);
    assert.equal(builds, 0);
    assert.match(await tab.evaluate(() => document.querySelector('#status').textContent), /Secteur|Texte de la fiche/);
    await tab.evaluate(() => {
      const review = document.querySelector('#translation-review');
      review.value = 'draft'; review.dispatchEvent(new Event('change', { bubbles:true }));
    });
    await tab.click('#admin-tab-audio');
    await tab.evaluate(() => {
      const save = document.querySelector('.admin-global-save'); save.click(); save.dispatchEvent(new MouseEvent('click', { bubbles:true }));
    });
    await tab.waitFor(() => document.querySelector('.admin-global-save').disabled && document.querySelector('.admin-global-save').textContent === 'Enregistrement…');
    await tab.waitFor(() => document.querySelector('#status').textContent.includes('Modifications enregistrées à distance'));
    assert.equal(saves, 1);
    assert.equal(draft.stations.find(item => item.id === '03').title, 'Modification isolée');
    assert.equal(draft.stations.find(item => item.id === '03').studio.narrations.fr.text, 'Narration enregistrée par le bouton principal.');
    assert.equal(draft.stations.find(item => item.id === '03').translations.en.fields.title, 'Workshop test');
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
    assert.equal(await tab.evaluate(() => document.querySelector('#preview-release').disabled), false);
    assert.equal(await tab.evaluate(() => document.querySelector('#activate-release').disabled), true);
    await capture('06-publication');
    await go('#studio/03/audio');
    await tab.waitFor(() => document.querySelector('#editor').dataset.tab === 'audio');
    assert.equal(await tab.evaluate(() => document.querySelector('.admin-nav [aria-current=page]').dataset.page), 'stations');
    await tab.evaluate(() => { const title = document.querySelector('#station-form [name=title]'); title.value = ''; title.dispatchEvent(new Event('input', {bubbles:true})); });
    await tab.click('.admin-global-preview');
    await tab.waitFor(() => document.querySelector('#status').hasAttribute('data-error') && document.querySelector('#editor').dataset.tab === 'overview');
    assert.match(await tab.evaluate(() => document.querySelector('#status').textContent), /Informations de la station/);
    assert.equal(saves, 2);
    assert.equal(builds, 0);
    await tab.evaluate(() => { const title = document.querySelector('#station-form [name=title]'); title.value = 'Aperçu de recette'; title.dispatchEvent(new Event('input', {bubbles:true})); });
    await tab.click('#admin-tab-audio');
    await tab.evaluate(() => { const element = document.querySelector('.admin-global-preview'); element.click(); element.dispatchEvent(new MouseEvent('click', { bubbles:true })); });
    await tab.waitFor(() => document.querySelector('#publication-status').textContent.includes('Demande de préparation de l’aperçu enregistrée'));
    assert.equal(builds, 1);
    assert.equal(saves, 3);
    assert.equal(preparedRevision, revision);
    assert(await tab.evaluate(() => document.querySelector('#activate-release').disabled));
    // The durable runner completes. Reusing the exact saved revision must not create another build.
    previewRevision = revision;
    build = { id: jobId, status: 'ready', revision };
    await go('#stations/03/audio');
    await tab.waitFor(() => document.querySelector('#editor').dataset.tab === 'audio');
    await tab.click('.admin-global-preview');
    await tab.waitFor(() => document.querySelector('#publication-status').textContent.includes('aperçu des modifications enregistrées est prêt'));
    assert.equal(builds, 1);
    assert.equal(saves, 3);
    await tab.waitFor(() => !document.querySelector('#preview-link').hidden);
    assert.equal(await tab.evaluate(() => document.querySelector('#preview-link').href), 'https://private-preview.example.test/stop/03?hl=fr');
    assert.equal(previewReads, 1);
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
    await tab.click('.admin-global-preview');
    await tab.waitFor(() => document.querySelector('#status').textContent.includes('Conflit de sauvegarde'));
    assert.equal(saves, 3);
    assert.equal(builds, 1);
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
