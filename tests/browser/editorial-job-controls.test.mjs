import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { launchChrome } from './chrome.mjs';

const root = new URL('../../tools/editorial/', import.meta.url);
const fixture = `
import { setupStudioEditor } from '/studio-editor.mjs';
import { setupLanguageEditor } from '/language-editor.mjs';

const data = { station: '23', studioPosts: 0, alignmentPosts: 0, studioCancels: 0, studioReads: [], alignmentReads: [] };
const stations = ['23', '24'].map(id => ({
  id, title: 'Station de recette', archived: false, media: [],
  studio: { narrations: { fr: { text: 'Narration française.', status: 'draft', origin: 'manual' } } }
}));
const sha256 = 'a'.repeat(64);
const draft = { stations };
const getStation = () => stations.find(({ id }) => id === data.station);
let releaseStudio;
let releaseAlignment;
let releaseCancel;
let cancelled = false;
const studioJobs = new Map();
const alignmentJobs = new Map();

const studio = setupStudioEditor({
  getContext: language => ({ station: getStation(), draft, studioCapabilities: { translate: true,
    voices: { fr: [{ id: 'F1', minSpeed: 0.8, maxSpeed: 1.3 }, { id: 'M1', minSpeed: 0.8, maxSpeed: 1.3 }] } }, language }),
  mutate(change) { change(draft, getStation()); },
  openTimings() {},
  importAudio() {},
  startJob(options) {
    data.studioPosts++;
    data.lastStudio = options;
    return new Promise(resolve => {
      releaseStudio = () => {
        const job = { id: 'studio-' + options.station, status: 'ready', results: [] };
        studioJobs.set(options.station, job);
        resolve(job);
      };
    });
  },
  async readJob({ station, id }) {
    data.studioReads.push({ station, id });
    if (id === 'cancel-fixture') return { id, status: cancelled ? 'cancelled' : 'running', results: [] };
    return id ? { id, status: 'ready', results: [] } : studioJobs.get(station) ?? null;
  },
  cancelJob() {
    data.studioCancels++;
    return new Promise(resolve => {
      releaseCancel = () => { cancelled = true; resolve(); };
    });
  }
});
const alignment = setupLanguageEditor({
  getContext: language => ({ station: getStation(), language, studio: true, canAlign: true, sha256, proposal: { sha256 } }),
  save() { throw new Error('Unexpected mutation'); },
  async api(path, method, value) {
    if (method === 'POST' && path === 'alignment') {
      data.alignmentPosts++;
      return new Promise(resolve => {
        releaseAlignment = () => {
          alignmentJobs.set(value.stationId, { id: 'alignment-' + value.stationId, status: 'ready', reference: value.reference });
          resolve({ id: 'alignment-' + value.stationId });
        };
      });
    }
    const params = new URLSearchParams(path.split('?')[1]);
    data.alignmentReads.push(Object.fromEntries(params));
    if (params.get('id')) {
      const reference = ['Ancien passage.'];
      return { job: { id: params.get('id'), status: 'ready', reference, result: { comparison: {
        reference, units: [], insertions: [], warnings: [], metrics: { timed: 0, referenceUnits: 1 }
      } } } };
    }
    return { job: alignmentJobs.get(params.get('stationId')) ?? null };
  }
});
const select = id => {
  data.station = id;
  studio.refresh(true);
  alignment.refresh(true);
};
const changeTranslation = title => {
  const index = stations.findIndex(({ id }) => id === data.station);
  stations[index] = { ...stations[index],
    translations: { en: { fields: { title }, status: 'review' } } };
  alignment.refresh();
};
select('23');
window.fixture = { data, draft, select, studio, alignment, releaseStudio: () => releaseStudio(),
  releaseAlignment: () => releaseAlignment(), releaseCancel: () => releaseCancel(), changeTranslation };
`;

test('job controls lock immediately, survive station switches and reopen an exact result without losing text', { timeout: 60_000 }, async () => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'dday-browser-job-controls-'));
  let server, browser;
  try {
    const html = (await readFile(new URL('index.html', root), 'utf8'))
      .replace(/<script[^>]*src="\/editor\.mjs"[^>]*><\/script>/, '<script type="module" src="/fixture.mjs"></script>');
    const sources = ['studio-editor.mjs', 'language-editor.mjs', 'draft.mjs', 'editor.css'];
    const files = new Map(await Promise.all(sources.map(async file => [file, await readFile(new URL(file, root))])));
    server = createServer((request, response) => {
      const path = new URL(request.url, 'http://127.0.0.1').pathname;
      if (path === '/') {
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
      } else if (path === '/fixture.mjs') {
        response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }).end(fixture);
      } else if (files.has(path.slice(1))) {
        response.writeHead(200, { 'Content-Type': path.endsWith('.css') ? 'text/css' : 'text/javascript; charset=utf-8' }).end(files.get(path.slice(1)));
      } else response.writeHead(404).end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    browser = await launchChrome({ profile: join(directory, 'chrome-profile'), origin: `http://127.0.0.1:${server.address().port}` });
    const tab = await browser.openTab();
    await tab.navigate();
    await tab.waitFor(() => Boolean(window.fixture));
    await tab.evaluate(() => { document.querySelector('#narration-studio').open = true; });
    await tab.waitFor(() => window.fixture.data.studioReads.length > 0 && !document.querySelector('#studio-translate-all').disabled);
    const started = await tab.evaluate(() => {
      const button = document.querySelector('#studio-translate-all');
      button.click();
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return { disabled: button.disabled, busy: button.getAttribute('aria-busy'), label: button.textContent,
        status: document.querySelector('#studio-job-status').textContent, calls: window.fixture.data.studioPosts };
    });
    assert.deepEqual(started, { disabled: true, busy: 'true', label: 'Envoi de la demande…', status: 'Envoi de la demande…', calls: 1 });
    await tab.evaluate(() => { window.fixture.select('24'); window.fixture.select('23'); });
    assert.equal(await tab.evaluate(() => document.querySelector('#studio-translate-all').disabled), true);
    const hiddenStudio = await tab.evaluate(async () => {
      const before = window.fixture.data.studioReads.length;
      document.querySelector('#narration-studio').open = false;
      window.fixture.releaseStudio();
      await new Promise(resolve => requestAnimationFrame(resolve));
      return window.fixture.data.studioReads.length - before;
    });
    assert.equal(hiddenStudio, 0);
    await tab.evaluate(async () => { await window.fixture.studio.openJob('studio-ancien', 'fr'); });
    assert((await tab.evaluate(() => window.fixture.data.studioReads)).some(({ id }) => id === 'studio-ancien'));
    assert.equal(await tab.evaluate(() => window.fixture.data.studioPosts), 1);
    await tab.evaluate(async () => { await window.fixture.studio.openJob('cancel-fixture', 'fr'); });
    await tab.waitFor(() => Boolean(document.querySelector('#studio-proposals button')));
    const cancelling = await tab.evaluate(() => {
      const button = document.querySelector('#studio-proposals button');
      button.click();
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return { busy: button.getAttribute('aria-busy'), disabled: button.disabled,
        status: document.querySelector('#studio-job-status').textContent, calls: window.fixture.data.studioCancels };
    });
    assert.deepEqual(cancelling, { busy: 'true', disabled: true, status: 'Annulation demandée…', calls: 1 });
    await tab.evaluate(() => { window.fixture.releaseCancel(); });
    await tab.waitFor(() => document.querySelector('#studio-job-status').textContent === 'Traitement annulé');
    await tab.evaluate(() => {
      document.querySelector('#language-panel').open = true;
      document.querySelector('#alignment-panel').open = true;
    });
    await tab.waitFor(() => window.fixture.data.alignmentReads.length > 0 && !document.querySelector('#acoustic-start').disabled);
    const aligned = await tab.evaluate(() => {
      const input = document.querySelector('#acoustic-reference');
      input.value = 'Passage actuel.';
      input.dispatchEvent(new Event('input'));
      const form = document.querySelector('#acoustic-form');
      form.dispatchEvent(new Event('submit', { cancelable: true }));
      form.dispatchEvent(new Event('submit', { cancelable: true }));
      const button = document.querySelector('#acoustic-start');
      return { disabled: button.disabled, busy: button.getAttribute('aria-busy'), label: button.textContent,
        status: document.querySelector('#acoustic-status').textContent, calls: window.fixture.data.alignmentPosts };
    });
    assert.deepEqual(aligned, { disabled: true, busy: 'true', label: 'Envoi de la demande…', status: 'Envoi de la demande…', calls: 1 });
    await tab.evaluate(() => { window.fixture.select('24'); window.fixture.select('23'); });
    assert.equal(await tab.evaluate(() => document.querySelector('#acoustic-start').disabled), true);
    const hiddenAlignment = await tab.evaluate(async () => {
      const before = window.fixture.data.alignmentReads.length;
      document.querySelector('#language-panel').open = false;
      window.fixture.releaseAlignment();
      await new Promise(resolve => requestAnimationFrame(resolve));
      return window.fixture.data.alignmentReads.length - before;
    });
    assert.equal(hiddenAlignment, 0);
    await tab.evaluate(async () => {
      const input = document.querySelector('#acoustic-reference');
      input.value = 'Texte humain à conserver.';
      input.dispatchEvent(new Event('input'));
      await window.fixture.alignment.openJob('alignment-ancien', 'fr');
    });
    await tab.waitFor(() => document.querySelector('#acoustic-status').textContent.includes('Le texte affiché a changé'));
    assert(await tab.evaluate(() => window.fixture.data.alignmentReads.some(({ id, audioSha256 }) => id === 'alignment-ancien' && audioSha256 === 'a'.repeat(64))));
    assert.equal(await tab.evaluate(() => document.querySelector('#acoustic-reference').value), 'Texte humain à conserver.');
    assert.equal(await tab.evaluate(() => document.querySelector('#alignment-apply').hidden), true);
    assert.equal(await tab.evaluate(() => window.fixture.data.alignmentPosts), 1);
    await tab.evaluate(() => {
      window.fixture.select('24');
      window.fixture.alignment.openLanguage('en');
      window.fixture.changeTranslation('Proposition acceptée');
    });
    assert.equal(await tab.evaluate(() => document.querySelector('#translation-fields [name=title]').value), 'Proposition acceptée');
    await tab.evaluate(() => {
      const field = document.querySelector('#translation-fields [name=title]');
      field.value = 'Texte humain en cours';
      field.dispatchEvent(new Event('input'));
      window.fixture.changeTranslation('Autre texte');
    });
    assert.equal(await tab.evaluate(() => document.querySelector('#translation-fields [name=title]').value), 'Texte humain en cours');
    await tab.evaluate(() => {
      document.querySelector('#narration-studio').open = true;
      const rule = document.querySelector('#studio-pronunciation-rules');
      rule.value = 'française = fran-sèze';
      rule.dispatchEvent(new Event('input'));
      document.querySelector('#studio-pronunciation-form').dispatchEvent(new Event('submit', { cancelable: true }));
    });
    await tab.waitFor(() => window.fixture.draft.stations.find(item => item.id === '24').studio.pronunciations?.fr?.length === 1);
    await tab.evaluate(() => {
      document.querySelector('#studio-voice').value = 'M1';
      document.querySelector('#studio-station-voice').click();
    });
    await tab.waitFor(() => window.fixture.draft.stations.find(item => item.id === '24').studio.voices?.fr?.id === 'M1');
    assert.equal(await tab.evaluate(() => window.fixture.draft.stations.find(item => item.id === '23').studio.voices), undefined);
    await tab.waitFor(() => !document.querySelector('#studio-preview-voice').disabled);
    await tab.evaluate(() => {
      document.querySelector('#studio-preview-text').value = 'française';
      document.querySelector('#studio-preview-voice').click();
    });
    await tab.waitFor(() => window.fixture.data.lastStudio?.operation === 'preview');
    assert.equal(await tab.evaluate(() => window.fixture.data.lastStudio.previewText), 'française');
    assert.equal(await tab.evaluate(() => window.fixture.data.lastStudio.voice.id), 'M1');
    await tab.evaluate(() => window.fixture.releaseStudio());
  } finally {
    try { await browser?.close(); }
    finally {
      try { if (server) await new Promise(resolve => server.close(resolve)); }
      finally {
        const owned = await realpath(directory);
        assert.equal(dirname(owned), temp);
        assert(basename(owned).startsWith('dday-browser-job-controls-'));
        await rm(owned, { recursive: true, maxRetries: 3 });
      }
    }
  }
});
