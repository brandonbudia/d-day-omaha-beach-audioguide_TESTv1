import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { PNG } from 'pngjs';
import { startEditorialServer } from '../../tools/editorial/serve.ts';
import { launchChrome, until } from './chrome.mjs';

async function selectFile(tab, selector, path) {
  const { root } = await tab.send('DOM.getDocument');
  const { nodeId } = await tab.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  assert(nodeId);
  await tab.send('DOM.setFileInputFiles', { nodeId, files: [path] });
}

async function capture(tab, name) {
  if (!process.env.EDITORIAL_CAPTURE_DIR) return;
  const { data } = await tab.send('Page.captureScreenshot', { format: 'webp', quality: 94, fromSurface: true });
  await writeFile(join(process.env.EDITORIAL_CAPTURE_DIR, name + '.webp'), Buffer.from(data, 'base64'));
}

test('the workshop retries a draft save and protects unsaved transcript edits', async (context) => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'dday-browser-editorial-retry-'));
  context.after(async () => {
    const owned = await realpath(directory);
    assert.equal(dirname(owned), temp);
    assert(basename(owned).startsWith('dday-browser-editorial-retry-'));
    await rm(owned, { recursive: true, maxRetries: 3 });
  });
  const server = await startEditorialServer(0, { workspaceDirectory: join(directory, 'workspace'), codeRevision: 'fixture' });
  context.after(() => server.close());
  const browser = await launchChrome({ profile: join(directory, 'chrome-profile'), origin: server.origin });
  try {
    const tab = await browser.openTab();
    await tab.navigate();
    await tab.waitFor(() => document.querySelectorAll('#stations button').length === 22);
    await tab.evaluate(() => document.querySelector('input[name="title"]').select());
    const title = 'Station de recette sauvegardée après coupure';
    await tab.send('Input.insertText', { text: title });
    await tab.offline(true);
    await tab.click('#save');
    await tab.waitFor(() => !document.getElementById('retry-draft').hidden);
    assert.equal(await tab.evaluate(() => document.getElementById('status').hasAttribute('data-error')), true);
    assert.equal(await tab.evaluate(() => document.querySelector('input[name="title"]').value), title);
    await tab.offline(false);
    await tab.click('#retry-draft');
    await tab.waitFor(() => document.getElementById('retry-draft').hidden &&
      document.getElementById('storage-status').textContent.includes('Brouillon enregistré'));
    await tab.reload();
    await tab.waitFor((title) => document.querySelector('input[name="title"]').value === title, title);

    await tab.click('#language-panel > summary');
    await tab.click('#transcript-add');
    await tab.click('#export');
    await tab.waitFor(() => document.getElementById('status').textContent.includes('contenu par langue avant d’exporter'));
    await tab.click('#publication > summary');
    await tab.click('#persist-draft');
    await tab.waitFor(() => document.getElementById('publication-status').textContent.includes('contenu par langue avant d’enregistrer'));
  } finally { await browser.close(); }
});

test('the editorial workshop edits, archives and transfers a draft with the original catalogue intact', async (context) => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'dday-browser-editorial-'));
  const profile = join(directory, 'chrome-profile');
  let server, browser;
  try {
    server = await startEditorialServer(0);
    browser = await launchChrome({ profile, origin: server.origin, width: 1440, height: 1080 });
    const tab = await browser.openTab();
    await tab.navigate();
    await tab.waitFor(() => document.querySelectorAll('#stations button').length === 22);
    await tab.click('[data-station="10"]');
    await tab.waitFor(() => document.querySelector('#preview-image').naturalWidth > 100);
    await tab.evaluate(() => scrollTo(0, 0));
    await capture(tab, 'atelier-bureau');

    await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
    assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth === document.documentElement.clientWidth), true);
    await tab.evaluate(() => scrollTo(0, 0));
    await capture(tab, 'atelier-mobile');
    await tab.click('#add');
    await tab.waitFor(() => document.querySelector('#station-number').textContent.includes('Station 23'));
    await tab.evaluate(() => document.querySelector('input[name="title"]').select());
    await tab.send('Input.insertText', { text: 'Pièce de recette' });
    await tab.waitFor(() => document.querySelector('#preview-title').textContent === 'Pièce de recette');
    await tab.click('#save');
    await tab.waitFor(() => document.querySelector('#station-heading').textContent === 'Pièce de recette');
    await tab.click('#up');
    assert.equal(await tab.evaluate(() => [...document.querySelectorAll('#stations button')].at(-2).dataset.station), '23');
    await tab.click('#archive');
    await tab.waitFor(() => document.querySelector('#archive').textContent === 'Restaurer');
    assert.equal(await tab.evaluate(() => document.querySelector('input[name="title"]').disabled), true);
    await tab.click('#archive');
    await tab.waitFor(() => document.querySelector('#archive').textContent === 'Archiver');
    assert.equal(await tab.evaluate(() => [...document.querySelectorAll('#stations button')].at(-2).dataset.station), '23');

    const fixture = join(directory, 'image-de-recette.png');
    const png = new PNG({ width: 2, height: 2 });
    png.data.fill(180);
    await writeFile(fixture, PNG.sync.write(png));
    await tab.click('#media-panel summary');
    await selectFile(tab, '#media-file', fixture);
    await tab.click('#media-credit');
    await tab.send('Input.insertText', { text: 'Illustration de recette' });
    await tab.click('#media-form button');
    await tab.waitFor(() => document.querySelector('#proposed').textContent.includes('SHA-256') &&
      document.querySelector('#preview-image').naturalWidth === 2);

    await tab.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: directory });
    await tab.click('#export');
    const filename = join(directory, 'd-day-omaha-brouillon.json');
    const exported = await until(async () => {
      try { return JSON.parse(await readFile(filename, 'utf8')); }
      catch { return false; }
    }, 'Le fichier exporté doit être lisible.');
    const newStop = exported.stations.find(({ id }) => id === '23');
    assert.equal(newStop.title, 'Pièce de recette');
    assert.equal(newStop.media[0].credit, 'Illustration de recette');
    assert.match(newStop.media[0].sha256, /^[0-9a-f]{64}$/);
    await tab.reload();
    await tab.waitFor(() => Boolean(document.querySelector('[data-station="23"]')));

    // This disposable profile can be reset to test importing the exported file from scratch.
    await tab.evaluate(() => localStorage.clear());
    await tab.reload();
    await tab.waitFor(() => document.querySelectorAll('#stations button').length === 22);
    await selectFile(tab, '#draft-file', filename);
    await tab.waitFor(() => document.querySelector('#status').textContent.includes('ouvert et validé'));
    assert.equal(await tab.evaluate(() => [...document.querySelectorAll('#stations button')].at(-2).dataset.station), '23');
    assert.equal(await tab.evaluate(async () => (await (await fetch('/catalog.json')).json()).stations.length), 22);
    assert.equal(await tab.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length), 0);
    assert.deepEqual(tab.events.filter(({ type }) => type === 'Runtime.exceptionThrown'), []);
    context.diagnostic(`${browser.product} · création, modification, ordre, archivage et restauration, média de test, export et réimport.`);
  } finally {
    try { await browser?.close(); }
    finally {
      try { await server?.close(); }
      finally {
        const owned = await realpath(directory);
        assert.equal(dirname(owned), temp);
        assert(basename(owned).startsWith('dday-browser-editorial-'));
        await rm(owned, { recursive: true, maxRetries: 3 });
      }
    }
  }
});
